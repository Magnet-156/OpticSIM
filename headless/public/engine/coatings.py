"""Bounded reference evaluator: passive isotropic COAT layers and TABLE data.

Internal convention exp(-i*w*t), n+i*k: conjugate external material/phase data.
No encrypted coating evaluation, taper, replicated groups or lossy incidence.
The returned transmission amplitudes are normalized to transported power.
"""

import re
import numpy as np

SWP_SOURCE = "Public worked example: how to model a dichroic beam splitter"
NUMBER = re.compile(r"^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?$")
# The comment line that the headless coating edit (addCoating) writes before its TABLE.
BY_VALUE_NOTE = re.compile(r"^\s*!\s*(\S+): added by value \(")
HEADERS = {"MATE", "COAT", "TABLE", "TAPR", "IDEAL", "IDEAL2", "ENCRYPTED"}


def number(s):
    if not NUMBER.fullmatch(s):
        raise ValueError(f"Invalid numeric token: {s!r}")
    v = float(s.replace("D", "E").replace("d", "e"))
    if not np.isfinite(v):
        raise ValueError("Nonfinite coating data.")
    return v


def _result(rs, rp, ts, tp, Rs, Rp, Ts, Tp):
    out = dict(rs=rs, rp=rp, ts=ts, tp=tp, Rs=Rs, Rp=Rp, Ts=Ts, Tp=Tp)
    for pol in "sp":
        R = out["R" + pol]
        T = out["T" + pol]
        A = 1 - R - T
        if (
            np.any(~np.isfinite(R + T))
            or np.any(R < -2e-12)
            or np.any(T < -2e-12)
            or np.any(A < -2e-11)
        ):
            raise ValueError("Non-passive or nonfinite coating result.")
        out["A" + pol] = np.maximum(A, 0)
    return out


def stack(n0, ns, indices, thicknesses, wl, ci, mirror=False):
    """Stable reflection recursion, vectorized over rays. Lengths all µm.

    n0 must be real; ns and finite-layer indices may be complex with k>=0.
    A mirror absorbs everything entering its semi-infinite last medium.
    A complex transmitted substrate is evaluated but is not a real ray direction.
    """
    n0, ns, wl, ci = np.broadcast_arrays(
        np.asarray(n0, dtype=complex),
        np.asarray(ns, dtype=complex),
        np.asarray(wl, dtype=float),
        np.asarray(ci, dtype=float),
    )
    if (
        np.any(n0.imag != 0)
        or np.any(n0.real <= 0)
        or np.any(wl <= 0)
        or np.any(ci <= 0)
        or np.any(ci > 1)
    ):
        raise ValueError("Require real positive incident index, wavelength and 0<cos(AOI)<=1.")
    if len(indices) != len(thicknesses):
        raise ValueError("Layer count mismatch.")
    N = [n0] + [np.broadcast_to(np.asarray(n, dtype=complex), wl.shape) for n in indices] + [ns]
    if any(np.any(~np.isfinite(n)) or np.any(n.real <= 0) or np.any(n.imag < 0) for n in N):
        raise ValueError("Only passive positive-real-index isotropic layers are supported.")
    beta2 = n0.real**2 * (1 - ci**2)
    Q = [np.sqrt(n * n - beta2 + 0j) for n in N]
    # Passive forward branch: evanescent fields decay in +z.
    Q = [np.where((q.imag < 0) | ((q.imag == 0) & (q.real < 0)), -q, q) for q in Q]
    output = {}
    for pol in "sp":
        r = []
        t = []
        for ni, nj, qi, qj in zip(N[:-1], N[1:], Q[:-1], Q[1:]):
            if pol == "s":
                den = qi + qj
                r.append((qi - qj) / den)
                t.append(2 * qi / den)
            else:
                den = nj * nj * qi + ni * ni * qj
                r.append((nj * nj * qi - ni * ni * qj) / den)
                t.append(2 * ni * nj * qi / den)
        rr = r[-1]
        tt = t[-1]
        for j in range(len(indices) - 1, -1, -1):
            dj = np.asarray(thicknesses[j], dtype=float)
            if np.any(~np.isfinite(dj)) or np.any(dj < 0):
                raise ValueError("Layer thickness must be finite and nonnegative.")
            e = np.exp(2j * np.pi * Q[j + 1] * dj / wl)
            den = 1 + r[j] * rr * e * e
            tt = t[j] * tt * e / den
            rr = (r[j] + rr * e * e) / den
        flux_ratio = (Q[-1].real if pol == "s" else (ns * np.conj(Q[-1] / ns)).real) / (
            n0.real * ci
        )
        flux_ratio = np.maximum(flux_ratio, 0)
        t_power = tt * np.sqrt(flux_ratio)
        if mirror:
            t_power = np.zeros_like(tt)
        output["r" + pol] = rr
        output["t" + pol] = t_power
        output["R" + pol] = np.abs(rr) ** 2
        output["T" + pol] = np.abs(t_power) ** 2
    return _result(**output)


