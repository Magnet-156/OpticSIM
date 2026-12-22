"""Metrics-only sequential evaluation for headless search loops.

Executed in the runtime scope after the inherited bridge.py, so it reuses the
same prescription construction (build_design), material resolution, ray
aiming, intersection validation (checked trace wrappers), pupil sampling and
image-plane frames as bridge.trace_design.

What differs from trace_design is only what is *returned*: display ray paths,
surface sag polylines, fan arrays and encircled-energy curves are not built or
serialized. The rays those displays trace are still traced, so every
intersection/sag validation that trace_design performs also runs here:

* With paraxial aiming each ray is aimed independently (closed form), so the
  layout, chief and x/y fan rays are traced in one batch per wavelength and one
  prescription serves every field. With Gaussian pupil quadrature that batch
  also carries the pupil rays (one trace call per wavelength instead of two:
  the per-call overhead is about half of an evaluation); every ray is traced
  and checked exactly as before and the metrics are bit-identical.
* Iterative/robust aimers warm-start from earlier solves, so their results
  depend on call history. For those modes each field gets a fresh prescription
  and the exact trace_design call order (hexapolar + layout per wavelength,
  then chief and fans per wavelength).

When several checks would fail, the first reported message can differ from a
full trace; the set of rejected prescriptions is the same.

The spot statistics below are a literal copy of trace_design's arithmetic.
tests/parity.test.mjs asserts bit-identical metrics against trace_design for
every preset, field and several sampling densities; keep them in step.
"""

import math, time, warnings
from pathlib import Path
import numpy as np

_SEQ_LAYOUT_PY = np.linspace(-1, 1, 11)
_SEQ_FAN = np.linspace(-1, 1, 65)
_SEQ_VALIDATION_PX = np.concatenate([np.zeros(11), [0.0], _SEQ_FAN, np.zeros(65)])
_SEQ_VALIDATION_PY = np.concatenate([_SEQ_LAYOUT_PY, [0.0], np.zeros(65), _SEQ_FAN])


def _seq_gauss_pupil(radial, arms):
    """Gaussian quadrature over the unit pupil (uniform illumination).

    Gauss-Legendre nodes in u = rho^2 (the area coordinate) times equally
    spaced azimuths. Weights sum to one. The mean of a polynomial in (x, y) of
    radial degree < 4*radial and azimuthal order < arms is integrated exactly,
    so spot second moments converge far faster than equal-weight hexapolar
    sampling, which over-weights the pupil edge (~1.5/rings relative bias in
    the defocus second moment).
    """
    x, w = np.polynomial.legendre.leggauss(radial)
    rho = np.sqrt((x + 1) / 2)
    theta = 2 * np.pi * (np.arange(arms) + 0.5) / arms
    px = (rho[:, None] * np.cos(theta)[None, :]).ravel()
    py = (rho[:, None] * np.sin(theta)[None, :]).ravel()
    q = np.repeat(w / 2 / arms, arms)
    return px, py, q


