"""Export the already-audited, instantiated NumPy scene to geometry.hpp schema.
No material/coating fits and no user-file execution. Private geometry stays local.
"""

import numpy as np


def export_native_geometry(scene):
    from optiland.nonsequential.components.base import _get_transform
    from optiland.nonsequential.components.refractive import RefractiveComponent
    from optiland.nonsequential.components.reflective import ReflectiveComponent
    from optiland.nonsequential.components.absorbing import AbsorbingComponent
    from optiland.nonsequential.components.geometry.analytic.plane import (
        FinitePlaneGeometry,
        PlaneGeometry,
    )
    from optiland.nonsequential.components.geometry.analytic.sphere import SphereGeometry
    from optiland.nonsequential.components.geometry.analytic.conic import ConicGeometry
    from optiland.nonsequential.components.geometry.analytic.frustum import (
        CylindricalFrustumGeometry,
    )

    def number(v):
        return float(np.asarray(v).reshape(-1)[0])

    def vec(v):
        return np.asarray(v, dtype=float).tolist()

    def sag(g):
        # C++ prepare_sag revalidates the certificate; supplied derived fields
        # also permit an exact audit of adapter arithmetic during integration.
        radius = number(g.radius)
        return dict(
            radius=radius if np.isfinite(radius) else 0.0,
            conic=number(g.conic),
            aperture=number(g.aperture_radius),
            coeff=vec(getattr(g, "coefficients", [])),
            c=number(getattr(g, "c", 0 if not np.isfinite(radius) or radius == 0 else 1 / radius)),
            b=number(
                getattr(
                    g,
                    "b",
                    (1 + number(g.conic))
                    * (0 if not np.isfinite(radius) or radius == 0 else 1 / radius) ** 2,
                )
            ),
            zmin=number(getattr(g, "zmin", 0)),
            zmax=number(getattr(g, "zmax", 0)),
            convex_sign=int(getattr(g, "convex_sign", 1)),
        )

    def cylindrical(d):
        def shape(g):
            return dict(
                radius=number(g.radius),
                conic=number(g.conic),
                aperture=number(g.half_y),
                coeff=[],
                c=number(g.c),
                b=number(g.b),
                zmin=number(g.zmin),
                zmax=number(g.zmax),
                convex_sign=1 if g.c >= 0 else -1,
            )

        return dict(
            half_x=number(d["x"]),
            half_y=number(d["y"]),
            thickness=number(d["thickness"]),
            front=shape(d["front"]),
            back=shape(d["back"]),
        )

    primitives = []
    for ordinal, c in enumerate(scene.surfaces):
        g = c.geometry
        t, R = _get_transform(c.cs)
        interaction = (
            "refractive"
            if isinstance(c, RefractiveComponent)
            else (
                "reflective"
                if isinstance(c, ReflectiveComponent)
                else "absorbing" if isinstance(c, AbsorbingComponent) else None
            )
        )
        if interaction is None:
            raise ValueError("Unsupported native component interaction " + type(c).__name__)
        row = dict(
            id=ordinal,
            name=str(c.name),
            volume=-1 if getattr(c, "volume_id", None) is None else int(c.volume_id),
            origin=vec(t),
            R=vec(R),
            beam_planar=bool(getattr(c, "beam_planar", False)),
            beam_guiding=bool(getattr(c, "beam_guiding", False)),
            inward_sign=number(getattr(c, "inward_sign", getattr(c, "geometry_inward_sign", 1))),
            geometry_inward_sign=number(getattr(c, "geometry_inward_sign", 1)),
            surface_face=int(getattr(c, "surface_face", 0)),
            interaction=interaction,
            has_coating_evaluator=hasattr(c, "coat_evaluator"),
            response_exterior_ids=sorted(getattr(c, "response_exterior_ids", [])),
        )
        if type(g).__name__ == "CylinderLensGeometry":
            row.update(
                kind="Cylindrical",
                face=int(g.face),
                side_axis=g.side_axis,
                side_sign=g.side_sign,
                **cylindrical(g.data),
            )
        elif type(g).__name__ == "GrinFaceGeometry":
            # A GRIN face intentionally shares the Python PlaneGeometry IR
            # family. Preserve its actual finite curved-volume boundary kind.
            row.update(
                kind="Grin9",
                face=int(g.face),
                radius=number(g.radius),
                length=number(g.length),
                tx=number(g.tx),
                ty=number(g.ty),
            )
        elif hasattr(g, "triangles") and hasattr(g, "outward"):
            row.update(
                kind="Polygon",
                triangles=[
                    dict(a=vec(p[0]), b=vec(p[1]), c=vec(p[2]), outward=vec(n))
                    for p, n in zip(g.triangles, g.outward)
                ],
            )
        elif hasattr(g, "coefficients") and isinstance(g, ConicGeometry):
            row.update(kind="EvenPolynomial", sag=sag(g))
        elif isinstance(g, ConicGeometry):
            row.update(kind="Conic", sag=sag(g))
        elif isinstance(g, SphereGeometry):
            row.update(
                kind="Sphere",
                radius=number(g.radius),
                aperture=None if g.aperture_radius is None else number(g.aperture_radius),
            )
        elif isinstance(g, CylindricalFrustumGeometry):
            row.update(
                kind="Frustum",
                r_front=number(g.r_front),
                r_back=number(g.r_back),
                z_front=number(g.z_front),
                z_back=number(g.z_back),
            )
        elif isinstance(g, FinitePlaneGeometry):
            aperture = (
                "Ellipse"
                if type(g).__name__ == "EllipseGeometry"
                else "Circle" if g.aperture_radius is not None else "Rectangle"
            )
            row.update(
                kind="Plane",
                aperture_kind=aperture,
                width=number(g.width),
                height=number(g.height),
                aperture=None if g.aperture_radius is None else number(g.aperture_radius),
            )
        elif isinstance(g, PlaneGeometry):
            row.update(kind="Plane", aperture_kind="Infinite")
        else:
            raise ValueError("Unsupported native geometry " + type(g).__name__)
        if interaction == "reflective":
            row["reflectance"] = number(c.reflectance)
        primitives.append(row)
    solids = []
    ownership = getattr(
        scene, "ownership", getattr(getattr(scene, "volume_backend", None), "ownership", None)
    )
    if ownership is None:
        raise ValueError("Scene has no exact volume ownership")
    for s in ownership.solids:
        d = s.data
        row = dict(
            id=int(s.index),
            material=int(s.index),
            kind=s.kind.capitalize(),
            origin=vec(s.origin),
            R=vec(s.R),
        )
        if s.kind == "cylindrical":
            row.update(kind="Cylindrical", **cylindrical(d))
        elif s.kind == "grin9":
            row.update(
                kind="Grin9",
                radius=number(s.radius),
                length=number(s.length),
                maxStep=number(s.max_step),
                tx=number(s.tx),
                ty=number(s.ty),
                coefficients=vec(s.gradient.coeff),
            )
        elif s.kind == "sphere":
            row["radius"] = number(d["radius"])
        elif s.kind == "cylinder":
            row.update(r0=number(d["r0"]), r1=number(d["r1"]), height=number(d["height"]))
        elif s.kind == "box":
            row.update(half_x=number(d["x"]), half_y=number(d["y"]), height=number(d["height"]))
        elif s.kind == "lens":
            row.update(
                radius=number(d["radius"]),
                thickness=number(d["thickness"]),
                front=sag(d["front"]),
                back=sag(d["back"]),
            )
        elif s.kind == "polygon":
            row.update(
                planes=[
                    dict(point=vec(p), outward=vec(n)) for p, n in zip(d["points"], d["normals"])
                ]
            )
            row["local_bounds"] = dict(low=vec(d["bounds"][0]), high=vec(d["bounds"][1]))
        else:
            raise ValueError("Unsupported native solid " + s.kind)
        solids.append(row)
    return dict(
        format="optical-native-geometry-v1",
        units="mm",
        matrix="row-major nested 3x3; local-to-world column-vector rotation",
        material_key="owner object ID; external AIR=0; resolve n/k independently without assuming same-name materials are equal",
        primitives=primitives,
        solids=solids,
    )