class CoatingCatalog:
    def __init__(self, text, allow_known_swp_repair=False, primary_um=None):
        self.source = text
        self.repairs = []
        self.materials = {}
        self.coatings = {}
        self.errors = {}
        self.primary_um = primary_um
        self.limitations = [
            "ZEC decoding unavailable; exact performance export required.",
            "Lossy incident media, tapers and replicated layer groups unsupported.",
            "TABLE under TIR transmits nothing and reflects R + T of its largest-angle row, with bare-interface phases.",
            "Finite layers are coherent, homogeneous, isotropic, and locally planar.",
        ]
        blocks = []
        current = None
        # Headless, December 2026 bug hunt: TABLE sections that the headless
        # coating edit wrote ("! NAME: added by value ..." on the line before
        # the header); see defined_by_value.
        self.value_notes = set()
        note = None
        for lineno, raw in enumerate(text.splitlines(), 1):
            clean = raw.split("!", 1)[0].strip()
            if not clean:
                marked = BY_VALUE_NOTE.match(raw)
                note = marked.group(1).upper() if marked else None
                continue
            tok = clean.split()
            kind = tok[0].upper()
            if kind in HEADERS:
                if len(tok) < 2:
                    raise ValueError(f"Missing section name at line {lineno}.")
                current = {
                    "kind": kind,
                    "name": tok[1].upper(),
                    "header": tok,
                    "rows": [],
                    "line": lineno,
                }
                blocks.append(current)
                if kind == "TABLE" and note == current["name"]:
                    self.value_notes.add(current["name"])
            elif current is not None:
                current["rows"].append((lineno, tok))
            else:
                raise ValueError(f"Data outside a section at line {lineno}.")
            note = None
        for b in blocks:
            kind = b["kind"]
            name = b["name"]
            if kind == "MATE":
                try:
                    a = np.asarray([[number(x) for x in row] for _, row in b["rows"]], float)
                    if (
                        a.ndim != 2
                        or a.shape[1] != 3
                        or len(a) == 0
                        or np.any(np.diff(a[:, 0]) <= 0)
                        or np.any(a[:, 0] <= 0)
                        or np.any(a[:, 1] <= 0)
                        or np.any(a[:, 2] > 0)
                    ):
                        raise ValueError("Invalid passive material table.")
                    if name in self.materials:
                        raise ValueError("Duplicate material definition.")
                    self.materials[name] = a
                except ValueError as e:
                    self.errors["MATE " + name] = str(e)
            elif kind != "TAPR":
                if name in self.coatings:
                    if (
                        self.coatings[name]["kind"] == "COAT"
                        and kind == "COAT"
                        and not b["rows"]
                        and not self.coatings[name]["rows"]
                        and name.startswith("I.")
                    ):
                        continue
                    self.errors[name] = "Duplicate coating definition."
                else:
                    self.coatings[name] = b
        # Validate and compile lazily so an unused unsupported catalog section
        # cannot block an otherwise supported selected coating.
        self.allow_known_swp_repair = allow_known_swp_repair
        self._compiled = {}

    def material(self, name, wl):
        name = name.upper()
        if "MATE " + name in self.errors:
            raise ValueError(self.errors["MATE " + name])
        if name not in self.materials:
            raise ValueError(f"Missing coating material {name}.")
        a = self.materials[name]
        return np.interp(wl, a[:, 0], a[:, 1]) - 1j * np.interp(wl, a[:, 0], a[:, 2])

    def compile(self, name):
        name = name.upper().removesuffix(".ZEC")
        if name in self.errors:
            raise ValueError(self.errors[name])
        if name in self._compiled:
            return self._compiled[name]
        b = self.coatings.get(name) or self.coatings.get(name + ".ZEC")
        if b is None:
            raise ValueError(f"Missing coating {name}.")
        if b["kind"] == "ENCRYPTED":
            raise ValueError(
                f"{name}: encrypted ZEC evaluation is unavailable; exact exported coating performance data are required."
            )
        if b["kind"] == "TABLE":
            angles = []
            groups = []
            for line, row0 in b["rows"]:
                row = list(row0)
                if row[0].upper() == "ANGL":
                    if len(row) != 2:
                        raise ValueError("Invalid ANGL row.")
                    angles.append(number(row[1]))
                    groups.append([])
                elif row[0].upper() == "WAVE" and groups:
                    exact = (
                        name == "SWP"
                        and angles == [45.0]
                        and row == ["WAVE", "0.850", "0.0", ".0.0", "1.0", "1.0"]
                    )
                    if exact and self.allow_known_swp_repair:
                        row[3] = "0.0"
                        self.repairs.append(
                            {
                                "coating": name,
                                "line": line,
                                "original": " ".join(row0),
                                "evaluated": " ".join(row),
                                "field": "Rp",
                                "value": 0.0,
                                "source": SWP_SOURCE,
                                "reason": "Exact malformed token copied from the public SWP tutorial; its text specifies zero reflection and unit transmission. Original dependency text retained.",
                            }
                        )
                    if len(row) not in (6, 10):
                        raise ValueError(
                            "WAVE requires wavelength, four powers, and optionally four phases."
                        )
                    v = [number(x) for x in row[1:]]
                    if len(v) == 5:
                        v += [0.0] * 4
                    groups[-1].append(v)
                else:
                    raise ValueError(f"Unexpected TABLE row at line {line}.")
            a = np.asarray(angles, float)
            if len(a) == 0 or np.any(np.diff(a) <= 0) or np.any(a < 0) or np.any(a > 90):
                raise ValueError("TABLE angles must ascend in [0,90].")
            if any(len(g) == 0 for g in groups) or any(len(g) != len(groups[0]) for g in groups):
                raise ValueError("TABLE wavelength grids differ.")
            g = np.asarray(groups, float)
            waves = g[0, :, 0]
            data = g[:, :, 1:]
            if np.any(waves <= 0) or np.any(np.diff(waves) <= 0) or not np.all(g[:, :, 0] == waves):
                raise ValueError("TABLE wavelengths must be identical ascending grids.")
            if (
                np.any(data[:, :, :4] < 0)
                or np.any(data[:, :, :4] > 1)
                or np.any(data[:, :, 0] + data[:, :, 2] > 1 + 1e-12)
                or np.any(data[:, :, 1] + data[:, :, 3] > 1 + 1e-12)
            ):
                raise ValueError("TABLE must be passive.")
            result = ("TABLE", a, waves, data)
        elif b["kind"] == "COAT" and not name.startswith("I."):
            layers = []
            for line, row in b["rows"]:
                if len(row) < 2 or len(row) > 5:
                    raise ValueError(f"Invalid layer at line {line}.")
                thickness = number(row[1])
                absolute = number(row[2]) if len(row) > 2 else 0
                loop = number(row[3]) if len(row) > 3 else 0
                if absolute != int(absolute) or loop != int(loop):
                    raise ValueError("Layer flags must be integers.")
                if loop != 0 or (len(row) > 4 and row[4] not in ("0", "")):
                    raise ValueError(
                        "Replicated or tapered layers are not supported by this bounded evaluator."
                    )
                if thickness < 0:
                    raise ValueError("Negative layer thickness.")
                self.material(row[0], 0.55)
                layers.append((row[0].upper(), thickness, absolute != 0))
            result = ("COAT", layers)
        else:
            raise ValueError(f'Unsupported coating section {b["kind"]}: {name}.')
        self._compiled[name] = result
        return result

    def defined_by_value(self, name):
        """True for a TABLE that the headless coating edit wrote: one reflectance
        and one transmittance, the same for s and p at every angle and
        wavelength, without phases. Such a table states its own behaviour at
        every angle; a TABLE from a coating file is measured over a range.
        """
        name = name.upper().removesuffix(".ZEC")
        model = self.compile(name)
        if model[0] != "TABLE" or name not in self.value_notes:
            return False
        data = model[3]
        first = data[0, 0]
        return bool(
            np.all(data == first)
            and first[0] == first[1]
            and first[2] == first[3]
            and not np.any(first[4:])
        )

    def eval(self, name, wl, ci, n0, ns, primary_um, reverse_layers=False, mirror=False):
        """Per-face hook; caller establishes layer ownership/side and mirror state.
        TABLE returns the literal documented S/P phases, converted by conjugation;
        it does not replace supplied phase with a physical-metal phase model.
        """
        model = self.compile(name)
        wl, ci, n0, ns = np.broadcast_arrays(
            np.asarray(wl, float),
            np.asarray(ci, float),
            np.asarray(n0, complex),
            np.asarray(ns, complex),
        )
        if (
            np.any(wl <= 0)
            or np.any(ci <= 0)
            or np.any(ci > 1)
            or np.any(n0.imag != 0)
            or np.any(n0.real <= 0)
        ):
            raise ValueError("Invalid coating ray inputs.")
        if model[0] == "COAT":
            layers = list(model[1])
            if mirror:
                if not layers:
                    raise ValueError("MIRROR coating must include substrate material.")
                ns = self.material(layers[-1][0], wl)
                layers = layers[:-1]
            ni = [self.material(mat, wl) for mat, _, _ in layers]
            ds = [
                thick if absolute else thick * primary_um / self.material(mat, primary_um).real
                for mat, thick, absolute in layers
            ]
            if not mirror and layers:
                # Geometry ownership supplies reversal per ray; refractive-index
                # ordering cannot identify the physical orientation of a stack.
                rev = np.broadcast_to(np.asarray(reverse_layers, bool), wl.shape)
                ni = [np.where(rev, b, a) for a, b in zip(ni, ni[::-1])]
                ds = [np.where(rev, b, a) for a, b in zip(ds, ds[::-1])]
            return stack(n0, ns, ni, ds, wl, ci, mirror=mirror)
        _, angles, waves, data = model
        if np.any(ns.imag != 0) or np.any(ns.real <= 0):
            raise ValueError("TABLE ray transition needs positive real indices.")
        lookup_ci = ci.copy()
        high = (n0.real > ns.real) & (~np.asarray(mirror))
        sin2out = (n0.real / ns.real) ** 2 * (1 - ci**2)
        # Headless, December 2026 bug hunt (divergence from v48): beyond the
        # critical angle a TABLE stopped the trace ("not verified"). It now
        # transmits nothing there and reflects what it does not absorb, R + T
        # of its largest-angle row (1 for a lossless table), with the phases of the
        # bare interface under total internal reflection (as
        # polarization.dielectric_branches). The compiled tracer does the same
        # (engine/native/physics.hpp, table).
        tir = high & (sin2out >= 1)
        lookup_ci = np.where(high, np.sqrt(np.maximum(0, 1 - sin2out)), lookup_ci)
        # Wavelength interpolation first, then cos(AOI); clamp both axes.
        shape = wl.shape
        flat_wl = wl.ravel()
        flat_ci = lookup_ci.ravel()
        interpolated = np.stack(
            [
                np.stack([np.interp(flat_wl, waves, row[:, j]) for j in range(8)], axis=-1)
                for row in data
            ],
            axis=0,
        )
        grid = np.cos(np.deg2rad(angles))[::-1]
        interpolated = interpolated[::-1]
        if len(grid) == 1:
            v = interpolated[0]
        else:
            pos = np.clip(np.searchsorted(grid, flat_ci, side="right") - 1, 0, len(grid) - 2)
            f = np.clip((flat_ci - grid[pos]) / (grid[pos + 1] - grid[pos]), 0, 1)
            k = np.arange(len(flat_wl))
            v = interpolated[pos, k] * (1 - f[:, None]) + interpolated[pos + 1, k] * f[:, None]
        v = v.reshape(shape + (8,))
        powers = [v[..., j] for j in range(4)]
        amps = [np.sqrt(powers[j]) * np.exp(-1j * np.deg2rad(v[..., j + 4])) for j in range(4)]
        amps[0] = np.where(high, -amps[0], amps[0])
        amps[1] = np.where(high, -amps[1], amps[1])
        # The standard Face Is Reflective setting ignores the transmitted fraction even for a
        # TABLE coating; count that non-propagating fraction as surface loss.
        if mirror:
            powers[2] = np.zeros_like(powers[2])
            powers[3] = np.zeros_like(powers[3])
            amps[2] = np.zeros_like(amps[2])
            amps[3] = np.zeros_like(amps[3])
        if np.any(tir):
            n1, n2 = n0.real, ns.real
            ct = np.sqrt((1 - sin2out).astype(complex))
            bare = [
                (n1 * ci - n2 * ct) / (n1 * ci + n2 * ct),
                (n2 * ci - n1 * ct) / (n2 * ci + n1 * ct),
            ]
            for j in range(2):
                reflected = np.minimum(1, powers[j] + powers[j + 2])
                amps[j] = np.where(tir, np.sqrt(reflected) * bare[j], amps[j])
                powers[j] = np.where(tir, reflected, powers[j])
                amps[j + 2] = np.where(tir, 0, amps[j + 2])
                powers[j + 2] = np.where(tir, 0, powers[j + 2])
        return _result(*amps, *powers)

    def amplitudes(
        self, name, wavelength, cos_incidence, n_in, n_out, reflective=False, reverse=False
    ):
        if not name:
            # Imported reflective defaults are bulk aluminum. Browser
            # native ideal PEC mirrors are a distinct explicit component type.
            return stack(
                n_in,
                0.7 + 7j if reflective else n_out,
                [],
                [],
                wavelength,
                cos_incidence,
                mirror=reflective,
            )
        if self.primary_um is None or not np.isfinite(self.primary_um) or self.primary_um <= 0:
            raise ValueError("Supply the design primary wavelength in micrometers.")
        return self.eval(
            name,
            wavelength,
            cos_incidence,
            n_in,
            n_out,
            self.primary_um,
            reverse_layers=reverse,
            mirror=reflective,
        )