def _seq_field_metrics(lens, frames, d, field_index, rings, pupil=None, residuals=False):
    hx, hy = field_coords(d, field_index)
    merged = d["aiming"] == "paraxial"
    waves = [w for w in d["wavelengths"] if w["weight"] > 0]
    data = []
    lost = 0
    launched = 0
    # Pupil rays and validation rays in one call (see the module docstring).
    shared = merged and pupil is not None
    if shared:
        count = len(pupil[0])
        all_px = np.concatenate([pupil[0], _SEQ_VALIDATION_PX])
        all_py = np.concatenate([pupil[1], _SEQ_VALIDATION_PY])
    for w in waves:
        if pupil is None:
            r = lens.trace(hx, hy, w["value"], rings, "hexapolar")
        elif shared:
            r = lens.trace_generic(hx, hy, all_px, all_py, w["value"])
        else:
            r = lens.trace_generic(hx, hy, pupil[0], pupil[1], w["value"])
        mask = valid_rays(r)
        local = local_points(r, frames[-1])
        if shared:
            mask = mask[:count]
            local = local[:, :count]
        elif lens.owb_unaimed:
            warnings.warn(aiming_warning(field_index, w["value"], lens.owb_unaimed, len(mask)))
        launched += len(mask)
        lost += int(np.sum(~mask))
        pts = np.stack([local[0, mask], local[1, mask]], axis=1)
        data.append(
            {
                "wavelength": w["value"],
                "weight": w["weight"],
                "points": pts,
                "lost": int(np.sum(~mask)),
                "launched": len(mask),
                "mask": mask,
                **(
                    {}
                    if pupil is None
                    else {"q": pupil[2][mask], "transmission": float(np.sum(pupil[2][mask]))}
                ),
            }
        )
        if shared:
            pass
        elif merged:
            lens.trace_generic(hx, hy, _SEQ_VALIDATION_PX, _SEQ_VALIDATION_PY, w["value"])
        else:
            lens.trace_generic(hx, hy, np.zeros(11), _SEQ_LAYOUT_PY, w["value"])
    if not data or sum(len(x["points"]) for x in data) == 0:
        raise ValueError(
            "No rays reached the image. Check geometry, stop, apertures, material and image position."
        )
    if pupil is None:
        weights = np.concatenate(
            [np.full(len(x["points"]), x["weight"] / x["launched"]) for x in data]
        )
    else:
        weights = np.concatenate([x["weight"] * x["q"] for x in data])
    points = np.concatenate([x["points"] for x in data])
    weights /= np.sum(weights)
    centroid = np.sum(points * weights[:, None], axis=0)
    rad = np.linalg.norm(points - centroid, axis=1)
    rms = float(np.sqrt(np.sum(weights * rad**2)))
    geo = float(np.max(rad))
    order = np.argsort(rad)
    cum = np.cumsum(weights[order])
    radii = rad[order]
    metrics = {
        "rms": rms,
        "geometricRadius": geo,
        "centroid": centroid,
        "launched": launched,
        "lost": lost,
        "encircled80": float(radii[np.searchsorted(cum, 0.8)]),
    }
    if not merged:
        for w in waves:
            lens.trace_generic(hx, hy, 0.0, 0.0, w["value"])
            for axis in ("x", "y"):
                p = _SEQ_FAN
                lens.trace_generic(
                    hx,
                    hy,
                    p if axis == "x" else np.zeros_like(p),
                    p if axis == "y" else np.zeros_like(p),
                    w["value"],
                )
    spots = [
        {
            "wavelength": x["wavelength"],
            "weight": x["weight"],
            "launched": x["launched"],
            "lost": x["lost"],
            **({"pupilTransmission": x["transmission"]} if "transmission" in x else {}),
        }
        for x in data
    ]
    if residuals:
        # Least-squares residuals: one (x, y) pair per launched ray in a fixed
        # order (wavelength-major, then pupil sample). Surviving rays carry
        # sqrt(normalised weight) * (image position - weighted centroid), so
        # the sum of squares equals rms**2 exactly; lost rays contribute 0 and
        # are listed, so callers can detect a changed ray population.
        alive = np.concatenate([x["mask"] for x in data])
        vector = np.zeros((len(alive), 2))
        vector[alive] = (points - centroid) * np.sqrt(weights)[:, None]
        metrics["residuals"] = vector.ravel()
        metrics["lostRays"] = np.flatnonzero(~alive)
    return metrics, spots


def _seq_pupil_points(px, py):
    """An Optiland distribution holding fixed normalised pupil points."""
    from optiland.distribution import BaseDistribution

    class Points(BaseDistribution):
        def __init__(self):
            super().__init__()
            self.x = np.asarray(px, float)
            self.y = np.asarray(py, float)

        def generate_points(self, num_points):
            pass

    return Points()


def _seq_exact_strategy():
    """Name of the chief-ray wavefront strategy with the exact launch-plane phase.

    For an angle field at infinity the rays start on a plane z = const, so each
    ray needs the phase of the tilted plane wave at its start point. Optiland's
    chief-ray strategy takes that from the nominal pupil point (Px * EPD / 2),
    which is right only when the rays are launched there (paraxial aiming, air).
    Robust aiming moves the start points to hit the real stop, and the phase no
    longer belongs to the rays traced: tens of per cent in the off-axis RMS.
    This subclass uses the start points and direction the aimer returned
    (recorded by bridge.prepare_aimer) and the object-space index: exact for
    every aiming mode, and equal to Optiland's term to rounding under paraxial
    aiming in air. On axis the term is constant and nothing is added.
    It is registered beside Optiland's own strategies, which are unchanged.
    """
    from optiland.wavefront import strategy as module

    name = "owb_chief_ray_exact_launch"
    if name not in module.STRATEGIES:

        class ExactLaunchChiefRay(module.ChiefRayStrategy):
            def compute_wavefront_data(self, field, wavelength):
                self.owb_wavelength = wavelength
                return super().compute_wavefront_data(field, wavelength)

            def _correct_tilt(self, field, opd, x=None, y=None):
                optic = self.optic
                if (
                    not isinstance(optic.fields.field_definition, module.AngleField)
                    or not optic.object_surface.is_infinite
                ):
                    return opd
                x0, y0, z0, L, M, N = (np.asarray(be_to_numpy(v), float) for v in optic.owb_launch)
                if not np.any(L) and not np.any(M):
                    return opd
                index = scalar(optic.surfaces.surfaces[0].material_post.n(self.owb_wavelength))
                return opd + index * (L * x0 + M * y0 + N * z0)

        module.STRATEGIES[name] = ExactLaunchChiefRay
    return name


_SEQ_FOLD_LIMIT_DEG = 5.0


