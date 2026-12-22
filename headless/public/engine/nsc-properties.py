"""Read-only advisory decoding for supported legacy NSC records.

This is NOT an authoritative raw ZMX schema and does NOT authorize silently
ignoring every NSCS record. `confidence` distinguishes documented semantics,
paired-example evidence, and remaining raw-field inference. Unknown patterns
stay unresolved. All indices below are zero-based after the NSCS subcode.
Usage: python public/engine/nsc-properties.py path/to/project.optics.json
"""

import json, math, re, sys

BASE = "Non-sequential reference documentation topic: "
SOURCES = {
    "pure_nsc": BASE + "Non_sequential_UI_Mode.html",
    "polarization": BASE + "Polarization_System_Explorer.html",
    "sources": BASE + "Sources.html",
    "sobol": BASE + "Random_vs_Sobol_Sampling.html",
    "coherence": BASE + "Coherence_Length_Modeling.html",
    "aperture": BASE + "General_Settings.html",
    "draw": BASE + "Draw_object_properties_non_sequential_component_editor.html",
    "diffraction": BASE + "Diffraction_object_properties_non_sequential_component.html",
    "importance": BASE + "Importance_Sampling.html",
    "faces": BASE + "Coat_Scatter.html",
    "detector": BASE + "Detector_Settings.html",
    "ray_settings": BASE + "Ray_Trace_Settings.html",
    "units": BASE + "Units.html",
    "ftir_example": "Public worked example: modeling frustrated total internal reflection in non-sequential mode",
    "optimization_example": "Public worked example: how to optimize non-sequential optical systems",
}
SAMPLES = "Samples/Non-sequential/"
DECIMAL = re.compile(r"^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?$")


def numbers(a):
    if any(not DECIMAL.fullmatch(t) for t in a):
        raise ValueError("Non-numeric token")
    out = [float(t.replace("D", "E").replace("d", "e")) for t in a]
    if any(not math.isfinite(v) for v in out):
        raise ValueError("Nonfinite token")
    return out


def result(category, meaning, confidence, evidence=(), **data):
    return dict(
        category=category, meaning=meaning, confidence=confidence, evidence=list(evidence), **data
    )


