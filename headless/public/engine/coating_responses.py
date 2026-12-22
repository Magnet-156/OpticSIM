"""Measured independent-ray coating responses; no coherent phase model.

Branch powers plus relative S/P phase fix an arbitrary common-phase gauge.
Interpolation is explicit opt-in, has measured withheld errors, and is never
used across a critical gap or outside the recorded material/environment domain.
"""

import base64, hashlib, json
import numpy as np
from scipy.interpolate import CubicSpline

RESPONSE_MATERIAL_FIELDS = (
    "name",
    "formula",
    "coefficients",
    "nd",
    "vd",
    "min",
    "max",
    "transmission",
    "thermal",
)
RESPONSE_LIMIT = 1e-6  # absolute branch-power / complex cross-coherency error


def response_material_definition(glass):
    return {k: glass[k] for k in RESPONSE_MATERIAL_FIELDS}


def response_table_definition(catalog, name):
    """Bind measured TABLE behavior to its complete numeric prescription.

    Comments, whitespace and equivalent numeric spelling do not change optics.
    Compilation still rejects malformed data except the separately documented
    SWP token repair, whose original text and provenance remain in the project.
    """
    model = catalog.compile(name)
    if model[0] != "TABLE":
        raise ValueError(f"{name}: calibration requires a TABLE definition.")
    return {
        "kind": "TABLE",
        "anglesDeg": model[1].tolist(),
        "wavelengthsUm": model[2].tolist(),
        "values": model[3].tolist(),
    }


def response_coordinate(angle, kind, n1, n2):
    angle = np.asarray(angle, float)
    if kind == "angle":
        return angle
    ci = np.cos(np.deg2rad(angle))
    if kind == "cos":
        return ci
    if kind == "q":
        return np.sqrt(np.abs(1 - (n1 / n2) ** 2 * (1 - ci * ci)))
    raise ValueError("Unknown coating interpolation coordinate.")


def response_rows(value):
    rows = np.asarray(value, float)
    if (
        rows.ndim != 2
        or rows.shape[1] != 7
        or not 1 <= len(rows) <= 100000
        or np.any(~np.isfinite(rows))
    ):
        raise ValueError("Coating samples require angle, four powers and two relative phases.")
    if np.any(rows[:, 0] < 0) or np.any(rows[:, 0] >= 90):
        raise ValueError("Coating angle outside [0,90).")
    power = rows[:, 1:5]
    if (
        np.any(power < 0)
        or np.any(power > 1 + 2e-11)
        or np.any(power[:, 0] + power[:, 2] > 1 + 2e-11)
        or np.any(power[:, 1] + power[:, 3] > 1 + 2e-11)
    ):
        raise ValueError("Non-passive coating samples.")
    return rows


def response_amplitudes(value):
    v = np.asarray(value, float)
    if np.any(~np.isfinite(v)) or np.any(v[..., :4] < -2e-12):
        raise ValueError("Invalid interpolated coating power.")
    powers = [np.maximum(v[..., j], 0) for j in range(4)]
    amplitudes = [
        np.sqrt(powers[0]),
        np.sqrt(powers[1]) * np.exp(1j * v[..., 4]),
        np.sqrt(powers[2]),
        np.sqrt(powers[3]) * np.exp(1j * v[..., 5]),
    ]
    return _result(*amplitudes, *powers)


def response_cross(value):
    v = np.asarray(value, float)
    a = response_amplitudes(v)
    return np.stack([a["rp"] * np.conj(a["rs"]), a["tp"] * np.conj(a["ts"])], axis=-1)