def _seq_require_straight_axis(d, mapping, frames, analysis):
    """Refuse wavefront-based analyses of a folded system.

    The reference sphere reaches to the paraxial exit pupil, and Optiland's
    paraxial trace measures distances along the global z axis: after a fold
    mirror that distance means nothing (13 to 23 % error in RMS wavefront for
    a 90 degree fold behind a singlet). Two things mark a fold:

    * the image-surface frame is rotated from the global axis, or
    * a mirror's frame axis is more than 5 degrees from the global z axis (a
      fold mirror). This catches a double fold that restores the direction
      (a periscope), whose image frame is not rotated.

    The mere presence of coordinate breaks is not a mark: the break pairs that
    decentre or tilt an element restore the axis, and a tolerance tilt of a
    mirror is far below 5 degrees (its paraxial error is second order).
    """

    def deviation(frame):
        axis = frame[0][:, 2]
        return math.degrees(math.atan2(math.hypot(axis[0], axis[1]), axis[2]))

    advice = "the reference sphere needs the paraxial exit pupil, which is measured along that axis. Spot metrics remain valid. For wavefront error, Strehl ratio or MTF, analyse the unfolded system (the fold mirrors and their coordinate breaks removed)."
    angle = deviation(frames[-1])
    if angle > math.degrees(1e-9):
        raise ValueError(
            f"{analysis} is not available for a folded system: the image surface is rotated by {angle:.4g} degrees from the axis of the first surface, and {advice}"
        )
    for index in range(1, len(frames) - 1):
        surface = d["surfaces"][mapping[index]]
        angle = deviation(frames[index])
        if surface["material"].upper() == "MIRROR" and angle > _SEQ_FOLD_LIMIT_DEG:
            raise ValueError(
                f"{analysis} is not available for a folded system: mirror {surface['id']} is tilted by {angle:.4g} degrees from the axis of the first surface (a fold mirror; the limit is {_SEQ_FOLD_LIMIT_DEG:g} degrees), and {advice}"
            )


def _seq_rotationally_symmetric(d):
    """No decentred or tilted part, no rectangular or elliptical aperture, no
    toroidal or biconic surface (0.17.0) and no irregular surface with a
    non-zero term (0.18.0)."""
    return not any(
        (s["type"] == "COORDBRK" and any(s["params"][:5]))
        or (s["type"] == "IRREGULA" and any(s["params"][:8]))
        or s["type"] in XY_TYPES
        or s.get("aperture", {}).get("type") in ("rectangular", "elliptical")
        for s in d["surfaces"]
    )


def _seq_axis_fnumbers(lens, field, wavelength):
    """Working f-numbers along image x and y (0.17.0), as Optiland's
    get_working_FNO but from the x pair and the y pair of marginal rays apart:
    NA^2 averaged over the unvignetted rays of each pair, F = 1 / (2 NA).
    Infinite when that pair does not converge or diverge (no focus on that axis)."""
    n = scalar(lens.image_surface.material_post.n(wavelength))
    rays = lens.trace_generic(
        Hx=field[0],
        Hy=field[1],
        Px=np.array([0.0, 0, 0, 1, -1]),
        Py=np.array([0.0, 1, -1, 0, 0]),
        wavelength=wavelength,
    )
    L, M, N, i = (np.asarray(be_to_numpy(v), float) for v in (rays.L, rays.M, rays.N, rays.i))
    cos = np.clip(L[0] * L[1:] + M[0] * M[1:] + N[0] * N[1:], -1.0, 1.0)
    na2 = (n * np.sin(np.arccos(cos))) ** 2
    out = []
    for pair in ((2, 3), (0, 1)):
        valid = [k for k in pair if i[k + 1] > 0] or list(pair)
        avg = float(np.mean(na2[valid]))
        fno = math.inf if avg <= 0 else 1 / (2 * math.sqrt(avg))
        out.append(math.inf if fno > 1e4 else fno)
    return out  # [F_x, F_y]


def _seq_field_on_y(d, field_index):
    """The field rotated about the axis onto +y, in normalised coordinates.

    Angle fields are tangents in x and y (as the engine launches them), so the
    off-axis angle is atan(hypot(tan x, tan y)); object heights rotate as they are.
    """
    f = d["fields"][field_index]
    if f["x"] == 0:
        return field_coords(d, field_index)
    maximum = max(math.hypot(g["x"], g["y"]) for g in d["fields"]) or 1
    if f["y"] == 0:
        radial = abs(f["x"])
    elif d["fieldType"] == 0:
        radial = math.degrees(
            math.atan(math.hypot(math.tan(math.radians(f["x"])), math.tan(math.radians(f["y"]))))
        )
    else:
        radial = math.hypot(f["x"], f["y"])
    return 0.0, min(1.0, radial / maximum)


def _seq_warnings(caught):
    return list(
        dict.fromkeys(
            str(w.message) for w in caught if not issubclass(w.category, DeprecationWarning)
        )
    )