def classify_record(line, kind):
    a = re.findall(r'"[^"]*"|\S+', line)
    key = a[0] if a else ""
    try:
        if key == "NSOA" and a[1:] == ["0", '""']:
            return result(
                "inactive",
                "No user-defined aperture is selected.",
                "paired_example",
                [SOURCES["aperture"], SAMPLES + "Miscellaneous/User aperture sample.zmx"],
            )
        if key == "NSOU":
            v = numbers(a[1:])
            if len(v) == 12 and v[:7] == [0] * 7 and v[10:] == [0, 0]:
                return result(
                    "inactive",
                    "No position/material solve selectors; retain cached Nd, Vd, partial dispersion and use exact imported AGF.",
                    "paired_example_and_catalogue_match",
                    [
                        SAMPLES + "Miscellaneous/Freeform optimization.zmx",
                        SAMPLES + "Birefringence/Color Fringes.ZMX",
                    ],
                    cached_nd=v[7],
                    cached_vd=v[8],
                    cached_partial_dispersion=v[9],
                )
        if key == "NSOF" and kind in (
            "NSC_NULL",
            "NSC_CBLK",
            "NSC_RBLK",
            "NSC_SLEN",
            "NSC_EVAS",
            "NSC_SR2A",
            "NSC_DETE",
            "NSC_POBJ",
            "NSC_SPHE",
            "NSC_ELLI",
        ):
            v = numbers(a[1:])
            if (
                v == [0, 0, 0, 0]
                or len(v) == 2
                and (101 <= v[0] <= 112 or 201 <= v[0] <= 212)
                and v[1] == 0
            ):
                return result(
                    "inactive",
                    "Diffractive order splitting disabled; zero order-efficiency slots. Valid only for the listed non-diffractive NSC object types.",
                    "paired_example",
                    [
                        SOURCES["diffraction"],
                        SAMPLES + "Colorimetry/Example 3 Grating Splits up Color.ZMX",
                    ],
                )
        if key != "NSCS":
            return result("unresolved", "Not classified here.", "unresolved")
        code = int(a[1])
        tail = a[2:]
        if code == 1 and len(tail) == 2:
            face = int(tail[0])
            coat = tail[1].upper()
            return result(
                "inactive" if coat in ("_NONE_", "NONE", '""') else "active",
                "Per-face coating assignment.",
                "paired_example",
                [SOURCES["faces"]],
                face=face,
                coating=coat,
            )
        if code == 2:
            v = numbers(tail)
            if (
                len(v) == 9
                and v[0] == int(v[0])
                and 0 <= v[0] <= 50
                and v[1:7] == [0, 0, 0, 1, 0, 0]
                and v[7] in (0, 1, 2)
                and v[8] == 0
            ):
                return result(
                    "active" if v[7] else "inactive",
                    "Unscattered face with default/reflective/absorbing override; enum position inferred from two specific primary examples, not formal raw schema.",
                    "paired_example",
                    [
                        SOURCES["faces"],
                        SAMPLES + "Fibers/Core clad fiber.zmx",
                        SAMPLES
                        + "Geometry Creation/Boolean Example 3-  a diffractive scattering Boolean object.ZMX",
                    ],
                    face=int(v[0]),
                    scatter="none",
                    face_is=["object_default", "reflective", "absorbing"][int(v[7])],
                )
        if code == 6:
            v = numbers(tail)
            if len(v) == 11 and v[0] == 1 and v[3:9] == [0] * 6 and v[9] in (0, 1) and v[10] == 0:
                return result(
                    "active",
                    "Random source polarization, no initial phase/pre-propagation/reversal/coherence degradation, selected sampler. Jx/Jy are inactive under random polarization. Zero coherence length means degradation OFF, not incoherent.",
                    "paired_example",
                    [
                        SOURCES["sources"],
                        SOURCES["coherence"],
                        SOURCES["sobol"],
                        SAMPLES + "Sources/sobol sampling.ZMX",
                        SAMPLES
                        + "Coherence Interference and Diffraction/Interference Example 3- Coherence Length Reduces Fringe Visibility.ZMX",
                    ],
                    random_polarization=True,
                    jx=v[1],
                    jy=v[2],
                    phase_x_degrees=v[3],
                    phase_y_degrees=v[4],
                    initial_phase_degrees=v[5],
                    coherence_length=v[6],
                    prepropagation=v[7],
                    reverse_rays=bool(v[8]),
                    sampler=["random", "sobol"][int(v[9])],
                    bulk_scatter="many",
                )
        if code == 7:
            if (
                tail == ["1", "0", "1", "1"]
                or len(tail) == 3
                and tail[0] == "2"
                and numbers(tail[1:]) == [0, 0]
            ):
                return result(
                    "inactive",
                    "Source array type None; dormant 1x1 counts and zero spacing.",
                    "paired_example",
                    [SOURCES["sources"], SAMPLES + "Sources/Array of diodes.ZMX"],
                )
            if (
                len(tail) == 9
                and tail[0] == "3"
                and numbers(tail[1:8]) == [0, 1, 1, 1, 0.44, 0.64, 3]
                and tail[8] == '""'
            ):
                return result(
                    "inactive",
                    "System-wavelength source colour mode; dormant colour/spectrum fitting fields and no spectrum filename.",
                    "paired_example",
                    [
                        SOURCES["sources"],
                        SAMPLES + "Colorimetry/Example 1  Two-color mixing gives white.ZMX",
                    ],
                )
        if code == 11:
            v = numbers(tail)
            if len(v) == 4 and v[0] == 1 and v[3] == 0 and all(x == int(x) and x >= 0 for x in v):
                return result(
                    "metadata",
                    "Drawing resolution and tessellation counts; exact analytic intersections must not depend on drawing tessellation.",
                    "paired_example_and_documented_semantics",
                    [SOURCES["draw"]],
                    resolution_record=v,
                )
        if code == 24:
            v = numbers(tail)
            if v == [0, 0] or len(v) == 4 and v[0] in range(1, 7) and v[1:] == [0, 0, 1]:
                return result(
                    "inactive",
                    "Importance sampling disabled; six dormant target object/radius/solid-angle slots.",
                    "paired_example",
                    [
                        SOURCES["importance"],
                        SAMPLES + "Scattering/Importance Sampling Demonstration.ZMX",
                    ],
                )
        if code == 22:
            v = numbers(tail)
            if len(v) == 5 and v[:2] == [0, 1] and v[2] in (0, 1) and v[3] == 0 and v[4] in (0, 1):
                return result(
                    "candidate_active" if kind.startswith("NSC_DET") else "candidate_inactive",
                    "Reconstructed layout: Global XYZ rotation=off, Normalize Coherent Power=on, optional Object Is Detector, Show As=default, candidate Pixel Interpolation. Public optimization final system explicitly uses pixel interpolation and has final flag 1; no controlled toggle fixture was found. The final flag maps to pixel interpolation by paired-example reconstruction; preserve it and allow an explicit analysis override.",
                    "inferred_not_verified",
                    [SOURCES["aperture"], SOURCES["detector"], SOURCES["optimization_example"]],
                    candidate_global_xyz=bool(v[0]),
                    candidate_normalize_coherent_power=bool(v[1]),
                    candidate_object_is_detector=bool(v[2]),
                    candidate_show_as=int(v[3]),
                    candidate_pixel_interpolation=bool(v[4]),
                )
        signature = " ".join(tail)
        if code in (20, 23) and not tail:
            return result(
                "candidate_inactive",
                "Empty object-routing list. Exact assignment to Consider versus Ignore not established; both lists empty has no route restriction.",
                "inferred_not_verified",
                [SOURCES["ray_settings"]],
            )
        if code == 21 and numbers(tail) == [0] * 10:
            return result(
                "inactive",
                "Empty legacy routing/scatter-target slots. All ten zero slots and omitted list occur interchangeably on standard source, solid and detector examples; zero values do not enable scatter or limit intersection routing. Changed/nonzero values remain unsupported.",
                "empirical_default_reconstruction",
                [
                    SOURCES["ray_settings"],
                    SOURCES["importance"],
                    SAMPLES + "Scattering/Tabular BSDF scattering surface.ZMX",
                ],
            )
        if code == 4 and numbers(tail) == [0, 0, 0, 2, 0, 0, 0, 1, 0, 0]:
            return result(
                "candidate_inactive",
                "Guarded stock baseline. Verified payload1=Rays Ignore (0 Never); payload4=Do Not Draw (0 false). Payload0 is object colour. Payload7=1 plausibly Fast Ray Trace (default on, acceleration only); payload3=2 is a retained legacy default with no matched control. Do not invent active meanings for remaining zero fields or accept changed signatures.",
                "empirical_default_reconstruction",
                [
                    SOURCES["draw"],
                    SOURCES["ray_settings"],
                    SOURCES["ftir_example"],
                    SAMPLES
                    + "Geometry Creation/Boolean Example 3-  a diffractive scattering Boolean object.ZMX",
                    SAMPLES + "Miscellaneous/Digital_projector_flys_eye_homogenizer.zmx",
                ],
                rays_ignore="never",
                do_not_draw=False,
                legacy_control_signature=[0, 0, 0, 2, 0, 0, 0, 1, 0, 0],
            )
        if code == 8 and numbers(tail) == [0, 0, 1, 0]:
            return result(
                "metadata",
                "Drawing opacity=100% (payload0; public FTIR sample sets9 for documented10% opacity), row colour default, UDA scale1 dormant because NSOA disables aperture, trailing default0. Bulk/index physics uses separate NSOB/NSOG/NSBR records when present.",
                "paired_example_and_default_reconstruction",
                [
                    SOURCES["ftir_example"],
                    SOURCES["draw"],
                    SOURCES["aperture"],
                    SAMPLES + "Scattering/Bulk scatter.ZMX",
                    SAMPLES + "GRINs/GRIN prism.ZMX",
                    SAMPLES + "Birefringence/Color Fringes.ZMX",
                ],
                opacity=1,
                uda_scale=1,
            )
        if code == 10 and tail == ["1", '""']:
            return result(
                "candidate_inactive",
                "Empty legacy named property, observed for all513 stock objects including optically active GRIN, bulk-scatter, birefringent and coated models, plus public TIR/optimized examples. No external model is named; retain this exact stock baseline with the model-level reconstruction note. Changed signature remains unsupported.",
                "inferred_not_verified",
            )
    except (ValueError, IndexError):
        pass
    return result(
        "unresolved",
        "Different or malformed signature requires evaluation; retain source and block unimplemented active behavior.",
        "unresolved",
    )