class CoatingResponses:
    is_response = True

    def __init__(self, data, design):
        if (
            data.get("format") != "optical-workbench-coating-response"
            or data.get("version") != 1
            or data.get("convention") != "independent-ray-coherency"
        ):
            raise ValueError("Unsupported coating-response format or phase convention.")
        if data.get("mode") not in ("samples", "interpolate"):
            raise ValueError("Unknown coating-response mode.")
        if data.get("environment") != {"temperatureC": 20, "pressureAtm": 1, "adjustIndex": False}:
            raise ValueError("Only reference-environment coating responses are supported.")
        if (
            not np.isfinite(data["primaryUm"])
            or data["primaryUm"] <= 0
            or abs(data["primaryUm"] - design["wavelengths"][design.get("primary", 0)]["value"])
            > 1e-13
        ):
            raise ValueError("Coating responses do not match the design primary wavelength.")
        self.mode = data["mode"]
        self.data = data
        self.design = design
        self.coatings = {}
        self.profiles = {}
        self._bound = {}
        self.repairs = []
        self.limitations = []
        for p in data["profiles"]:
            if not isinstance(p["reverse"], bool):
                raise ValueError("Coating direction must be a boolean.")
            key = (
                p["coating"].upper().removesuffix(".ZEC"),
                p["substrate"].upper(),
                bool(p["reverse"]),
                float(p["wavelengthUm"]),
            )
            if key in self.profiles:
                raise ValueError("Duplicate coating-response profile.")
            if p.get("external") != "AIR":
                raise ValueError("Only measured AIR/substrate responses are supported.")
            if not np.isfinite(p["nIn"] + p["nOut"]) or min(p["nIn"], p["nOut"], key[3]) <= 0:
                raise ValueError("Invalid coating profile indices or wavelength.")
            self.profiles[key] = p
            self.coatings[key[0]] = True

    def compile(self, name):
        if name.upper().removesuffix(".ZEC") not in self.coatings:
            raise ValueError("Missing coating response.")

    def identity(self, name):
        entries = [c for c in self.data["coatings"] if c["name"].upper() == name]
        if len(entries) != 1:
            raise ValueError(f"{name}: one calibration identity is required.")
        item = entries[0]
        if item.get("kind", "encrypted-sha256") not in ("encrypted-sha256", "table-definition-v1"):
            raise ValueError(f"{name}: unsupported calibration identity.")
        return item

    def verify_identity(self, name):
        identity = self.identity(name)
        if identity.get("kind", "encrypted-sha256") == "table-definition-v1":
            catalogs = [
                CoatingCatalog(d["text"], allow_known_swp_repair=True)
                for d in self.design.get("dependencies", [])
                if d["kind"] == "coatings"
            ]
            matches = [c for c in catalogs if name in c.coatings or name + ".ZEC" in c.coatings]
            if len(matches) != 1 or response_table_definition(matches[0], name) != identity.get(
                "definition"
            ):
                raise ValueError(f"{name}: readable TABLE definition differs from the calibration.")
        else:
            files = [
                d
                for d in self.design.get("dependencies", [])
                if d["kind"] == "encrypted-coating"
                and d["name"].replace("\\", "/").split("/")[-1].upper() == name + ".ZEC"
            ]
            if len(files) != 1 or hashlib.sha256(
                base64.b64decode(files[0]["text"], validate=True)
            ).hexdigest() != identity.get("sha256"):
                raise ValueError(
                    f"{name}: encrypted coating identity differs from the calibration."
                )

    def bind(self, name, substrate, wavelengths):
        name = name.upper().removesuffix(".ZEC")
        substrate = substrate.upper()
        key = (name, substrate, tuple(wavelengths))
        if key in self._bound:
            return self._bound[key]
        materials = [g for g in self.design["glasses"] if g["name"].upper() == substrate]
        if len(materials) != 1:
            raise ValueError(f"{name}/{substrate}: one imported material definition is required.")
        expected = [g for g in self.data["materials"] if g["name"].upper() == substrate]
        if len(expected) != 1 or response_material_definition(materials[0]) != expected[0]:
            raise ValueError(
                f"{name}/{substrate}: material definition differs from the calibration."
            )
        self.verify_identity(name)
        profiles = {}
        for wl in wavelengths:
            for reverse in [False, True]:
                matches = [
                    p
                    for k, p in self.profiles.items()
                    if k[:3] == (name, substrate, reverse) and abs(k[3] - wl) < 1e-13
                ]
                if len(matches) != 1:
                    raise ValueError(
                        f"{name}/{substrate}: no unique response at {wl:g} µm in both directions."
                    )
                profiles[reverse, wl] = ResponseProfile(matches[0])
        result = BoundResponse(self, name, substrate, profiles)
        self._bound[key] = result
        return result