def _seq_wavefront_field(
    lens, d, field_index, pupil, reference="centroid", residuals=False, strehl_limit=0.1
):
    """Wavefront error of one field at every weighted wavelength.

    OPD (waves at each wavelength) comes from Optiland's chief-ray strategy:
    a reference sphere centred on the wavelength's chief-ray image point with
    its radius to the paraxial exit pupil. Piston is removed with the pupil
    quadrature weights; reference 'centroid' also removes tilt (weighted
    least squares in exit-pupil coordinates), which is the reference for
    Strehl. Strehl is the pupil integral |sum q exp(2 pi i W)|^2 for a
    uniformly illuminated pupil (not the Marechal approximation).
    Residuals: one value per launched ray (wavelength-major), sqrt(w q) times
    the referenced OPD; their sum of squares is the polychromatic RMS^2.
    The launch-plane phase of an angle field is taken at the real start points
    (see _seq_exact_strategy).
    """
    from optiland.wavefront.strategy import create_strategy

    hx, hy = field_coords(d, field_index)
    px, py, q = pupil
    strategy = create_strategy(
        strategy_name=_seq_exact_strategy(),
        optic=lens,
        distribution=_seq_pupil_points(px, py),
        reference_type="sphere",
    )
    waves = [w for w in d["wavelengths"] if w["weight"] > 0]
    total = sum(w["weight"] for w in waves)
    rows = []
    vectors = []
    lost_rays = []
    launched = 0
    lost = 0
    for k, w in enumerate(waves):
        data = strategy.compute_wavefront_data((hx, hy), w["value"])
        opd = np.asarray(be_to_numpy(data.opd), float).ravel()
        intensity = np.asarray(be_to_numpy(data.intensity), float).ravel()
        if not math.isfinite(float(data.radius)) or float(data.radius) == 0:
            raise ValueError(
                "The paraxial exit pupil is at infinity or on the image: the spherical OPD reference is undefined (telecentric or afocal image space)."
            )
        valid = np.isfinite(opd) & (intensity > 0)
        if lens.owb_unaimed:
            warnings.warn(aiming_warning(field_index, w["value"], lens.owb_unaimed, len(valid)))
        launched += len(valid)
        lost += int(np.sum(~valid))
        if not np.any(valid):
            raise ValueError(f'Field {field_index}: no ray reached the image at {w["value"]} um.')
        qq = q[valid] / np.sum(q[valid])
        o = opd[valid]
        dev = o - np.sum(qq * o)
        X = np.stack(
            [
                np.ones(o.size),
                np.asarray(be_to_numpy(data.pupil_x), float).ravel()[valid],
                np.asarray(be_to_numpy(data.pupil_y), float).ravel()[valid],
            ],
            axis=1,
        )
        sw = np.sqrt(qq)
        coeffs = np.linalg.lstsq(X * sw[:, None], o * sw, rcond=None)[0]
        detrended = o - X @ coeffs
        rms_chief = float(np.sqrt(np.sum(qq * dev**2)))
        rms_centroid = float(np.sqrt(np.sum(qq * detrended**2)))
        # The quadrature resolves exp(2 pi i W) only for small aberrations.
        strehl = (
            float(abs(np.sum(qq * np.exp(2j * np.pi * detrended))) ** 2)
            if float(np.sqrt(np.sum(qq * detrended**2))) <= strehl_limit
            else None
        )
        referenced = detrended if reference == "centroid" else dev
        rows.append(
            {
                "wavelength": w["value"],
                "weight": w["weight"],
                "launched": int(len(valid)),
                "lost": int(np.sum(~valid)),
                "pupilTransmission": float(np.sum(q[valid])),
                "rmsCentroid": rms_centroid,
                "rmsChief": rms_chief,
                "peakToValley": float(np.max(referenced) - np.min(referenced)),
                "strehl": strehl,
            }
        )
        if residuals:
            vector = np.zeros(len(valid))
            vector[valid] = np.sqrt(w["weight"] / total * qq) * referenced
            vectors.append(vector)
            lost_rays.extend(int(i) + k * len(valid) for i in np.flatnonzero(~valid))
    key = "rmsCentroid" if reference == "centroid" else "rmsChief"
    rms = float(np.sqrt(sum(r["weight"] / total * r[key] ** 2 for r in rows)))
    metrics = {
        "wavefrontRms": rms,
        "reference": reference,
        "strehl": (
            float(sum(r["weight"] / total * r["strehl"] for r in rows))
            if all(r["strehl"] is not None for r in rows)
            else None
        ),
        "launched": launched,
        "lost": lost,
        "wavelengths": rows,
    }
    if residuals:
        metrics["residuals"] = np.concatenate(vectors)
        metrics["lostRays"] = np.asarray(lost_rays, dtype=int)
    spots = [
        {
            "wavelength": r["wavelength"],
            "weight": r["weight"],
            "launched": r["launched"],
            "lost": r["lost"],
            "pupilTransmission": r["pupilTransmission"],
        }
        for r in rows
    ]
    return metrics, spots


