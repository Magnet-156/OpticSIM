#!/usr/bin/env python3
"""Persistent, offline JSON-lines adapter to the bundled optical physics.

Only the shipped engine code is executed. Requests are data, never Python code.
stdout is exclusively protocol output; imports and diagnostics go to stderr.
"""
import contextlib
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import traceback
import zipfile

PROTOCOL_OUT = sys.stdout
ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "public" / "engine"
FILES = (
    "numba-0.61.2-py3-none-any.whl",
    "vtk-9.4.2-py3-none-any.whl",
    "optiland-0.6.2-py3-none-any.whl",
    "nsc-browser-overlay.zip",
)
HASHES = {
    "optiland-0.6.2-py3-none-any.whl": "39f16425ded6a7f9825b7e4b8776713ddc4fe53c31ddddb6ed0bfb0f04725b44",
    "nsc-browser-overlay.zip": "81532326e1153feaebd3a511098c16a6900aae32e28d3e3768b129eee706f95b",
}


def emit(value):
    PROTOCOL_OUT.write(json.dumps(value, allow_nan=False, separators=(",", ":")) + "\n")
    PROTOCOL_OUT.flush()


def boot():
    fingerprint = hashlib.sha256()
    for name in FILES:
        data = (ASSETS / name).read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        if name in HASHES and digest != HASHES[name]:
            raise ValueError("Bundled optical engine integrity check failed: " + name)
        fingerprint.update(data)
    cache_base = Path(
        os.environ.get(
            "OWB_CACHE_DIR", str(Path(tempfile.gettempdir()) / "optical-workbench-headless")
        )
    )
    cache_base.mkdir(parents=True, exist_ok=True)
    target = cache_base / ("runtime-" + fingerprint.hexdigest()[:20])
    if not (target / ".complete").exists():
        stage = Path(tempfile.mkdtemp(prefix="extract-", dir=cache_base))
        try:
            for name in FILES:
                with zipfile.ZipFile(ASSETS / name) as archive:
                    for member in archive.infolist():
                        destination = (stage / member.filename).resolve()
                        if not destination.is_relative_to(stage.resolve()):
                            raise ValueError("Invalid bundled archive member")
                    archive.extractall(stage)
            (stage / ".complete").write_text(fingerprint.hexdigest())
            try:
                stage.rename(target)
            except OSError:
                if not (target / ".complete").exists():
                    # A runtime folder without its marker is stale: for example, a temp-folder
                    # cleaner removed its files and left the directories. Move it aside and retry.
                    stale = Path(tempfile.mkdtemp(prefix="stale-", dir=cache_base))
                    try:
                        if not (target / ".complete").exists():
                            target.rename(stale / "runtime")
                    except OSError:
                        pass
                    try:
                        stage.rename(target)
                    except OSError:
                        if not (target / ".complete").exists():
                            raise
                    finally:
                        shutil.rmtree(stale, ignore_errors=True)
        finally:
            if stage.exists():
                shutil.rmtree(stage)
    sys.path.insert(0, str(target))
    os.environ.setdefault("MPLBACKEND", "Agg")
    mpl_cache = cache_base / "matplotlib"
    mpl_cache.mkdir(exist_ok=True)
    os.environ.setdefault("MPLCONFIGDIR", str(mpl_cache))
    try:
        import numpy  # noqa: F401
        import scipy  # noqa: F401
        import pandas  # noqa: F401
        import matplotlib
        import yaml  # noqa: F401
        import requests  # noqa: F401
    except ImportError as exc:
        raise RuntimeError(
            "Python environment requires numpy, scipy, pandas, matplotlib, pyyaml and requests. Set OWB_PYTHON to a prepared interpreter. "
            + str(exc)
        ) from exc
    matplotlib.use("agg")
    import optiland.backend as backend

    backend.set_backend("numpy")
    scope = {"__name__": "optical_workbench_runtime"}
    for name in (
        "bridge.py",
        "pob.py",
        "polarization.py",
        "coatings.py",
        "coating_responses.py",
        "grin9.py",
        "extended_geometry.py",
        "nsc-properties.py",
        "beam-width.py",
        "nsc-bridge.py",
        "nsc-export.py",
        "live-placement.py",
    ):
        path = ASSETS / name
        exec(compile(path.read_text(), str(path), "exec"), scope)
    # Headless-only evaluation helpers. They call the inherited functions above
    # and add no physics of their own; see seq_merit.py.
    for name in ("seq_merit.py", "seq_transmission.py"):
        path = Path(__file__).resolve().parent / name
        exec(compile(path.read_text(), str(path), "exec"), scope)
    scope["__trace_progress"] = None
    return scope