"""Run after existing Python bridge modules; validation remains authoritative.
Output is scene-owned and immutable. All indices resolved at exact source waves.
No encryption, material/environment, or interpolation gates are bypassed here.
"""


def export_native_response_profile(profile):
    return {
        "n1": float(profile.n1),
        "n2": float(profile.n2),
        "wavelengthUm": float(profile.data["wavelengthUm"]),
        "reverse": bool(profile.data["reverse"]),
        "samples": [
            {"angle": float(row[0]), "cosine": float(ci), "value": row[1:].tolist()}
            for row, ci in zip(profile.samples, profile.cosines)
        ],
        "sections": [
            {
                "angleLo": float(a),
                "angleHi": float(b),
                "coordinate": {"angle": 0, "cos": 1, "q": 2}[kind],
                "x": fit.x.tolist(),
                "c": fit.c.tolist(),
            }
            for a, b, kind, fit in profile.sections
        ],
        # c shape (4,nIntervals,6), descending cubic power, identical to SciPy.
    }


def export_native_bound_response(bound):
    # bound MUST come from CoatingResponses.bind so definition, SHA/environment,
    # exact waves, held-out accuracy, sections and critical-gap gates all ran.
    if not isinstance(bound, BoundResponse):
        raise TypeError("A validated BoundResponse is required.")
    return {
        "kind": "response",
        "name": bound.name,
        "substrate": bound.substrate,
        "interpolate": bound.catalog.mode == "interpolate",
        "profiles": [export_native_response_profile(p) for p in bound.profiles.values()],
    }