def seq_wavefront(payload):
    """Wavefront analysis with dense Gaussian pupil quadrature.

    Per field and wavelength: RMS wavefront error (centroid and chief-ray
    references), peak-to-valley, the pupil-integral Strehl ratio (reported up
    to 0.35 waves RMS, where the default 24 x 48 quadrature resolves the
    phase) and the Marechal estimate exp(-(2 pi sigma)^2) for comparison.
    """
    start = time.perf_counter()
    d = payload["design"]
    o = payload.get("options", {})
    fields = o.get("fields") or list(range(len(d["fields"])))
    rings = int(o.get("rings", 24))
    arms = int(o.get("arms", 48))
    pupil = _seq_gauss_pupil(rings, arms)
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        refuse_ideal_lens(d, "Wavefront error")
        lens, mapping, frames = build_design(d)
        _seq_require_straight_axis(d, mapping, frames, "Wavefront error")
        rows = []
        for position, field_index in enumerate(fields):
            if position and d["aiming"] != "paraxial":
                lens, mapping, frames = build_design(d)
            metrics, _ = _seq_wavefront_field(lens, d, field_index, pupil, "centroid", False, 0.35)
            for w in metrics["wavelengths"]:
                w["marechal"] = float(math.exp(-((2 * math.pi * w["rmsCentroid"]) ** 2)))
            f = d["fields"][field_index]
            rows.append(
                {
                    "field": field_index,
                    "x": f["x"],
                    "y": f["y"],
                    "wavefrontRms": metrics["wavefrontRms"],
                    "strehl": metrics["strehl"],
                    "launched": metrics["launched"],
                    "lost": metrics["lost"],
                    "wavelengths": metrics["wavelengths"],
                }
            )
    return safe(
        {
            "fields": rows,
            "warnings": _seq_warnings(caught),
            "unit": "waves (each wavelength in its own waves)",
            "reference": "centroid (piston and tilt removed); rmsChief: piston removed",
            "sampling": {"method": "Gaussian pupil quadrature", "radialNodes": rings, "arms": arms},
            "method": "OPD against a sphere centred on each wavelength's chief-ray image point, radius to the paraxial exit pupil (Optiland chief-ray strategy). Strehl: pupil integral |sum q exp(2 pi i W)|^2 for a uniformly illuminated pupil, at the reference point; null above 0.35 waves RMS (Strehl < ~0.01 there).",
            "elapsedMs": (time.perf_counter() - start) * 1000,
        }
    )


def _seq_diffraction_mtf(nu):
    """Diffraction-limited MTF of a circular pupil at normalised frequency nu/nu_c."""
    nu = np.clip(np.asarray(nu, float), 0, 1)
    return (2 / np.pi) * (np.arccos(nu) - nu * np.sqrt(1 - nu**2))