def profile(design):
    rows = []
    for o in design.get("objects", []):
        for line in o["raw"]:
            if line.split() and line.split()[0] in ("NSCS", "NSOA", "NSOU", "NSOF"):
                item = classify_record(line, o["type"])
                item["object"] = o["index"]
                item["record"] = line.strip()
                rows.append(item)
    return {
        "purpose": "Advisory, confidence-labelled profile; not a blanket compatibility allowlist. No source is modified. Exact empirical baselines are reconstructed automatically with one common warning.",
        "sources": SOURCES,
        "records": rows,
    }


EMPIRICAL_WARNING = "Saved legacy NSC defaults and detector interpolation are reconstructed from public examples; raw records are retained, and changed unimplemented settings are rejected. This is an independent ray calculation, not a numerical external-solver equivalence claim."


def nsc_properties(d, o, detector_binning=None):
    """Engine hooks. Known exact defaults are accepted, with one common warning.
    detector_binning=None uses reconstructed saved interpolation (if present).
    Explicit 'nearest' or 'linear' selects the engine analysis mode independently.
    """
    raw = o.get("raw", [])
    if isinstance(raw, dict):
        raw = raw.get("raw", [])
    kind = o.get("type", "")
    out = {
        "faces": {},
        "sampling": "random",
        "random_polarization": True,
        "coherence_length": 0,
        "initial_phase_degrees": 0,
        "prepropagation": 0,
        "reverse_rays": False,
        "source_array": "none",
        "source_color": "system_wavelengths",
        "importance_sampling": False,
        "pixel_interpolation": False,
        "normalize_coherent_power": True,
        "use_global_xyz_rotation": False,
        "object_is_detector": kind.startswith("NSC_DET"),
        "rays_ignore": "never",
        "do_not_draw": False,
        "warnings": [],
        "errors": [],
        "retained_inactive": [],
        "evidence": [],
    }
    if detector_binning not in (None, "nearest", "linear"):
        out["errors"].append("Unknown independent detector binning mode.")
    seen = set()
    for line in raw:
        a = re.findall(r'"[^"]*"|\S+', line)
        if not a or a[0] not in ("NSCS", "NSOA", "NSOU", "NSOF"):
            continue
        r = classify_record(line, kind)
        category = r["category"]
        code = a[1] if a[0] == "NSCS" else a[0]
        if category == "unresolved":
            out["errors"].append(r["meaning"] + " " + line.strip())
            continue
        if category.startswith("candidate") and EMPIRICAL_WARNING not in out["warnings"]:
            out["warnings"].append(EMPIRICAL_WARNING)
        if category in ("inactive", "metadata", "candidate_inactive"):
            out["retained_inactive"].append(line.strip())
        if a[0] == "NSCS" and code == "4":
            out.update(rays_ignore=r["rays_ignore"], do_not_draw=r["do_not_draw"])
        if a[0] == "NSCS" and code == "1":
            out["faces"].setdefault(r["face"], {})["coating"] = (
                None if r["coating"] in ("_NONE_", "NONE", '""') else r["coating"]
            )
        if a[0] == "NSCS" and code == "2":
            out["faces"].setdefault(r["face"], {}).update(
                face_is=r["face_is"], scatter=r["scatter"]
            )
        if a[0] == "NSCS" and code == "6":
            out.update(
                {
                    key: r[key]
                    for key in [
                        "random_polarization",
                        "coherence_length",
                        "initial_phase_degrees",
                        "prepropagation",
                        "reverse_rays",
                    ]
                }
            )
            out["sampling"] = r["sampler"]
            out["bulk_scatter"] = r["bulk_scatter"]
        if a[0] == "NSCS" and code == "22":
            out["use_global_xyz_rotation"] = r["candidate_global_xyz"]
            out["normalize_coherent_power"] = r["candidate_normalize_coherent_power"]
            out["object_is_detector"] = r["candidate_object_is_detector"] or kind.startswith(
                "NSC_DET"
            )
            out["saved_pixel_interpolation"] = r["candidate_pixel_interpolation"]
            out["pixel_interpolation"] = (
                r["candidate_pixel_interpolation"] if kind.startswith("NSC_DET") else False
            )
        for e in r.get("evidence", []):
            if e not in seen:
                out["evidence"].append(e)
                seen.add(e)
    if detector_binning is not None and kind.startswith("NSC_DET"):
        out["pixel_interpolation"] = detector_binning == "linear"
    return out