def coherency_branches(d, n, C, n0, ns, coefficients):
    """Connect normalized coating amplitudes to existing global coherency ledger.
    Requires real dielectric output medium; mirror callers may ignore T direction.
    """
    d = np.asarray(d, float)
    n = np.asarray(n, float)
    dot = np.sum(d * n, axis=1)
    ci = np.clip(np.abs(dot), 0, 1)
    nf = np.where((dot < 0)[:, None], n, -n)
    eta = np.asarray(n0, float) / np.asarray(ns, float)
    sin2 = eta**2 * (1 - ci**2)
    dr = d - 2 * dot[:, None] * n
    dt = eta[:, None] * d + (eta * ci - np.sqrt(np.maximum(0, 1 - sin2)))[:, None] * nf
    dt /= np.maximum(np.linalg.norm(dt, axis=1), 1e-300)[:, None]
    if np.any((sin2 > 1) & ((coefficients["Ts"] + coefficients["Tp"]) > 1e-12)):
        raise ValueError("No propagating transmitted ray for nonzero coating transmission.")
    s, p = transverse_basis(d, n)
    Iss = np.einsum("ni,nij,nj->n", s, C, s).real
    Ipp = np.einsum("ni,nij,nj->n", p, C, p).real
    Isp = np.einsum("ni,nij,nj->n", s, C, p)

    def branch(direction, a, b):
        po = np.cross(s, direction)
        aa = Iss * np.abs(a) ** 2
        bb = Ipp * np.abs(b) ** 2
        ab = Isp * a * np.conj(b)
        co = (
            aa[:, None, None] * outer(s, s)
            + bb[:, None, None] * outer(po, po)
            + ab[:, None, None] * outer(s, po)
            + np.conj(ab)[:, None, None] * outer(po, s)
        )
        return direction, co, aa + bb

    R = branch(dr, coefficients["rs"], coefficients["rp"])
    T = branch(dt, coefficients["ts"], coefficients["tp"])
    A = np.maximum(0, 1 - R[2] - T[2])
    return R, T, A


def choose_branch(R, T, u):
    """Analog R/T roulette plus deterministic absorption. No child ray IDs.
    Scale incoming packet flux by survival; normalize chosen C by chosen power.
    Engine must count lost packet flux as surface absorption, not escaped power.
    """
    survival = R[2] + T[2]
    prob = np.divide(R[2], survival, out=np.zeros_like(survival), where=survival > 0)
    reflected = u < prob
    power = np.where(reflected, R[2], T[2])
    valid = power > 0
    C = np.where(reflected[:, None, None], R[1], T[1])
    C[valid] /= power[valid, None, None]
    C[~valid] = 0
    return np.where(reflected[:, None], R[0], T[0]), C, survival, reflected, valid