def seq_mtf(payload):
    """Diffraction (FFT) MTF per field and wavelength at given frequencies.

    Uses Optiland's scalar FFT MTF (pupil-function FFT with the chief-ray
    reference) for each weighted wavelength; values are interpolated at the
    requested frequencies (cycles/mm in the image plane). The polychromatic
    value is the weight-averaged MTF: it ignores the relative phase of the
    wavelengths' OTFs (for example lateral colour), so it is an upper bound.

    Optiland's two curves are the cuts along image y ("tangential") and image
    x ("sagittal"), with the image-plane cosine correction on y: that is
    tangential and sagittal for a field on the y axis only. A rotationally
    symmetric system is therefore evaluated at the same field rotated onto the
    y axis, which makes the two curves tangential and sagittal for any field
    direction. A system that is not rotationally symmetric cannot be rotated:
    its curves stay along image y and x, and a field off the y axis says so.
    """
    from optiland.mtf import ScalarFFTMTF

    start = time.perf_counter()
    d = payload["design"]
    o = payload.get("options", {})
    fields = o.get("fields") or list(range(len(d["fields"])))
    freqs = np.asarray(o.get("frequencies"), float)
    num_rays = int(o.get("numRays", 128))
    waves = [w for w in d["wavelengths"] if w["weight"] > 0]
    total = sum(w["weight"] for w in waves)
    symmetric = _seq_rotationally_symmetric(d)
    # 0.17.0: with toroidal or biconic surfaces the x and y frequency axes are
    # scaled by the working f-numbers along x and y (Optiland uses one, from
    # the four marginal rays together).
    per_axis = any(s["type"] in XY_TYPES for s in d["surfaces"])
    strategy = _seq_exact_strategy()
    refuse_ideal_lens(d, "MTF")
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        lens, mapping, frames = build_design(d)
        _seq_require_straight_axis(d, mapping, frames, "MTF")
        rows = []
        for position, field_index in enumerate(fields):
            if position and d["aiming"] != "paraxial":
                lens, mapping, frames = build_design(d)
            hx, hy = _seq_field_on_y(d, field_index) if symmetric else field_coords(d, field_index)
            per = []
            for w in waves:
                m = ScalarFFTMTF(
                    lens,
                    fields=[(float(hx), float(hy))],
                    wavelength=w["value"],
                    num_rays=num_rays,
                    strategy=strategy,
                )
                ft = np.asarray(be_to_numpy(m.freq_tang[0]), float)
                fs = np.asarray(be_to_numpy(m.freq_sag[0]), float)
                axes = {}
                if per_axis:
                    fx, fy = _seq_axis_fnumbers(lens, (float(hx), float(hy)), w["value"])
                    fy_on = _seq_axis_fnumbers(lens, (0.0, 0.0), w["value"])[1]
                    if not (math.isfinite(fx) and math.isfinite(fy) and math.isfinite(fy_on)):
                        raise ValueError(
                            f"Field {field_index}: MTF needs a focus along both image axes, and this system has no focus in {'x' if not math.isfinite(fx) else 'y'} at {w['value']} um (for example a single cylinder lens). No curve is returned."
                        )
                    step = np.arange(len(ft), dtype=float) / ((m.num_rays - 1) * w["value"] * 1e-3)
                    ft = step / fy * (fy_on / fy)
                    fs = step / fx
                    axes = {
                        "workingFNumberX": fx,
                        "workingFNumberY": fy,
                        "cutoffX": 1 / (w["value"] * 1e-3 * fx),
                        "cutoffY": 1 / (w["value"] * 1e-3 * fy),
                    }
                tang = np.interp(freqs, ft, np.asarray(be_to_numpy(m.mtf[0][0]), float), right=0.0)
                sag = np.interp(freqs, fs, np.asarray(be_to_numpy(m.mtf[0][1]), float), right=0.0)
                fno = float(m.FNO[0])
                if not (
                    np.all(np.isfinite(tang)) and np.all(np.isfinite(sag)) and math.isfinite(fno)
                ):
                    raise ValueError(
                        f'Field {field_index}: the MTF at {w["value"]} um is undefined'
                        + (
                            f" because ray aiming did not converge for {lens.owb_unaimed} pupil rays (the aiming solver failed or a stop point has no ray path; this is not vignetting)."
                            if lens.owb_unaimed
                            else " (a pupil ray without a finite optical path)."
                        )
                        + " No curve is returned."
                    )
                cutoff = 1 / (w["value"] * 1e-3 * fno)
                per.append(
                    {
                        "wavelength": w["value"],
                        "weight": w["weight"],
                        "workingFNumber": fno,
                        "cutoff": cutoff,
                        "tangential": tang,
                        "sagittal": sag,
                        "diffractionLimit": _seq_diffraction_mtf(
                            freqs / (axes["cutoffY"] if axes else cutoff)
                        ),
                        **axes,
                        **(
                            {
                                "diffractionLimitSagittal": _seq_diffraction_mtf(
                                    freqs / axes["cutoffX"]
                                )
                            }
                            if axes
                            else {}
                        ),
                    }
                )
            avg = lambda key: sum(p["weight"] / total * p[key] for p in per)
            f = d["fields"][field_index]
            rows.append(
                {
                    "field": field_index,
                    "x": f["x"],
                    "y": f["y"],
                    "tangential": avg("tangential"),
                    "sagittal": avg("sagittal"),
                    "diffractionLimit": avg("diffractionLimit"),
                    **(
                        {"diffractionLimitSagittal": avg("diffractionLimitSagittal")}
                        if per_axis
                        else {}
                    ),
                    **(
                        {}
                        if symmetric or f["x"] == 0
                        else {
                            "orientation": "This system is not rotationally symmetric (decentred or tilted parts, a rectangular or elliptical aperture, toroidal or biconic surfaces, or irregular surfaces) and the field is not on the y axis: tangential is the curve along image y and sagittal the curve along image x, not the tangential and sagittal directions of this field."
                        }
                    ),
                    "wavelengths": per,
                }
            )
    return safe(
        {
            "frequencies": freqs,
            "unit": "cycles/mm",
            "fields": rows,
            "numRays": num_rays,
            "warnings": _seq_warnings(caught),
            "method": "Scalar FFT MTF (Optiland) per wavelength, chief-ray reference; polychromatic = weight-averaged MTF (ignores inter-wavelength OTF phase, an upper bound). diffractionLimit: aberration-free circular pupil at each wavelength's working f-number. Tangential and sagittal are relative to each field's direction: a rotationally symmetric system is evaluated at the field rotated onto the y axis; otherwise see a field's orientation note. With toroidal or biconic surfaces the tangential (image y) and sagittal (image x) frequency axes use the working f-numbers along y and along x (workingFNumberY, workingFNumberX), and diffractionLimit / diffractionLimitSagittal are the aberration-free curves at those f-numbers.",
            "elapsedMs": (time.perf_counter() - start) * 1000,
        }
    )


def be_to_numpy(x):
    try:
        import optiland.backend as be

        return be.to_numpy(x)
    except Exception:
        return np.asarray(x)


def _seq_paraxial(lens, frames, d):
    out = {"efl": None, "bfl": None, "fno": None}
    centered = not any(s["type"] == "COORDBRK" and any(s["params"][:5]) for s in d["surfaces"])
    if centered:
        try:
            out["efl"] = scalar(lens.paraxial.f2())
            out["bfl"] = scalar(lens.paraxial.F2()) + frames[-1][1][2] - frames[-2][1][2]
            out["fno"] = (
                abs(out["efl"]) / (d["aperture"]["value"] * SCALE[d["units"]])
                if d["aperture"]["type"] == "EPD"
                else None
            )
        except (ValueError, ZeroDivisionError, FloatingPointError):
            pass
    return out