class RuntimeFailure(Exception):
    """A classified failure returned to Node as {error, code, details}."""

    def __init__(self, message, code, details=None):
        super().__init__(message)
        self.code = code
        self.details = details


def audit_failure(scope, payload, error):
    """Explain a rejected NSC preparation with the structured audit issues."""
    try:
        d = scope["nsc_source_design"](payload["design"], payload.get("options", {}))
        audit = scope["nsc_audit"](d)[0]
    except Exception:
        return error
    issues = scope["safe"](audit.get("issues") or [])
    if not issues:
        return error
    text = "; ".join(
        (f"object {row['object']}: " if row.get("object") is not None else "")
        + str(row.get("message"))
        for row in issues
    )
    return RuntimeFailure(
        "The non-sequential engine audit rejected this prescription: " + text,
        "PHYSICS_AUDIT_FAILED",
        {"issues": issues},
    )


def dispatch(scope, request):
    payload = request.get("payload")
    if not isinstance(payload, dict):
        raise ValueError("payload must be an object")
    design = payload.get("design", {})
    if not isinstance(design, dict):
        raise ValueError("design must be an object")
    if design.get("coherent"):
        raise ValueError(
            "Coherent mode is not exposed by this headless adapter. Use an incoherent design or the original coherent engine."
        )
    is_nsc = design.get("mode") == "NSC" or bool(design.get("objects"))
    operation = request.get("operation", "request")
    if operation == "prepare":
        if not is_nsc or payload.get("action") != "trace":
            raise ValueError("Compiled preparation supports non-sequential trace requests only")
        try:
            return scope["export_native_scene"](payload)
        except ValueError as exc:
            raise audit_failure(scope, payload, exc) from exc
    if operation == "placement":
        # The website's audited translation-only update. The cache belongs to
        # the most recent successful export_native_scene; None means the change
        # is more than finite NSOP XYZ placement and needs a full preparation.
        cache = scope.get("__live_placement_cache")
        if not is_nsc or payload.get("action") != "trace":
            raise ValueError("Placement updates support non-sequential trace requests only")
        if cache is None:
            return {
                "patch": None,
                "reason": "No audited scene is available for a placement update.",
            }
        try:
            patch = cache.patch(payload)
        except Exception as exc:  # fail closed: a full audited preparation follows
            return {"patch": None, "reason": "Placement update unavailable: " + str(exc)}
        return {"patch": patch, "reason": cache.last_fallback}
    if operation != "request":
        raise ValueError("Unknown runtime operation")
    if not is_nsc and payload.get("action") == "merit":
        return scope["seq_merit"](payload)
    if payload.get("action") == "material":
        return scope["seq_material"](payload)
    if not is_nsc and payload.get("action") == "glass_data":
        return scope["seq_glass_data"](payload)
    if not is_nsc and payload.get("action") == "wavefront":
        return scope["seq_wavefront"](payload)
    if not is_nsc and payload.get("action") == "mtf":
        return scope["seq_mtf"](payload)
    if not is_nsc and payload.get("action") == "transmission":
        return scope["seq_transmission"](payload)
    if not is_nsc and payload.get("action") == "inspect":
        try:
            lens, mapping, frames = scope["build_design"](design)
            result = {
                "issues": [],
                "valid": True,
                "surfaceCount": len(mapping),
                "entrancePupilDiameterMm": scope["scalar"](lens.paraxial.EPD()),
                "materials": scope["seq_material_sources"](design),
                "executionEngine": "native-python-reference",
                "scope": "Prescription construction and material/pupil audit; this is not a ray trace.",
            }
            # 0.17.0: the engine model of each toroidal, biconic and ideal-lens surface.
            models = {
                "TOROIDAL": "toroidal sag, standard ZMX definition (Optiland ToroidalGeometry)",
                "BICONICX": "biconic sag, standard ZMX definition (headless BiconicGeometry)",
                "PARAXIAL": "ideal thin lens (Optiland thin-lens interaction), no Fresnel loss",
                "IRREGULA": "irregular surface, standard ZMX definition: standard sag plus Zs rho^4 + Za rho'y^2 + Zc rho^2 rho'y (rho normalised to the semi-diameter; headless IrregularGeometry, or Optiland StandardGeometry when the three terms are zero), decentred then tilted about x and y around its vertex; later surfaces keep their positions",
            }
            listed = [
                {"surface": i, "id": s["id"], "type": s["type"], "model": models[s["type"]]}
                for i, s in enumerate(design["surfaces"])
                if s["type"] in models
            ]
            if listed:
                result["surfaces"] = listed
            note = scope["first_order_note"](design)
            if note:
                result["firstOrderNote"] = note
            sag = payload.get("options", {}).get("sag")
            if sag:
                # Engine sag at local (x, y) points of one surface, design units.
                scale = scope["SCALE"][design["units"]]
                engine = mapping.index(
                    next(i for i, s in enumerate(design["surfaces"]) if s["id"] == sag["surface"])
                )
                xy = scope["np"].asarray(sag["points"], dtype=float) * scale
                z = lens.surfaces.surfaces[engine].geometry.sag(xy[:, 0], xy[:, 1])
                result["sag"] = [float(v) / scale for v in scope["np"].asarray(z, dtype=float)]
            return result
        except Exception as exc:
            return {
                "issues": [{"severity": "error", "message": str(exc)}],
                "valid": False,
                "executionEngine": "native-python-reference",
            }
    function = "nsc_request" if is_nsc else "run_request"
    result = json.loads(scope[function](payload))
    result["executionEngine"] = "native-python-reference"
    if "engine" in result:
        result["engine"] = "Optiland 0.6.2 · NumPy float64 · native Python"
    return result