PURE_NSC_INACTIVE_HEADERS = {
    # Pure NSC has no LDE source/field/pupil launch. Source objects define rays.
    "ENPD",
    "FNUM",
    "OBNA",
    "FLOA",
    "XFLN",
    "YFLN",
    "FWGN",
    "VDXN",
    "VDYN",
    "VCXN",
    "VCYN",
    "VANN",
    "RAIM",
    # Sequential analysis defaults and UI/catalogue-substitution state only for
    # the requested incoherent detector trace. Source/face polarization stays live.
    "POLS",
    "ROPD",
    "PICB",
    "VERS",
    "NAME",
    "PFIL",
    "LANG",
    "NOTE",
    "COMM",
}
LEGACY_NSC_HEADER_BASELINES = {
    "GFAC": [0, 0],
    "PUSH": [0, 0, 0, 0, 0, 0],
    "SDMA": [0, 1, 0],
    "GLRS": [1, 0],
    "GSTD": [0, 100, 100, 100, 100, 100, 100, 0, 1, 1, 0, 0, 1, 1, 1, 1, 1, 1],
}
LENS_SCALES = {"MM": 1.0, "CM": 10.0, "M": 1000.0, "IN": 25.4, "INCH": 25.4}
IRRADIANCE_UNITS = {
    "MM": ("W/mm²", 1.0),
    "CM": ("W/cm²", 100.0),
    "ME": ("W/m²", 1000000.0),
    "M": ("W/m²", 1000000.0),
    "IN": ("W/in²", 25.4**2),
    "INCH": ("W/in²", 25.4**2),
}