def seq_merit(payload):
    """Return per-field spot metrics for one prescription, one construction."""
    start = time.perf_counter()
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        d = payload["design"]
        options = payload.get("options", {})
        rings = int(options.get("rings", 8))
        if not 2 <= rings <= 100:
            raise ValueError("Ray sampling must be between 2 and 100 rings.")
        fields = options.get("fields", [0])
        if (
            not isinstance(fields, list)
            or not fields
            or any(type(f) is not int or not 0 <= f < len(d["fields"]) for f in fields)
        ):
            raise ValueError("fields must list existing zero-based field indices.")
        sampling = options.get("pupilSampling", "hexapolar")
        arms = int(options.get("arms", 12))
        if sampling not in ("hexapolar", "gaussian"):
            raise ValueError("pupilSampling must be hexapolar or gaussian.")
        if not 4 <= arms <= 64:
            raise ValueError("arms must be between 4 and 64.")
        pupil = _seq_gauss_pupil(rings, arms) if sampling == "gaussian" else None
        residuals = options.get("residuals", False)
        if type(residuals) is not bool:
            raise ValueError("residuals must be boolean.")
        metric = options.get("metric", "rms")
        reference = options.get("reference", "centroid")
        if metric not in ("rms", "wavefront"):
            raise ValueError("metric must be rms or wavefront.")
        if reference not in ("centroid", "chief"):
            raise ValueError("reference must be centroid or chief.")
        if metric == "wavefront" and pupil is None:
            raise ValueError(
                'The wavefront metric uses Gaussian pupil quadrature: set pupilSampling "gaussian".'
            )
        if metric == "wavefront":
            refuse_ideal_lens(d, "The wavefront metric")
        lens, mapping, frames = build_design(d)
        if metric == "wavefront":
            _seq_require_straight_axis(d, mapping, frames, "The wavefront metric")
        rows = []
        for position, field_index in enumerate(fields):
            if position and d["aiming"] != "paraxial":
                lens, mapping, frames = build_design(d)
            if metric == "wavefront":
                metrics, spots = _seq_wavefront_field(
                    lens, d, field_index, pupil, reference, residuals
                )
            else:
                metrics, spots = _seq_field_metrics(
                    lens, frames, d, field_index, rings, pupil, residuals
                )
            rows.append({"field": field_index, "metrics": metrics, "spots": spots})
        paraxial = _seq_paraxial(lens, frames, d)
        if first_order_note(d) and paraxial["efl"] is not None:
            warnings.warn(first_order_note(d))
        for row in rows:
            row["metrics"].update(paraxial)
        result = {
            "fields": rows,
            "rings": rings,
            "pupil": {
                "sampling": sampling,
                **(
                    {"radialNodes": rings, "arms": arms, "raysPerWavelength": rings * arms}
                    if pupil is not None
                    else {"raysPerWavelength": 1 + 3 * rings * (rings + 1)}
                ),
            },
            "elapsedMs": (time.perf_counter() - start) * 1000,
            "engine": "Optiland 0.6.2 · NumPy float64 · native Python",
            "scope": (
                "Spot metrics only; validation rays identical to a full trace are traced and checked."
                if metric == "rms"
                else "Wavefront error (OPD in waves) per field and wavelength; chief-ray reference sphere to the paraxial exit pupil."
            ),
        }
        result["warnings"] = _seq_warnings(caught)
    return safe(result)


def seq_material(payload):
    """Refractive index of one material at the design or requested wavelengths."""
    d = payload["design"]
    name = payload.get("name")
    if not isinstance(name, str) or not name.strip():
        raise ValueError("Material name must be a nonempty string.")
    waves = payload.get("wavelengths") or [w["value"] for w in d["wavelengths"]]
    probe = dict(d, wavelengths=[{"value": float(w), "weight": 1.0} for w in waves])
    material = _seq_resolve_quietly(name, probe)
    if isinstance(material, str):
        raise ValueError(f"{name} is not a dispersive material (resolved to {material}).")
    rows = []
    for w in waves:
        n = scalar(material.n(float(w)))
        k = scalar(material.k(float(w)))
        if not math.isfinite(n) or n <= 0:
            raise ValueError(f"Invalid refractive index for {name} at {w} um.")
        rows.append({"wavelength": float(w), "n": n, "k": k})
    resolved = _seq_material_source(material)
    return {
        "name": name.upper(),
        "indices": rows,
        "wavelengthUnit": "um",
        "resolvedData": resolved,
        **(
            {"warning": _seq_alias_warning(name, resolved)}
            if _seq_alias_warning(name, resolved)
            else {}
        ),
        "source": (
            "imported AGF glass"
            if any(g["name"].upper() == name.upper() for g in d.get("glasses", []))
            else "Optiland catalogue (the glass named; BK7 is N-BK7)"
        ),
        "note": "Sequential material model used for refraction. Sequential geometric tracing does not apply absorption to ray or RMS statistics; imported AGF glasses report k=0 here. NSC tracing resolves n and k separately (see an NSC inspect audit).",
    }


def _seq_material_source(material):
    if isinstance(material, CatalogueGlass):
        return "imported AGF: " + str(material.data.get("catalog") or material.data["name"])
    filename = getattr(material, "filename", None)
    return Path(filename).stem if filename else type(material).__name__