def export_native_catalog_entry(catalog, name, wavelength, reflective=False):
    """Caller selects exact wl entry and supplies dynamic actual nIn/nOut.
    Returned COAT thicknesses are physical micrometers; source text is preserved.
    Blank imported reflective faces use actual bulk aluminum, never ideal PEC.
    Native explicit ideal mirrors are a separate interaction kind.
    """
    wl = float(wavelength)
    if not np.isfinite(wl) or wl <= 0:
        raise ValueError("Invalid coating wavelength.")
    if not name:
        return {
            "kind": "stack",
            "name": "",
            "wavelengthUm": wl,
            "mirror": bool(reflective),
            "substrate": [0.7, 7.0] if reflective else None,
            "layers": [],
        }
    if catalog.primary_um is None or not np.isfinite(catalog.primary_um) or catalog.primary_um <= 0:
        raise ValueError("Supply the design primary wavelength in micrometers.")
    model = catalog.compile(name)
    if model[0] == "TABLE":
        return {
            "kind": "table",
            "name": name,
            "wavelengthUm": wl,
            "mirror": bool(reflective),
            "anglesDeg": model[1].tolist(),
            "wavelengthsUm": model[2].tolist(),
            "values": model[3].tolist(),
        }
    layers = list(model[1])
    substrate = None
    if reflective:
        if not layers:
            raise ValueError("MIRROR coating must include substrate material.")
        metal = complex(catalog.material(layers[-1][0], wl))
        substrate = [metal.real, metal.imag]
        layers = layers[:-1]
    output = []
    for material, thickness, absolute in layers:
        ni = complex(catalog.material(material, wl))
        physical = float(
            thickness
            if absolute
            else thickness
            * catalog.primary_um
            / complex(catalog.material(material, catalog.primary_um)).real
        )
        output.append({"index": [ni.real, ni.imag], "thicknessUm": physical})
    return {
        "kind": "stack",
        "name": name,
        "wavelengthUm": wl,
        "mirror": bool(reflective),
        "substrate": substrate,
        "layers": output,
    }