def nsc_system_profile(d):
    out = {
        "warnings": [],
        "errors": [],
        "retained_inactive": [],
        "irradianceUnit": "W/mm²",
        "irradianceDisplayFactor": 1,
        "internalIrradianceUnit": "W/mm²",
        "fluxUnit": "W",
        "evidence": [SOURCES["pure_nsc"], SOURCES["polarization"], SOURCES["units"]],
    }
    if d.get("mode") != "NSC":
        out["errors"].append(
            "This profile applies only to pure MODE NSC, never mixed mode or sequential."
        )
        return out
    saw_unit = False
    for line in d.get("header", []):
        a = line.split()
        if not a:
            continue
        key = a[0].upper()
        try:
            if key in PURE_NSC_INACTIVE_HEADERS:
                out["retained_inactive"].append(line)
                continue
            if key in LEGACY_NSC_HEADER_BASELINES:
                if numbers(a[1:]) != LEGACY_NSC_HEADER_BASELINES[key]:
                    out["errors"].append("Changed legacy header baseline: " + line)
                else:
                    out["retained_inactive"].append(line)
                    if EMPIRICAL_WARNING not in out["warnings"]:
                        out["warnings"].append(EMPIRICAL_WARNING)
                continue
            if key == "MODE":
                if a[1:] != ["NSC"]:
                    out["errors"].append("Conflicting MODE record.")
            elif key == "UNIT":
                saw_unit = True
                if len(a) == 2 and a[1] in LENS_SCALES:
                    out["lensUnit"] = a[1]
                elif (
                    len(a) == 8
                    and a[1] in LENS_SCALES
                    and a[2:5] == ["X", "W", "X"]
                    and a[5] in IRRADIANCE_UNITS
                    and a[6:] == ["MR", "CPMM"]
                ):
                    out["lensUnit"] = a[1]
                    out["irradianceUnit"], out["irradianceDisplayFactor"] = IRRADIANCE_UNITS[a[5]]
                else:
                    out["errors"].append("Unsupported UNIT layout: " + line)
                if "lensUnit" in out and d.get("units", "").upper() != out["lensUnit"]:
                    out["errors"].append("UNIT record and canonical lens units disagree.")
            elif key == "ENVD":
                if numbers(a[1:]) not in ([20, 1], [20, 1, 0]):
                    out["errors"].append(
                        "Non-reference environment requires thermal/pressure evaluation."
                    )
            elif key == "FTYP":
                if len(a) < 5 or numbers([a[4]])[0] != len(d.get("wavelengths", [])):
                    out["errors"].append("Active wavelength count mismatch.")
            elif key in ("GCAT", "WAVM", "WAVL", "WWGT", "PWAV", "COFN"):
                pass
            elif key == "NSCD":
                out["savedNscNumericalSettings"] = numbers(a[1:])
                out["warnings"].append(
                    "Saved NSCD controls are retained; this engine uses explicit trace cutoffs and reports residual/truncated power."
                )
            else:
                out["errors"].append("Unknown active system record: " + line)
        except (ValueError, IndexError):
            out["errors"].append("Malformed system record: " + line)
    if not saw_unit:
        out["errors"].append("Missing UNIT record.")
    return out


def nsc_design_properties(d, detector_binning=None):
    """Aggregate once; warnings do not repeat across objects."""
    system = nsc_system_profile(d)
    objects = {}
    warnings = list(system["warnings"])
    errors = list(system["errors"])
    for o in d.get("objects", []):
        props = nsc_properties(d, o, detector_binning)
        objects[o["index"]] = props
        for warning in props["warnings"]:
            if warning not in warnings:
                warnings.append(warning)
        errors.extend("Object " + str(o["index"]) + ": " + error for error in props["errors"])
    return {"system": system, "objects": objects, "warnings": warnings, "errors": errors}