def _seq_alias_warning(name, resolved):
    if not resolved or resolved.startswith("imported AGF") or resolved.upper() == name.upper():
        return None
    return alias_warning(name.upper(), resolved)


def _seq_resolve_quietly(name, d):
    """resolve_material for the reports that carry the alias in a field of their own."""
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        return resolve_material(name, d)


def seq_material_sources(d):
    """Which dispersion data each sequential material name resolved to."""
    rows = []
    seen = set()
    for s in d["surfaces"]:
        name = s["material"].upper()
        if name in seen or name in ("AIR", "", "MIRROR"):
            continue
        seen.add(name)
        try:
            material = _seq_resolve_quietly(name, d)
        except Exception as exc:
            rows.append({"name": name, "error": str(exc)})
            continue
        if isinstance(material, str):
            continue
        resolved = _seq_material_source(material)
        warning = _seq_alias_warning(name, resolved)
        rows.append(
            {"name": name, "resolvedData": resolved, **({"warning": warning} if warning else {})}
        )
    return rows


# Reference lines for nd and Vd (AGF convention): F, d, C in micrometres.
_SEQ_FDC = (0.4861327, 0.5875618, 0.6562725)


def _seq_agf_from_catalogue(material, name):
    """Exact AGF Sellmeier entry for an Optiland refractiveindex.info glass.

    Formulas 1 and 2 are n^2 = 1 + C0 + sum B w^2 / (w^2 - P) with P = C^2
    (formula 1) or C (formula 2). With C0 = 0 and three terms this is AGF
    formula 2; otherwise AGF formula 11 holds C0 as a term with a zero pole.
    """
    formula = getattr(material, "_n_formula", None)
    if formula not in ("formula 1", "formula 2"):
        raise ValueError(
            f'{name}: catalogue dispersion "{formula}" has no exact AGF equivalent here; import the AGF data for this glass to tolerance it.'
        )
    c = [float(np.asarray(v).reshape(-1)[0]) for v in material.coefficients]
    if len(c) < 3 or len(c) % 2 == 0:
        raise ValueError(f"{name}: unexpected Sellmeier coefficient count.")
    c0, pairs = c[0], [
        (c[k], c[k + 1] ** 2 if formula == "formula 1" else c[k + 1]) for k in range(1, len(c), 2)
    ]
    if c0 == 0 and len(pairs) == 3:
        code, coefficients = 2, [v for pair in pairs for v in pair]
    elif len(pairs) <= 4:
        code, coefficients = 11, [
            v for pair in pairs + [(c0, 0.0)] + [(0.0, 0.0)] * (4 - len(pairs)) for v in pair
        ]
    else:
        raise ValueError(f"{name}: more than four Sellmeier terms cannot be represented exactly.")
    data = material.material_data
    return {
        "name": name.upper(),
        "catalog": "OPTILAND " + Path(material.filename).stem,
        "formula": code,
        "coefficients": coefficients,
        "nd": 0.0,
        "vd": 0.0,
        "min": float(data["min_wavelength"]),
        "max": float(data["max_wavelength"]),
        "transmission": [],
        "thermal": [],
        "raw": [],
    }


def seq_glass_data(payload):
    """Dispersion data of one glass as an AGF entry, with its F, d, C indices.

    Imported AGF glasses are returned as they are. Catalogue glasses are
    converted exactly (see above) and the conversion is audited against the
    catalogue evaluation at F, d, C and the design wavelengths.
    """
    d = payload["design"]
    name = payload.get("name")
    if not isinstance(name, str) or not name.strip():
        raise ValueError("Glass name must be a nonempty string.")
    waves = sorted(set(_SEQ_FDC) | {float(w["value"]) for w in d["wavelengths"]})
    probe = dict(d, wavelengths=[{"value": w, "weight": 1.0} for w in waves])
    material = _seq_resolve_quietly(name, probe)
    if isinstance(material, str):
        raise ValueError(f"{name} is not a dispersive glass.")
    if isinstance(material, CatalogueGlass):
        data = dict(material.data)
        source = "imported AGF"
    else:
        data = _seq_agf_from_catalogue(material, name)
        source = data["catalog"]
    glass = CatalogueGlass(data)
    indices = {str(w): scalar(glass.n(w)) for w in waves}
    error = (
        0.0
        if glass is material
        else max(abs(indices[str(w)] - scalar(material.n(w))) for w in waves)
    )
    if error > 1e-12:
        raise ValueError(
            f"{name}: the AGF representation differs from the catalogue by {error:.3g}; no perturbation is generated."
        )
    nF, nd, nC = (indices[str(w)] for w in _SEQ_FDC)
    data = dict(data, nd=nd, vd=(nd - 1) / (nF - nC))
    return safe(
        {
            "glass": data,
            "source": source,
            "conversionError": error,
            "reference": {"F": nF, "d": nd, "C": nC},
            "indices": [{"wavelength": w, "n": indices[str(w)]} for w in waves],
        }
    )