def export_native_physics(scene, waves):
    import inspect

    # Coating output ordinals exactly match scene.surfaces, including None.
    coats = []
    for ordinal, c in enumerate(scene.surfaces):
        evaluator = getattr(c, "coat_evaluator", None)
        if evaluator is None:
            coats.append(None)
            continue
        closure = inspect.getclosurevars(evaluator).nonlocals
        if not {"catalog", "coating", "reflective"} <= closure.keys():
            raise ValueError(f"Unrecognized coating closure on component {ordinal}.")
        catalog = closure["catalog"]
        name = closure["coating"]
        reflective = bool(closure["reflective"])
        if isinstance(catalog, BoundResponse):
            if reflective:
                raise ValueError(
                    "Measured dielectric coating data cannot be used as a reflective face override."
                )
            definition = export_native_bound_response(catalog)
        else:
            definition = {
                "kind": "catalog",
                "name": name,
                "mirror": reflective,
                "waves": [export_native_catalog_entry(catalog, name, w, reflective) for w in waves],
            }
        definition["primitive"] = ordinal
        definition["objectName"] = str(closure.get("object_name", getattr(c, "name", "")))
        definition["face"] = closure.get("face")
        coats.append(definition)
    return {
        "coatings": coats,
        "convention": "exp(-iwt), n+ik, power-normalized t; independent-ray coherency",
        "rng": "pinned PCG32 XSH-RR uint64; trace seed + stable source sampling offset (legacy source object); source-local ray id; bounce; event slot",
    }


"""Reference preparation for the standalone compiled trace prototype."""
import inspect
from optiland.nonsequential.rng import NSQRng