class ResponseProfile:
    def __init__(self, data):
        self.data = data
        self.n1 = data["nIn"]
        self.n2 = data["nOut"]
        self.sections = []
        measured = response_rows(data["samples"])
        order = np.argsort(measured[:, 0])
        measured = measured[order]
        # Repeated acquisition nodes are retained as provenance, but must agree.
        keep = np.r_[True, np.diff(measured[:, 0]) > 2e-12]
        for i in np.flatnonzero(~keep):
            if (
                np.max(abs(measured[i, 1:5] - measured[i - 1, 1:5])) > 2e-9
                or np.max(
                    abs(response_cross(measured[i, 1:]) - response_cross(measured[i - 1, 1:]))
                )
                > 2e-9
            ):
                raise ValueError("Conflicting measured coating nodes.")
        self.samples = measured[keep]
        self.cosines = np.cos(np.deg2rad(self.samples[:, 0]))
        previous = -1.0
        self.max_power_error = 0.0
        self.max_coherency_error = 0.0
        self.check_count = 0
        for section in data["sections"]:
            rows = response_rows(section["rows"])
            angles = rows[:, 0]
            if len(rows) < 4 or np.any(np.diff(angles) <= 0) or angles[0] < previous - 2e-12:
                raise ValueError("Coating interpolation sections overlap or are not ordered.")
            previous = angles[-1]
            sin2 = (self.n1 / self.n2) ** 2 * np.sin(np.deg2rad(angles)) ** 2
            if np.any(sin2 < 1) and np.any(sin2 >= 1):
                raise ValueError("A coating interpolation section crosses the critical angle.")
            if np.all(sin2 >= 1) and np.any(rows[:, 3:5] > 2e-12):
                raise ValueError("TIR samples cannot carry transmitted power.")
            x = response_coordinate(angles, section["coordinate"], self.n1, self.n2)
            order = np.argsort(x)
            if np.any(np.diff(x[order]) <= 0):
                raise ValueError("Nonunique coating interpolation coordinate.")
            fit = CubicSpline(x[order], rows[order, 1:], axis=0, extrapolate=False)
            checks = response_rows(section["checks"])
            if (
                len(checks) < 1
                or np.any(checks[:, 0] <= angles[0])
                or np.any(checks[:, 0] >= angles[-1])
            ):
                raise ValueError("Independent checks must lie inside their interpolation section.")
            at = np.searchsorted(angles, checks[:, 0])
            left = np.clip(at - 1, 0, len(angles) - 1)
            right = np.clip(at, 0, len(angles) - 1)
            if np.any(
                np.minimum(abs(checks[:, 0] - angles[left]), abs(checks[:, 0] - angles[right]))
                < 2e-12
            ):
                raise ValueError("Coating validation samples must be withheld from fitting.")
            predicted = fit(
                response_coordinate(checks[:, 0], section["coordinate"], self.n1, self.n2)
            )
            power_error = float(np.max(abs(predicted[:, :4] - checks[:, 1:5])))
            coherency_error = float(
                np.max(abs(response_cross(predicted) - response_cross(checks[:, 1:])))
            )
            if max(power_error, coherency_error) > RESPONSE_LIMIT:
                raise ValueError(
                    "Sampled coating interpolation fails the 1e-6 validation threshold."
                )
            self.max_power_error = max(self.max_power_error, power_error)
            self.max_coherency_error = max(self.max_coherency_error, coherency_error)
            self.check_count += len(checks)
            self.sections.append((angles[0], angles[-1], section["coordinate"], fit))

    def evaluate(self, ci, mode):
        ci = np.asarray(ci, float)
        flat = ci.ravel()
        angle = np.rad2deg(np.arccos(flat))
        out = np.full((len(flat), 6), np.nan)
        # Only float64 roundoff is tolerated. Never round to the sample grid.
        pos = np.searchsorted(-self.cosines, -flat)
        lo = np.clip(pos - 1, 0, len(self.cosines) - 1)
        hi = np.clip(pos, 0, len(self.cosines) - 1)
        nearest = np.where(abs(self.cosines[lo] - flat) < abs(self.cosines[hi] - flat), lo, hi)
        exact = abs(self.cosines[nearest] - flat) <= 2e-14
        out[exact] = self.samples[nearest[exact], 1:]
        if mode == "interpolate":
            for a, b, kind, fit in self.sections:
                take = (~exact) & (angle >= a) & (angle <= b) & np.isnan(out[:, 0])
                if take.any():
                    out[take] = fit(response_coordinate(angle[take], kind, self.n1, self.n2))
        missing = np.isnan(out[:, 0])
        if missing.any():
            first = float(angle[np.flatnonzero(missing)[0]])
            raise ValueError(
                f"Coating response unavailable at {first:.10g}°: "
                + (
                    "stored samples only; choose interpolation in Coatings to use the validated ranges."
                    if mode == "samples"
                    else "outside a validated range or inside the unsampled critical-angle gap."
                )
            )
        return out.reshape(ci.shape + (6,))


class BoundResponse:
    is_response = True

    def __init__(self, catalog, name, substrate, profiles):
        self.catalog = catalog
        self.name = name
        self.substrate = substrate
        self.profiles = profiles

    def amplitudes(
        self, name, wavelength, cos_incidence, n_in, n_out, reflective=False, reverse=False
    ):
        if reflective:
            raise ValueError(
                "Measured dielectric coating data cannot be used as a reflective face override."
            )
        wl, ci, n1, n2, rev = np.broadcast_arrays(
            np.asarray(wavelength, float),
            np.asarray(cos_incidence, float),
            np.asarray(n_in, float),
            np.asarray(n_out, float),
            np.asarray(reverse, bool),
        )
        if np.any(~np.isfinite(wl + ci + n1 + n2)) or np.any(ci <= 0) or np.any(ci > 1):
            raise ValueError("Invalid coating ray inputs.")
        values = np.full(wl.shape + (6,), np.nan)
        for (direction, wave), profile in self.profiles.items():
            take = (rev == direction) & (abs(wl - wave) < 1e-13)
            if not take.any():
                continue
            if np.any(abs(n1[take] - profile.n1) > 2e-12) or np.any(
                abs(n2[take] - profile.n2) > 2e-12
            ):
                raise ValueError(
                    f"{self.name}/{self.substrate}: actual boundary indices do not match calibration."
                )
            values[take] = profile.evaluate(ci[take], self.catalog.mode)
        if np.any(~np.isfinite(values)):
            raise ValueError(f"{self.name}: wavelength or direction is not covered.")
        result = response_amplitudes(values)
        tir = (n1 / n2) ** 2 * (1 - ci * ci) >= 1
        if np.any(tir & ((result["Ts"] + result["Tp"]) > 2e-12)):
            raise ValueError("Coating interpolation would transmit under TIR.")
        return result