def main():
    try:
        with contextlib.redirect_stdout(sys.stderr):
            scope = boot()
        emit({"type": "ready", "python": sys.version.split()[0]})
    except Exception as exc:
        emit({"type": "fatal", "error": str(exc)})
        if os.environ.get("OWB_DEBUG"):
            traceback.print_exc(file=sys.stderr)
        return 1
    for line in sys.stdin:
        request = None
        try:
            request = json.loads(line)
            if not isinstance(request, dict):
                raise ValueError("Request must be an object")
            with contextlib.redirect_stdout(sys.stderr):
                result = dispatch(scope, request)
            emit({"id": request.get("id"), "result": result})
        except Exception as exc:
            reply = {
                "id": request.get("id") if isinstance(request, dict) else None,
                "error": str(exc),
            }
            if isinstance(exc, RuntimeFailure):
                reply["code"] = exc.code
                if exc.details is not None:
                    reply["details"] = exc.details
            elif isinstance(exc, ValueError):
                # Inherited adapters signal physical/validation rejection with
                # ValueError (unresolved glass, failed intersection check, ...).
                reply["code"] = "PHYSICS_REJECTED"
            else:
                reply["code"] = "ENGINE_ERROR"
            emit(reply)
            if os.environ.get("OWB_DEBUG"):
                traceback.print_exc(file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