def native_plain(x):
    if isinstance(x, np.ndarray):
        return x.tolist()
    if isinstance(x, (np.floating, np.integer)):
        return x.item()
    if isinstance(x, dict):
        return {str(k): native_plain(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [native_plain(v) for v in x]
    if isinstance(x, (str, bool, int, float)) or x is None:
        return x
    return {"class": type(x).__name__}


def export_native_scene(request, include_initial=False):
    global __live_placement_cache
    __live_placement_cache = None
    options = request["options"]
    d = nsc_source_design(request["design"], options)
    audit, objects, materials = nsc_audit(d)
    if audit["issues"]:
        raise ValueError(str(audit["issues"]))
    multiplier = int(options.get("multiplier", 1))
    max_depth = int(options.get("maxDepth", 160))
    seed = int(options.get("seed", 42))
    if multiplier not in (1, 4, 16) or not 1 <= max_depth <= 1000 or not 0 <= seed < 2**32:
        raise ValueError("Invalid trace settings.")
    if (
        sum(
            o["params"][2] * multiplier
            for o in objects
            if o["type"] == "NSC_SR2A" and o["params"].get(2, 0) > 0 and o["params"].get(3, 0) > 0
        )
        > 2**30
    ):
        raise ValueError(
            "This run exceeds 1,073,741,824 rays across all sources and the multiplier."
        )
    scene = nsc_scene(d, objects, materials)
    beam_enabled = bool(options.get("beam", {}).get("enabled", False))
    beam = nsc_beam_collector(
        audit, dict(options, beam=dict(options.get("beam", {}), enabled=True))
    )
    from scipy.stats import qmc

    result = {
        "version": 1,
        "options": options,
        "audit": audit,
        "sources": [],
        "materialConstants": {},
        "detectors": [],
        "sobolDirections": qmc.Sobol(d=5, scramble=False, bits=30)._sv.tolist(),
        "beam": {
            "enabled": beam_enabled,
            "axis": beam.axis,
            "planes": [c.planes.tolist() for c in beam.legs.collectors],
        },
    }
    waves = nsc_active_wavelengths(d, objects)
    for owner, mat in scene.ownership.materials.items():
        result["materialConstants"][str(owner)] = [
            {"wavelength": w, "n": scalar(mat.n(w)), "k": scalar(mat.k(w))} for w in waves
        ]
    for det, o in zip(scene.detectors, [o for o in objects if o["type"] == "NSC_DETE"]):
        origin, R = _get_transform(det.cs)
        result["detectors"].append(
            {
                "name": o["comment"],
                "object": o["index"],
                "origin": origin.tolist(),
                "R": R.tolist(),
                "width": float(det.width),
                "height": float(det.height),
                "nx": det.num_pixels_x,
                "ny": det.num_pixels_y,
                "splat": det.splat,
                "absorb": det.absorb,
                "xEdges": det._x_edges.tolist(),
                "yEdges": det._y_edges.tolist(),
                "fiber": o.get("fiber"),
            }
        )
    for o in objects:
        p = o["params"]
        if o["type"] != "NSC_SR2A" or p.get(2, 0) <= 0 or p.get(3, 0) <= 0:
            continue
        wi = int(p.get(4, 0))
        spec = (
            Spectrum.monochromatic(d["wavelengths"][wi - 1]["value"])
            if wi
            else Spectrum(
                np.array([w["value"] for w in d["wavelengths"]]),
                np.array([w["weight"] for w in d["wavelengths"]]),
            )
        )
        source = TwoAngleSource(
            nsc_cs(o["origin"], o["R"]),
            spec,
            p,
            o["scale"],
            scene.polarization_ledger,
            o.get("sampling", "random"),
            scene.ownership,
            o.get("fiber"),
        )
        count = int(p[2]) * multiplier
        rng = NSQRng(nsc_source_trace_seed(d, o["index"], seed))
        initial = None
        if include_initial:
            chunks = []
            for start in range(0, count, 16384):
                ids = np.arange(start, min(start + 16384, count), dtype=np.int64)
                rays = source.generate(ids, rng)
                if len(ids) != count:
                    rays.flux *= len(ids) / count
                chunks.append(
                    {
                        "positions": rays.positions.tolist(),
                        "directions": rays.directions.tolist(),
                        "flux": rays.flux.tolist(),
                        "wavelength": rays.wavelength.tolist(),
                        "n": rays.n_current.tolist(),
                        "k": rays.k_current.tolist(),
                        "display": resolve_path_sample_mask(ids, count, 200, rng.seed).tolist(),
                    }
                )
            initial = {key: [v for chunk in chunks for v in chunk[key]] for key in chunks[0]}
        # Explicit full source state is a parity fixture, not a substitute for
        # implementing source generation in the compiled runtime.
        result["sources"].append(
            {
                "object": o["index"],
                "name": o["comment"],
                "count": count,
                "power": p[3],
                "seed": rng.seed,
                "params": p,
                "scale": o["scale"],
                "origin": o["origin"].tolist(),
                "R": o["R"].tolist(),
                "sampling": o.get("sampling", "random"),
                "wavelengths": spec.wavelengths.tolist(),
                "cdf": spec._cdf.tolist(),
                "initial": initial,
                "fiber": o.get("fiber"),
            }
        )
    if "export_native_geometry" in globals():
        result.update(export_native_geometry(scene))
    else:
        result["primitiveIntrospection"] = [
            {
                "name": c.name,
                "type": type(c).__name__,
                "geometry": native_plain(vars(c.geometry)),
                "geometryClass": type(c.geometry).__name__,
            }
            for c in scene.surfaces
        ]
    if "export_native_physics" in globals():
        result.update(export_native_physics(scene, waves))
    if "LivePlacementCache" in globals():
        try:
            __live_placement_cache = LivePlacementCache(request, objects, scene, audit)
        except ValueError:
            __live_placement_cache = None
    return result
