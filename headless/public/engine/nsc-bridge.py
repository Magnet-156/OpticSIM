"""Browser NSC adapter. Imported physics is validated before any rays launch.
The sequential adapter is loaded first for strict material and AGF resolution.
"""

from optiland.coordinate_system import CoordinateSystem
from optiland.nonsequential import (
    NSQScene,
    Spectrum,
    CollimatedSource,
    NSQMaterial,
    VACUUM,
    LensConfig,
    SurfaceConfig,
    InteractionType,
    RefractiveComponent,
    ReflectiveComponent,
    AbsorbingComponent,
    FinitePlaneGeometry,
    SphereGeometry,
    CylindricalFrustumGeometry,
    IrradianceDetectorConfig,
)
from optiland.nonsequential.ray_bundle import NSQRayBundle
from optiland.nonsequential.rng import EventSlot
from optiland.nonsequential.ir.scene_ir import SamplingPolicy
from optiland.nonsequential.components.base import _get_transform
from optiland.nonsequential.components.geometry.base import AABB

"""NumPy compatibility for the pinned NSC bilinear detector.
Matches upstream a1d25d0 numpy_backend/indexing.py index_add behavior, with
explicit dimension validation. No Torch execution or in-place modification.
"""
import numpy as np
import optiland.backend as be


def numpy_index_add(target, dim, index, source):
    if be.get_backend() != "numpy" or dim != 0:
        raise ValueError("This index_add compatibility adapter supports NumPy dimension zero only.")
    result = np.asarray(target).copy()
    np.add.at(result, np.asarray(index), np.asarray(source))
    return result


if not hasattr(be, "index_add"):
    be.index_add = numpy_index_add

from optiland.nonsequential.path_recording import PathRecorder, resolve_path_sample_mask


def cached_path_sample_mask(self, rays):
    """Trace-local memoization of the unchanged display-only ray-ID hash.
    Transport roulette, sources, beam populations and detector sampling never
    use this cache. Unknown/split IDs retain the upstream calculation.
    """
    count = self._num_rays_total
    requested = self._record_paths
    ids = np.asarray(rays.ray_id)
    if (
        be.get_backend() != "numpy"
        or type(requested) is bool
        or not requested
        or count <= 0
        or count > 1_000_000
        or requested >= count
        or ids.dtype.kind not in "iu"
        or np.any(ids < 0)
        or np.any(ids >= count)
    ):
        return resolve_path_sample_mask(rays.ray_id, count, requested, self._seed)
    key = (count, requested, self._seed)
    cache = getattr(self, "_sample_cache", None)
    if cache is None or cache[0] != key:
        cache = (key, np.zeros(count, bool), np.zeros(count, bool))
        self._sample_cache = cache
    known, selected = cache[1:]
    missing = ids[~known[ids]]
    if len(missing):
        selected[missing] = resolve_path_sample_mask(missing, count, requested, self._seed)
        known[missing] = True
    return selected[ids]


PathRecorder._sample_mask = cached_path_sample_mask

NSC_TYPES = {
    "NSC_CYLENS",
    "NSC_NULL",
    "NSC_SLEN",
    "NSC_CBLK",
    "NSC_RBLK",
    "NSC_SPHE",
    "NSC_ELLI",
    "NSC_SR2A",
    "NSC_DETE",
    "NSC_EVAS",
    "NSC_POBJ",
    "NSC_GRIN9",
}


def nsc_records(o, key):
    return [
        line.strip().split()[1:]
        for line in o["raw"]
        if line.strip().split() and line.strip().split()[0].upper() == key
    ]


def nsc_record(o, key):
    rows = nsc_records(o, key)
    return rows[0] if rows else []


def nsc_number(x):
    v = float(str(x).replace("D", "E").replace("d", "e"))
    if not math.isfinite(v):
        raise ValueError("Object values must be finite.")
    return v


import re


# Loaded with the NSC adapter's existing numeric and rotation helpers.
def nsc_validate_placement_expressions(d):
    expressions = d.get("nscPlacementExpressions")
    if expressions is None:
        if "nscPlacementExpressions" in d:
            raise ValueError("Invalid preserved placement map.")
        return
    if not isinstance(expressions, dict) or d.get("mode") != "NSC":
        raise ValueError("Invalid preserved placement map.")
    ids = {o["index"] for o in d.get("objects", [])}
    count = 0

    def tokens(a, n):
        if (
            not isinstance(a, list)
            or len(a) != n
            or not all(
                isinstance(v, str)
                and len(v) <= 128
                and re.fullmatch(r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?", v, re.ASCII)
                for v in a
            )
        ):
            raise ValueError("Invalid preserved placement numeric tokens.")
        return [nsc_number(v) for v in a]

    for key, e in expressions.items():
        if (
            not isinstance(key, str)
            or not re.fullmatch("[1-9][0-9]*", key)
            or int(key) > 9007199254740991
            or int(key) not in ids
            or not isinstance(e, dict)
            or set(e) != {"units", "reference", "pose", "steps"}
            or e["units"] not in ("MM", "CM", "M", "IN", "INCH")
            or type(e["reference"]) is not int
            or e["reference"] != 0
        ):
            raise ValueError("Invalid preserved placement identity or units.")
        tokens(e["pose"], 6)
        if not isinstance(e["steps"], list) or not 1 <= len(e["steps"]) <= 4096:
            raise ValueError("Invalid preserved placement expression length.")
        for s in e["steps"]:
            count += 1
            if count > 65536 or not isinstance(s, dict):
                raise ValueError("Invalid preserved placement expression.")
            if s.get("kind") == "local" and set(s) == {"kind", "values"}:
                tokens(s["values"], 6)
            elif s.get("kind") == "translation" and set(s) == {"kind", "from", "to"}:
                tokens(s["from"], 3)
                tokens(s["to"], 3)
            elif s.get("kind") == "world-translation" and set(s) == {"kind", "offsetMm"}:
                tokens(s["offsetMm"], 3)
            else:
                raise ValueError("Unknown preserved placement operation.")


def nsc_active_placement_expression(d, raw):
    e = d.get("nscPlacementExpressions", {}).get(str(raw["index"]))
    if e is None:
        return None
    pos = nsc_record(raw, "NSOP")
    header = nsc_record(raw, "NSOH")
    same = lambda a, b: nsc_number(a) == nsc_number(b) and math.copysign(
        1, nsc_number(a)
    ) == math.copysign(1, nsc_number(b))
    return (
        e
        if d["units"].upper() == e["units"]
        and nsc_number(header[1]) == 0
        and all(same(a, b) for a, b in zip(pos[3:6], e["pose"][3:6]))
        else None
    )


def nsc_expression_translate(origin, old, new, scale):
    delta = (
        np.asarray([nsc_number(v) for v in new]) - np.asarray([nsc_number(v) for v in old])
    ) * scale
    return origin if np.all(delta == 0) else origin + delta


def nsc_expression_frame(expression, position, scale):
    origin = np.zeros(3)
    R = np.eye(3)
    for step in expression["steps"]:
        if step["kind"] == "world-translation":
            delta = np.asarray([nsc_number(v) for v in step["offsetMm"]])
            if np.any(delta != 0):
                origin = origin + delta
            continue
        if step["kind"] == "translation":
            origin = nsc_expression_translate(origin, step["from"], step["to"], scale)
            continue
        p = np.asarray([nsc_number(v) for v in step["values"]])
        rx = Rotation.from_rotvec([math.radians(p[3]), 0, 0]).as_matrix()
        ry = Rotation.from_rotvec([0, math.radians(p[4]), 0]).as_matrix()
        rz = Rotation.from_rotvec([0, 0, math.radians(p[5])]).as_matrix()
        origin = origin + R @ (p[:3] * scale)
        R = R @ rx @ ry @ rz
    origin = nsc_expression_translate(origin, expression["pose"][:3], position[:3], scale)
    if not np.isfinite(origin).all() or not np.isfinite(R).all():
        raise ValueError("Preserved placement produced a nonfinite frame.")
    return origin, R


def nsc_fiber_cores(d):
    result = {}

    def visit(parts):
        for part in parts:
            f = part.get("fiberBundle")
            if f:
                spec = f["spec"]
                cores = spec["cores"]
                mapping = f["coreObjects"]
                if (
                    spec.get("version") != 1
                    or not 1 <= len(cores) <= 4096
                    or spec.get("angular") not in ("uniform-radiance", "uniform-solid-angle")
                ):
                    raise ValueError("Invalid fiber bundle definition.")
                if set(mapping) != set(c["id"] for c in cores):
                    raise ValueError("Invalid fiber core map.")
                for c in cores:
                    oid = mapping[c["id"]]
                    clad = c["cladding"]
                    if (
                        c["naMode"] not in ("indices", "specified")
                        or c["naMode"] == "indices"
                        and not clad
                    ):
                        raise ValueError("Index-derived fiber NA requires a first cladding layer.")
                    na = (
                        math.sqrt(max(0, c["coreIndex"] ** 2 - clad[0]["index"] ** 2))
                        if c["naMode"] == "indices"
                        else c["na"]
                    )
                    if (
                        oid in result
                        or oid not in part["objects"]
                        or not all(math.isfinite(v) for v in [na, c["coreIndex"], c["diameterUm"]])
                        or not 0 <= na < c["coreIndex"]
                        or c["diameterUm"] <= 0
                    ):
                        raise ValueError("Invalid fiber optical definition.")
                    if c["naMode"] == "indices" and (
                        not clad or clad[0]["index"] >= c["coreIndex"]
                    ):
                        raise ValueError("Fiber core index must exceed first cladding index.")
                    outer = c["diameterUm"]
                    for layer in clad:
                        if (
                            not math.isfinite(layer["diameterUm"])
                            or not math.isfinite(layer["index"])
                            or layer["diameterUm"] <= outer
                            or layer["index"] <= 0
                        ):
                            raise ValueError("Invalid fiber cladding layer.")
                        outer = layer["diameterUm"]
                    result[oid] = {
                        "object": oid,
                        "na": na,
                        "coreIndex": c["coreIndex"],
                        "angular": spec["angular"],
                        "role": c["role"],
                        "radius": c["diameterUm"] / 2000,
                        "cladding": clad,
                        "bundle": part["id"],
                        "core": c["id"],
                    }
            visit(part.get("constituents", []))

    visit(d.get("nscComponents", []))
    return result


def nsc_objects(d):
    nsc_validate_placement_expressions(d)
    scale = SCALE.get(d["units"].upper())
    if not scale:
        raise ValueError("Unsupported lens units.")
    objects = []
    frames = {0: (np.zeros(3), np.eye(3))}
    fiber_cores = nsc_fiber_cores(d)
    for raw in d.get("objects", []):
        h = nsc_record(raw, "NSOH")
        pos = nsc_record(raw, "NSOP")
        index = raw["index"]
        if len(h) < 3 or len(pos) < 6:
            raise ValueError(f"Object {index}: incomplete placement records.")
        reference = int(h[1])
        reference = index + reference if reference < 0 else reference
        if reference not in frames or reference >= index:
            raise ValueError(f"Object {index}: reference must precede the object.")
        p = np.array([nsc_number(x) for x in pos[:6]])
        origin0, R0 = frames[reference]
        rx = Rotation.from_rotvec([math.radians(p[3]), 0, 0]).as_matrix()
        ry = Rotation.from_rotvec([0, math.radians(p[4]), 0]).as_matrix()
        rz = Rotation.from_rotvec([0, 0, math.radians(p[5])]).as_matrix()
        expression = nsc_active_placement_expression(d, raw)
        if expression is None:
            origin = origin0 + R0 @ (p[:3] * scale)
            R = R0 @ rx @ ry @ rz
        else:
            origin, R = nsc_expression_frame(expression, pos, scale)
        frames[index] = (origin, R)
        params = {int(p["index"]): nsc_number(p["value"]) for p in raw["parameters"]}
        o = {
            "index": index,
            "type": raw["type"],
            "comment": raw["comment"],
            "origin": origin,
            "R": R,
            "material": " ".join(pos[6:]).strip('"').upper(),
            "inside": int(h[2]),
            "params": params,
            "raw": raw,
            "scale": scale,
        }
        if index in fiber_cores:
            f = fiber_cores[index]
            expected = {"emitter": "NSC_SR2A", "collector": "NSC_DETE", "inactive": "NSC_NULL"}.get(
                f["role"]
            )
            if o["type"] != expected:
                raise ValueError(
                    "Fiber role/object mismatch. Edit this component in the bundle editor."
                )
            if f["role"] != "inactive":
                a, b = (6, 7) if f["role"] == "emitter" else (1, 2)
                if (
                    abs(params.get(a, 0) * scale - f["radius"]) > 1e-12
                    or abs(params.get(b, 0) * scale - f["radius"]) > 1e-12
                ):
                    raise ValueError(
                        "Fiber aperture changed outside the bundle editor. Reapply the bundle definition."
                    )
            if f["role"] == "collector" and o["material"] != "ABSORB":
                raise ValueError("Fiber collection currently uses a terminal absorbing receiver.")
            o["fiber"] = f
        if any(p.get("fiberBundle", {}).get("anchor") == index for p in d.get("nscComponents", [])):
            o["fiberAnchor"] = True
        objects.append(o)
    if set(fiber_cores) - set(o["index"] for o in objects):
        raise ValueError("Missing fiber core objects.")
    return objects


def nsc_cs(origin, R):
    angles = Rotation.from_matrix(R).as_euler("xyz")
    return CoordinateSystem(
        x=origin[0], y=origin[1], z=origin[2], rx=angles[0], ry=angles[1], rz=angles[2]
    )


def nsc_sag(r, radius, conic=0, coeff=()):
    q = np.asarray(r) ** 2
    c = 0 if radius == 0 else 1 / radius
    disc = 1 - (1 + conic) * c * c * q
    if np.any(disc < 0):
        raise ValueError("Aperture exceeds the real conic sag domain.")
    return c * q / (1 + np.sqrt(disc)) + sum(a * q ** (i + 1) for i, a in enumerate(coeff))


def nsc_wire(o, translated=True):
    if o.get("fiberAnchor"):
        return []
    if o.get("fiber"):
        f = o["fiber"]
        angles = np.linspace(0, 2 * np.pi, 49)
        lines = [
            np.stack([r * np.cos(angles), r * np.sin(angles), np.zeros(len(angles))], axis=1)
            for r in [f["radius"]] + [l["diameterUm"] / 2000 for l in f["cladding"]]
        ]
        return [(line @ o["R"].T + o["origin"] if translated else line).tolist() for line in lines]

    p = o["params"]
    s = o["scale"]
    kind = o["type"]
    lines = []
    theta = np.linspace(0, 2 * np.pi, 49)

    def circle(rx, ry, z):
        return np.array([rx * np.cos(theta), ry * np.sin(theta), np.full(len(theta), z)]).T

    if kind == "NSC_NULL":
        for axis in range(3):
            a = np.zeros((2, 3))
            a[:, axis] = [-0.6, 0.6]
            lines.append(a)
    elif kind in ("NSC_SR2A", "NSC_DETE", "NSC_ELLI"):
        rx = p.get(6, 0) * s if kind == "NSC_SR2A" else p[1] * s
        ry = p.get(7, 0) * s if kind == "NSC_SR2A" else p[2] * s
        if kind == "NSC_DETE" or kind == "NSC_SR2A" and p.get(10, 0) == 0:
            lines.append(
                np.array([[-rx, -ry, 0], [rx, -ry, 0], [rx, ry, 0], [-rx, ry, 0], [-rx, -ry, 0]])
            )
        else:
            lines.append(circle(rx, ry, 0))
    elif kind == "NSC_POBJ" and "pob" in o:
        polygon = o["pob"]
        lines = [
            np.array([polygon["vertices"][a], polygon["vertices"][b]])
            for a, b in polygon["edges"]
            if (a, b) not in polygon["hidden_edges"]
        ]
    elif kind == "NSC_SPHE":
        a = circle(p[1] * s, p[1] * s, 0)
        lines = [a, a[:, [0, 2, 1]], a[:, [2, 0, 1]]]
    elif kind == "NSC_GRIN9":
        a = circle(p[1] * s, p[1] * s, 0)
        a[:, 2] = p.get(4, 0) * a[:, 0] + p.get(5, 0) * a[:, 1]
        b = circle(p[1] * s, p[1] * s, p[2] * s)
        lines = [a, b] + [np.array([a[i], b[i]]) for i in range(0, 48, 6)]
    elif kind == "NSC_CBLK":
        a = circle(p[1] * s, p[1] * s, 0)
        b = circle(p[3] * s, p[3] * s, p[2] * s)
        lines = [a, b] + [np.array([a[i], b[i]]) for i in range(0, 48, 6)]
    elif kind == "NSC_RBLK":
        a = (
            np.array(
                [
                    [-p[1], -p[2], 0],
                    [p[1], -p[2], 0],
                    [p[1], p[2], 0],
                    [-p[1], p[2], 0],
                    [-p[1], -p[2], 0],
                ]
            )
            * s
        )
        b = (
            np.array(
                [
                    [-p[4], -p[5], p[3]],
                    [p[4], -p[5], p[3]],
                    [p[4], p[5], p[3]],
                    [-p[4], p[5], p[3]],
                    [-p[4], -p[5], p[3]],
                ]
            )
            * s
        )
        lines = [a, b] + [np.array([a[i], b[i]]) for i in range(4)]
    elif kind == "NSC_CYLENS":
        data = cylindrical_data(p, s)
        x, y, t = data["x"], data["y"], data["thickness"]
        ys = np.linspace(-y, y, 65)
        for shape, z in [(data["front"], 0.0), (data["back"], t)]:
            for xx in [-x, 0.0, x]:
                lines.append(np.stack([np.full(len(ys), xx), ys, z + shape.sag(ys)], axis=1))
            for yy in [-y, y]:
                lines.append(np.array([[-x, yy, z + shape.sag(yy)], [x, yy, z + shape.sag(yy)]]))
        for xx in [-x, x]:
            for yy in [-y, y]:
                lines.append(
                    np.array([[xx, yy, data["front"].sag(yy)], [xx, yy, t + data["back"].sag(yy)]])
                )
    elif kind in ("NSC_SLEN", "NSC_EVAS"):
        if kind == "NSC_SLEN":
            r1, k1, a1, t, r2, k2, a2 = p[1], p[2], p[3], p[5], p[6], p[7], p[8]
            c1 = []
            c2 = []
        else:
            r1, k1, a1, t, r2, k2, a2 = p[5], p[6], p[1], p[2], p[15], p[16], p.get(26, p[1])
            c1 = [p.get(i, 0) for i in range(7, 15)]
            c2 = [p.get(i, 0) for i in range(17, 25)]
        rims = []
        for radius, conic, ap, z, coeff in [(r1, k1, a1, 0, c1), (r2, k2, a2, t, c2)]:
            rim = circle(ap, ap, float(nsc_sag(ap, radius, conic, coeff)) + z) * s
            lines.append(rim)
            rims.append(rim)
            for phi in [0, np.pi / 2]:
                r = np.linspace(-ap, ap, 65)
                lines.append(
                    np.stack(
                        [r * np.cos(phi), r * np.sin(phi), nsc_sag(r, radius, conic, coeff) + z],
                        axis=1,
                    )
                    * s
                )
        lines.extend([np.array([rims[0][i], rims[1][i]]) for i in range(0, 48, 6)])
    # Translation caches retain the original rotated arrays, never rounded
    # world points with the old origin subtracted back out.
    if not translated:
        return [line @ o["R"].T for line in lines]
    return [safe(line @ o["R"].T + o["origin"]) for line in lines]


def nsc_view_references(o, offsets=False):
    # Read-only display landmarks in the engine's resolved global frame (mm).
    # Offsets mode uses None for the first landmark: translating it must use
    # origin directly, since adding a zero vector can erase signed zeros.
    kind = o["type"]
    p = o["params"]
    refs = [{"label": "Object origin", "point": None if offsets else safe(o["origin"])}]
    thickness = {
        "NSC_CYLENS": 3,
        "NSC_SLEN": 5,
        "NSC_EVAS": 2,
        "NSC_CBLK": 2,
        "NSC_RBLK": 3,
        "NSC_GRIN9": 2,
    }.get(kind)
    if thickness:
        refs[0]["label"] = (
            "Front vertex" if kind in ("NSC_SLEN", "NSC_EVAS", "NSC_CYLENS") else "Front centre"
        )
        refs.append(
            {
                "label": (
                    "Rear vertex"
                    if kind in ("NSC_SLEN", "NSC_EVAS", "NSC_CYLENS")
                    else "Rear centre"
                ),
                "point": (
                    o["R"] @ np.array([0, 0, p[thickness] * o["scale"]])
                    if offsets
                    else safe(o["origin"] + o["R"] @ np.array([0, 0, p[thickness] * o["scale"]]))
                ),
            }
        )
    if kind == "NSC_POBJ" and "pob" in o:
        faces = {}
        for triangle in o["pob"]["triangles"]:
            faces.setdefault(triangle["face"], []).append(triangle)
        for face, triangles in sorted(faces.items()):
            normal = triangles[0]["outward"]
            anchor = triangles[0]["points"][0]
            planar = all(np.max(np.abs((t["points"] - anchor) @ normal)) < 1e-9 for t in triangles)
            patches = [triangles] if planar else [[t] for t in triangles]
            for index, patch in enumerate(patches):
                weights = [
                    np.linalg.norm(
                        np.cross(t["points"][1] - t["points"][0], t["points"][2] - t["points"][0])
                    )
                    for t in patch
                ]
                center = np.average(
                    [np.mean(t["points"], axis=0) for t in patch], axis=0, weights=weights
                )
                label = f"Face {face} centre" if planar else f"Face {face}, facet {index+1} centre"
                refs.append(
                    {
                        "label": label,
                        "point": (
                            o["R"] @ center if offsets else safe(o["origin"] + o["R"] @ center)
                        ),
                    }
                )
    return refs


class NscRadiometricGlass(CatalogueGlass):
    def _calculate_k(self, wavelength, **kwargs):
        rows = self.data.get("transmission", [])
        if not rows:
            raise ValueError(
                f"{self.data['name']}: internal-transmission data is needed for radiometry."
            )
        rows = sorted(rows)
        wl = np.asarray(wavelength, dtype=float)
        if np.any(wl < rows[0][0]) or np.any(wl > rows[-1][0]):
            raise ValueError(f"{self.data['name']}: outside the internal-transmission range.")
        if any(t <= 0 for _, t, _ in rows):
            raise ValueError(
                "Zero internal transmission cannot be converted into a finite extinction coefficient."
            )
        alpha = np.array([-math.log(t) / thickness for _, t, thickness in rows])
        return np.interp(wl, [r[0] for r in rows], alpha) * wl / (4000 * np.pi)


def nsc_material(name, d):
    if any(
        o.get("type") == "NSC_GRIN9"
        and " ".join(nsc_record(o, "NSOP")[6:]).strip(chr(34)).upper() == name
        for o in d.get("objects", [])
    ):
        return grin_material(name, d)
    if name in ("", "AIR"):
        return VACUUM
    if name in ("MIRROR", "ABSORB"):
        return VACUUM
    custom = [g for g in d["glasses"] if g["name"].upper() == name]
    mat = NscRadiometricGlass(custom[0]) if len(custom) == 1 else resolve_material(name, d)
    for w in d["wavelengths"]:
        n = np.asarray(mat.n(w["value"]))
        k = np.asarray(mat.k(w["value"]))
        if np.any(~np.isfinite(n)) or np.any(n <= 0) or np.any(~np.isfinite(k)) or np.any(k < 0):
            raise ValueError(f"{name}: invalid optical constants.")
        if np.any(k / n > 1e-5):
            raise ValueError(
                f"{name}: strongly absorbing media need complex-index Fresnel interfaces; this engine currently supports weakly absorbing dielectrics."
            )
    return NSQMaterial(mat)


def nsc_coating_catalogues(d):
    primary = d["wavelengths"][d.get("primary", 0)]["value"]
    catalogues = [
        (dep["name"], CoatingCatalog(dep["text"], allow_known_swp_repair=True, primary_um=primary))
        for dep in d.get("dependencies", [])
        if dep["kind"] == "coatings"
    ]
    catalogues.extend(
        (dep["name"], CoatingResponses(json.loads(dep["text"]), d))
        for dep in d.get("dependencies", [])
        if dep["kind"] == "coating-response"
    )
    return catalogues


def nsc_active_wavelengths(d, objects):
    indices = set()
    for o in objects:
        p = o["params"]
        if o["type"] != "NSC_SR2A" or p.get(2, 0) <= 0 or p.get(3, 0) <= 0:
            continue
        wave = int(p.get(4, 0))
        if wave:
            indices.add(wave - 1)
        else:
            indices.update(i for i, w in enumerate(d["wavelengths"]) if w["weight"] > 0)
    return sorted({d["wavelengths"][i]["value"] for i in indices})


def nsc_coating(name, catalogues, substrate=None, wavelengths=()):
    normalized = name.upper().removesuffix(".ZEC")
    matches = [
        (file, cat)
        for file, cat in catalogues
        if normalized in cat.coatings or normalized + ".ZEC" in cat.coatings
    ]
    responses = [cat for _, cat in matches if getattr(cat, "is_response", False)]
    readable = [cat for _, cat in matches if not getattr(cat, "is_response", False)]
    if responses:
        if len(responses) != 1 or len(readable) > 1:
            raise ValueError(f"{name}: competing coating-response definitions.")
        if readable:
            definition = readable[0].coatings.get(normalized) or readable[0].coatings.get(
                normalized + ".ZEC"
            )
            if definition["kind"] != "ENCRYPTED":
                if (
                    definition["kind"] != "TABLE"
                    or responses[0].identity(normalized).get("kind") != "table-definition-v1"
                ):
                    raise ValueError(
                        f"{name}: both a readable coating and an unbound sampled response are assigned."
                    )
                readable[0].compile(normalized)  # Retain any documented repair in the audit.
        if not substrate:
            raise ValueError(f"{name}: a measured substrate is required.")
        return responses[0].bind(normalized, substrate, wavelengths)
    if len(matches) != 1:
        raise ValueError(f"Coating {name}: requires one readable definition; found {len(matches)}.")
    file, cat = matches[0]
    cat.compile(normalized)
    return cat


def nsc_source_seed_offsets(d):
    """Stable source RNG offsets. No source rays or propagated state are cached."""
    safe = 9007199254740991

    def integer(v):
        return (
            not isinstance(v, bool)
            and isinstance(v, (int, float))
            and 0 <= v <= safe
            and int(v) == v
        )

    ids = [o["index"] for o in d.get("objects", []) if o["type"] == "NSC_SR2A"]
    if any(not integer(i) or i < 1 for i in ids) or len(set(ids)) != len(ids):
        raise ValueError("Source objects require unique positive integer identities.")
    ids = [int(i) for i in ids]
    raw = d.get("nscSourceSeeds", {})
    if not isinstance(raw, dict):
        raise ValueError("Saved source sampling identities must be an object.")
    offsets, used = {}, set()
    for key, value in raw.items():
        if (
            not isinstance(key, str)
            or not key.isascii()
            or not key.isdigit()
            or key.startswith("0")
            or int(key) not in ids
        ):
            raise ValueError(
                "Saved source sampling identity does not belong to an existing source."
            )
        if not integer(value) or value in used:
            raise ValueError(
                "Saved source sampling offsets must be unique nonnegative safe integers."
            )
        offsets[int(key)] = int(value)
        used.add(int(value))
    next_id = max([0] + ids + list(used))
    for i in ids:
        if i in offsets:
            continue
        value = i
        if value in used:
            while True:
                next_id += 1
                if next_id > safe:
                    raise ValueError("No exact source sampling identity remains available.")
                if next_id not in used:
                    break
            value = next_id
        offsets[i] = value
        used.add(value)
    return offsets


def nsc_source_trace_seed(d, object_index, trace_seed):
    offsets = nsc_source_seed_offsets(d)
    if (
        isinstance(trace_seed, bool)
        or not isinstance(trace_seed, int)
        or not 0 <= trace_seed < 2**32
    ):
        raise ValueError("Invalid trace seed.")
    if object_index not in offsets:
        raise ValueError("Choose an existing source.")
    result = trace_seed + offsets[object_index]
    if result > 9007199254740991:
        raise ValueError("The source and trace seeds exceed exact integer transport.")
    return result


def nsc_audit(d, resolve=True):
    issues = []
    geometry = []
    materials = {}
    objects = []
    warnings_out = []
    coating_rows = {}
    catalogues = []
    system = {}
    active_wavelengths = []

    def issue(message, obj=None):
        row = {"message": message, "object": obj}
        if row not in issues:
            issues.append(row)

    if d.get("mode") != "NSC":
        issue(
            "Only pure non-sequential systems are traceable here; mixed-mode groups still require integration with the sequential engine."
        )
    try:
        objects = nsc_objects(d)
    except Exception as e:
        issue(str(e))
        return {"issues": issues, "geometry": [], "objects": []}, [], {}
    if (
        not d.get("wavelengths")
        or any(
            not math.isfinite(w["value"])
            or w["value"] <= 0
            or not math.isfinite(w["weight"])
            or w["weight"] < 0
            for w in d["wavelengths"]
        )
        or sum(w["weight"] for w in d["wavelengths"]) <= 0
    ):
        issue("Wavelengths must be positive with nonnegative weights and a positive total weight.")
    try:
        nsc_source_seed_offsets(d)
        system = nsc_system_profile(d)
        for message in system["errors"]:
            issue(message)
        warnings_out.extend(system["warnings"])
        catalogues = nsc_coating_catalogues(d)
        active_wavelengths = nsc_active_wavelengths(d, objects)
    except Exception as e:
        issue(str(e))
    for o in objects:
        i = o["index"]
        p = o["params"]
        kind = o["type"]
        raw = o["raw"]
        if kind == "NSC_POBJ":
            filename = o["comment"].replace("\\", "/").split("/")[-1].strip('"').lower()
            matches = [
                x
                for x in d.get("dependencies", [])
                if x["kind"] == "polygon" and x["name"].lower() == filename
            ]
            try:
                if len(matches) != 1:
                    raise ValueError(
                        f'Polygon {o["comment"]} requires exactly one matching POB file; found {len(matches)}.'
                    )
                if p.get(2, 0) != 1:
                    raise ValueError(
                        "Polygon tracing currently requires a closed solid volume; shell POB interactions are not implemented."
                    )
                o["pob"] = parse_pob(
                    matches[0]["text"], scale=p.get(1, 1) * o["scale"], is_volume=p.get(2, 0) != 0
                )
            except Exception as e:
                issue(str(e), i)
        try:
            geometry.append(
                {
                    "object": i,
                    "type": kind,
                    "comment": o["comment"],
                    "origin": safe(o["origin"]),
                    "rotation": safe(o["R"]),
                    "references": nsc_view_references(o),
                    "lines": nsc_wire(o),
                }
            )
        except Exception as e:
            issue(f"Invalid object geometry: {e}", i)
        if kind not in NSC_TYPES:
            issue(f"Object type {kind} is not implemented.", i)
        for line in raw["raw"]:
            key = line.strip().split()[0] if line.strip() else ""
            if key and key not in {
                "NSOH",
                "NSOP",
                "NSOV",
                "NSOW",
                "NSOS",
                "NSOO",
                "NSOD",
                "NSCS",
                "NSOQ",
                "NSOA",
                "NSOU",
                "NSOF",
            }:
                issue(f"Object record {key} requires verified mapping.", i)
        if nsc_record(raw, "NSOS") and any(nsc_number(x) != 1 for x in nsc_record(raw, "NSOS")):
            issue("Non-unit object scaling requires additional support.", i)
        if nsc_record(raw, "NSOO") and any(nsc_number(x) != 0 for x in nsc_record(raw, "NSOO")):
            issue("Nondefault object placement options require verified mapping.", i)
        if any(x not in ('""',) for x in nsc_record(raw, "NSOQ")):
            issue("Object position expressions require evaluation.", i)
        limits = {
            "NSC_CYLENS": 7,
            "NSC_NULL": 0,
            "NSC_SLEN": 9,
            "NSC_CBLK": 3,
            "NSC_RBLK": 9,
            "NSC_SPHE": 2,
            "NSC_ELLI": 2,
            "NSC_SR2A": 12,
            "NSC_DETE": 17,
            "NSC_EVAS": 27,
            "NSC_POBJ": 2,
            "NSC_GRIN9": 5,
        }
        if any(j < 1 or j > limits.get(kind, 0) for j in p):
            issue("An unrecognized object parameter requires verified mapping.", i)
        positive = {
            "NSC_CYLENS": (1, 2, 3),
            "NSC_CBLK": (1, 2, 3),
            "NSC_RBLK": (1, 2, 3, 4, 5),
            "NSC_ELLI": (1, 2),
            "NSC_SLEN": (3, 4, 5, 8, 9),
            "NSC_EVAS": (1, 2),
            "NSC_GRIN9": (1, 2, 3),
        }
        if any(p.get(j, 0) <= 0 for j in positive.get(kind, ())):
            issue("Optical dimensions and centre thickness must be positive.", i)
        if o["inside"] != 0:
            issue("Explicit containing-object media are not yet implemented.", i)
        if nsc_record(raw, "NSOW") and any(nsc_number(x) != 0 for x in nsc_record(raw, "NSOW")):
            issue("Position pickups require evaluation before tracing.", i)
        if len(p) != len(raw["parameters"]):
            issue("Duplicate object parameter indices cannot be interpreted safely.", i)
        for parameter in raw["parameters"]:
            tail = parameter.get("extra", [])
            if tail and not (
                len(tail) == 6
                and tail[-1] == '""'
                and [nsc_number(x) for x in tail[:5]] == [0, 0, 1, 0, 0]
            ):
                issue("An object parameter has a solve/pickup that is not yet evaluated.", i)
        props = nsc_properties(d, o)
        o["properties"] = props
        o["sampling"] = props["sampling"]
        for message in props["errors"]:
            issue(message, i)
        warnings_out.extend(props["warnings"])
        if props.get("object_is_detector") and kind != "NSC_DETE":
            issue("Recording a solid object as a detector is not implemented.", i)
        valid_faces = set(pob_groups(o["pob"])) if kind == "NSC_POBJ" and "pob" in o else None
        valid_faces = (
            {f for f, flag in valid_faces}
            if valid_faces is not None
            else (
                {0, 1, 2}
                if kind
                in ("NSC_CYLENS", "NSC_SLEN", "NSC_EVAS", "NSC_CBLK", "NSC_RBLK", "NSC_GRIN9")
                else {0} if kind in ("NSC_SPHE", "NSC_ELLI") else set()
            )
        )
        for face, settings in props["faces"].items():
            coat = settings.get("coating")
            if face not in valid_faces and (
                coat or settings.get("face_is", "object_default") != "object_default"
            ):
                issue(f"Active optical properties assigned to unsupported face {face}.", i)
            if coat:
                coating_key = (i, face, coat, o["material"])
                try:
                    cat = nsc_coating(coat, catalogues, o["material"], active_wavelengths)
                    row = {
                        "name": coat,
                        "object": i,
                        "face": face,
                        "substrate": o["material"],
                        "status": "ready",
                        "message": "Readable coating model is available.",
                    }
                    if getattr(cat, "is_response", False):
                        if settings.get("face_is", "object_default") != "object_default":
                            raise ValueError(
                                "Sampled dielectric coating responses require the original face interaction."
                            )
                        if not active_wavelengths:
                            raise ValueError(
                                "Enable a source to check sampled coating wavelength coverage."
                            )
                        row.update(
                            {
                                "mode": cat.catalog.mode,
                                "maxPowerError": max(
                                    p.max_power_error for p in cat.profiles.values()
                                ),
                                "maxCoherencyError": max(
                                    p.max_coherency_error for p in cat.profiles.values()
                                ),
                                "message": "Measured independent-ray responses; sampled interpolation has been checked against withheld angles. Range checks remain active for every ray.",
                            }
                        )
                        if cat.catalog.mode == "samples":
                            row["status"] = "samples"
                            row["message"] = (
                                "Exported coating samples loaded. Arbitrary-angle tracing requires choosing sampled interpolation in Coatings."
                            )
                            issue(
                                "Exported coating responses are in stored-samples-only mode. Choose sampled interpolation in Coatings to run continuous-angle rays."
                            )
                        else:
                            warnings_out.append(
                                "Coatings use sampled external responses with checked interpolation, not decrypted layers or an exact continuous prescription. Each profile is checked against withheld samples at a 1e-6 absolute power/cross-coherency threshold; this is an observed numerical test, not a rigorous bound at every unsampled angle. Critical gaps and out-of-range rays stop the calculation."
                            )
                    elif hasattr(cat, "compile") and cat.compile(coat)[0] == "TABLE":
                        # Headless, December 2026 bug hunt (divergence from v48):
                        # a TABLE no longer stops rays beyond the critical angle
                        # (coatings.py, eval). A coating written by value states
                        # its behaviour at every angle and carries no warning; a
                        # TABLE from a coating file says what is assumed there.
                        if cat.defined_by_value(coat):
                            row["message"] = (
                                "Coating defined by value: the same reflectance and transmittance at every angle and wavelength. Beyond the critical angle it transmits nothing and reflects what it does not absorb."
                            )
                        else:
                            row["message"] = (
                                "Readable TABLE data is used for propagating interfaces. Beyond the critical angle (total internal reflection) the table has no data: the coating is assumed to transmit nothing and to reflect the reflectance plus transmittance of its largest-angle row, with the phases of the uncoated interface. A matching verified response package in Coatings replaces this assumption."
                            )
                            warnings_out.append(
                                f"{coat}: TABLE data does not cover total internal reflection. Beyond the critical angle the coating is assumed to transmit nothing and to reflect the reflectance plus transmittance of its largest-angle row (what the table does not absorb), with the phases of the uncoated interface."
                            )
                    coating_rows[coating_key] = row
                except Exception as e:
                    coating_rows[coating_key] = {
                        "name": coat,
                        "object": i,
                        "face": face,
                        "substrate": o["material"],
                        "status": "blocked",
                        "message": str(e),
                    }
                    issue(str(e))
        # Headless 0.14.0: an uncoated MIRROR reflects as bulk aluminium (see nsc_scene); say so.
        if o["material"] == "MIRROR" and any(
            not props["faces"].get(f, {}).get("coating")
            and props["faces"].get(f, {}).get("face_is", "object_default") != "absorbing"
            for f in valid_faces
        ):
            warnings_out.append(
                f"Object {i}: MIRROR without a coating reflects as bulk aluminium (n = 0.7 + 7i: 94.6 % at normal incidence, the rest is absorbed), as an uncoated mirror does in a standard polarization ray trace. Assign a coating for another reflectance; a coating defined by value with reflectance 1 gives an ideal mirror."
            )
        if kind == "NSC_CYLENS":
            try:
                cylindrical_data(p, o["scale"])
            except Exception as e:
                issue(str(e), i)
        if kind == "NSC_EVAS":
            try:
                evas_geometries(p, o["scale"])
            except Exception as e:
                issue(str(e), i)
        if kind == "NSC_SLEN" and (
            p.get(3, 0) <= 0
            or p.get(8, 0) <= 0
            or p.get(3) != p.get(4)
            or p.get(8) != p.get(9)
            or p.get(3) != p.get(8)
        ):
            issue(
                "This lens needs separate clear/edge apertures or a hyperhemispheric branch, which are not yet implemented.",
                i,
            )
        if kind == "NSC_RBLK" and (
            any(p.get(j, 0) != 0 for j in range(6, 10))
            or p.get(1) != p.get(4)
            or p.get(2) != p.get(5)
        ):
            issue("Tapered or sloped rectangular-volume faces are not yet implemented.", i)
        if kind == "NSC_SPHE" and (p.get(1, 0) <= 0 or p.get(2, 0) == 0):
            issue("Sphere tracing requires a positive radius and a solid volume.", i)
        if kind == "NSC_SR2A":
            if p.get(2, 0) < 0 or p.get(2, 0) != int(p.get(2, 0)) or p.get(3, 0) < 0:
                issue("Source ray count and power must be nonnegative.", i)
            if any(p.get(j, 0) not in (0, 1) for j in (10, 11)):
                issue("Source spatial and angular shapes must be rectangle (0) or ellipse (1).", i)
            if p.get(12, 0) != 0:
                issue(
                    "Uniform-angle Source Two Angle sampling is not yet implemented; the saved setting has been retained.",
                    i,
                )
            if any(p.get(j, 0) < 0 or p.get(j, 0) >= 89 for j in (8, 9)) or any(
                p.get(j, 0) < 0 for j in (6, 7)
            ):
                issue("Invalid source size or angular width.", i)
            if p.get(4, 0) != int(p.get(4, 0)) or not 0 <= p.get(4, 0) <= len(d["wavelengths"]):
                issue("Source wavelength index does not exist.", i)
        if kind == "NSC_DETE":
            if (
                any(p.get(j, 0) <= 0 for j in (1, 2, 3, 4))
                or any(p.get(j, 0) != int(p.get(j, 0)) for j in (3, 4))
                or p.get(3, 0) * p.get(4, 0) > 4_000_000
            ):
                issue(
                    "Detector needs positive sizes and integer pixel counts, at most 4 million pixels.",
                    i,
                )
            if p.get(5, 0) != 0 or p.get(11, 0) != 0:
                issue(
                    "This analysis supports incoherent irradiance; the saved detector data or PSF mode requires a different calculation.",
                    i,
                )
            if p.get(10, 0) != 0 or p.get(16, 0) != 0 or p.get(17, 0) != 0:
                issue(
                    "One-sided, polarization-filtered or mirrored detector settings are not yet implemented.",
                    i,
                )
            if [p.get(j, v) for j, v in ((12, -90), (13, 90), (14, -90), (15, 90))] != [
                -90,
                90,
                -90,
                90,
            ]:
                issue("Detector angle filtering is not yet implemented.", i)
            if o["material"] not in ("", "AIR", "ABSORB"):
                issue("Detector material must be blank/AIR or ABSORB.", i)
        if (
            resolve
            and kind not in ("NSC_NULL", "NSC_SR2A", "NSC_DETE")
            and o["material"] not in materials
        ):
            try:
                materials[o["material"]] = nsc_material(o["material"], d)
            except Exception as e:
                issue(str(e), i)
    if not any(
        o["type"] == "NSC_SR2A" and o["params"].get(2, 0) > 0 and o["params"].get(3, 0) > 0
        for o in objects
    ):
        issue("Enable at least one source with analysis rays and positive power.")
    if not any(o["type"] == "NSC_DETE" for o in objects):
        issue("Add a detector to measure the ray trace.")
    repairs = [
        dict(
            r,
            file=file,
            message=f"{file}, line {r['line']}: SWP Rp is evaluated as 0 using the documented example correction; original text retained.",
            sourceUrl=r["source"],
        )
        for file, cat in catalogues
        for r in cat.repairs
    ]
    return (
        {
            "issues": issues,
            "geometry": geometry,
            "warnings": list(dict.fromkeys(warnings_out)),
            "coatings": list(coating_rows.values()),
            "repairs": repairs,
            "system": system,
            "materials": [
                {
                    "name": name,
                    "catalog": next(
                        (g["catalog"] for g in d["glasses"] if g["name"].upper() == name),
                        "built-in",
                    ),
                    "indices": [
                        {
                            "wavelength": w["value"],
                            "n": scalar(mat.n(w["value"])),
                            "k": scalar(mat.k(w["value"])),
                        }
                        for w in d["wavelengths"]
                    ],
                }
                for name, mat in materials.items()
                if name not in ("", "AIR", "MIRROR", "ABSORB")
            ],
            "sources": [
                {
                    "object": o["index"],
                    "rays": o["params"].get(2, 0),
                    "power": o["params"].get(3, 0),
                }
                for o in objects
                if o["type"] == "NSC_SR2A"
            ],
        },
        objects,
        materials,
    )


def source_sobol_draws(ray_id):
    # Independent Joe-Kuo Sobol sequence, not a claim of external ray-by-ray identity.
    from scipy.stats import qmc
    import warnings

    ids = np.asarray(ray_id, dtype=np.int64)
    if not len(ids) or ids[0] < 0 or not np.array_equal(ids, np.arange(ids[0], ids[0] + len(ids))):
        raise ValueError("Sobol source batches require contiguous nonnegative ray IDs.")
    sampler = qmc.Sobol(d=5, scramble=False, bits=30)
    if ids[0]:
        sampler.fast_forward(int(ids[0]))
    with warnings.catch_warnings():
        # Preserve the exact requested ray count; power-of-two counts have the
        # strongest Sobol balance, but arbitrary positive prefixes are valid.
        warnings.filterwarnings("ignore", message="The balance properties of Sobol")
        return sampler.random(len(ids))


class TwoAngleSource(CollimatedSource):
    def __init__(
        self,
        cs,
        spectrum,
        params,
        scale,
        ledger=None,
        sampling_mode="random",
        ownership=None,
        fiber=None,
    ):
        self.fiber = fiber
        super().__init__(
            cs,
            spectrum,
            total_flux=params[3],
            aperture_radius=max(params.get(6, 0), params.get(7, 0)) * scale,
        )
        self.params = params
        self.scale = scale
        self.ledger = ledger
        self.sampling_mode = sampling_mode
        self.ownership = ownership

    def generate(self, ray_id, rng):
        n = len(ray_id)
        p = self.params
        zero = np.zeros(n, dtype=np.int32)
        origin, R = _get_transform(self.cs)
        if self.sampling_mode not in ("random", "sobol"):
            raise ValueError("Unsupported source sampling mode.")
        draws = source_sobol_draws(ray_id) if self.sampling_mode == "sobol" else None

        def sample(ellipse, offset):
            u = (
                rng.uniform(ray_id, zero, EventSlot.SOURCE_U1, offset=offset)
                if draws is None
                else draws[:, offset * 2]
            )
            v = (
                rng.uniform(ray_id, zero, EventSlot.SOURCE_U2, offset=offset)
                if draws is None
                else draws[:, offset * 2 + 1]
            )
            return (
                (np.sqrt(u) * np.cos(2 * np.pi * v), np.sqrt(u) * np.sin(2 * np.pi * v))
                if ellipse
                else (2 * u - 1, 2 * v - 1)
            )

        x, y = sample(p.get(10, 0) == 1, 0)
        a, b = sample(p.get(11, 0) == 1, 1)
        points = (
            np.stack(
                [x * p.get(6, 0) * self.scale, y * p.get(7, 0) * self.scale, np.zeros(n)], axis=1
            )
            @ R.T
            + origin
        )
        directions = np.stack(
            [a * np.tan(np.deg2rad(p.get(8, 0))), b * np.tan(np.deg2rad(p.get(9, 0))), np.ones(n)],
            axis=1,
        )
        directions /= np.linalg.norm(directions, axis=1)[:, None]
        directions = directions @ R.T
        wavelength = (
            self.spectrum.sample(ray_id, zero, rng)
            if draws is None
            else self.spectrum.wavelengths[
                np.minimum(
                    np.searchsorted(self.spectrum._cdf, draws[:, 4], side="right"),
                    len(self.spectrum.wavelengths) - 1,
                )
            ]
        )
        bundle = NSQRayBundle(
            x=points[:, 0],
            y=points[:, 1],
            z=points[:, 2],
            L=directions[:, 0],
            M=directions[:, 1],
            N=directions[:, 2],
            flux=np.full(n, self.total_flux / n),
            wavelength=wavelength,
            n_current=np.ones(n),
            k_current=np.zeros(n),
            bounce=zero,
            alive=np.ones(n, dtype=bool),
            ray_id=ray_id,
        )
        if self.ownership is not None:
            self.ownership.seed(bundle)
        if self.fiber is not None:
            u = (
                rng.uniform(ray_id, zero, EventSlot.SOURCE_U1, offset=1)
                if draws is None
                else draws[:, 2]
            )
            v = (
                rng.uniform(ray_id, zero, EventSlot.SOURCE_U2, offset=1)
                if draws is None
                else draws[:, 3]
            )
            if np.any(bundle.k_current != 0):
                raise ValueError("Fiber emission requires a transparent ambient medium.")
            limit = np.minimum(1, self.fiber["na"] / bundle.n_current)
            delta = u * limit**2 / (1 + np.sqrt(np.maximum(0, 1 - limit**2)))
            sin2 = (
                u * limit**2 if self.fiber["angular"] == "uniform-radiance" else delta * (2 - delta)
            )
            cosine = (
                np.sqrt(np.maximum(0, 1 - sin2))
                if self.fiber["angular"] == "uniform-radiance"
                else 1 - delta
            )
            sine = np.sqrt(np.maximum(0, sin2))
            phi = 2 * np.pi * v
            directions = np.stack([sine * np.cos(phi), sine * np.sin(phi), cosine], axis=1) @ R.T
            bundle.L = directions[:, 0]
            bundle.M = directions[:, 1]
            bundle.N = directions[:, 2]
        if self.ledger is not None:
            self.ledger.begin(bundle)
        return bundle


from optiland.nonsequential.detectors.irradiance import IrradianceDetector


class FiberEntranceDetector(IrradianceDetector):
    def reset(self):
        super().reset()
        self.fiber_stats = {"acceptedPower": 0.0, "frontPower": 0.0, "eligibleHits": 0}

    def record(self, rays, t, hit_mask):
        idx = np.flatnonzero(hit_mask)
        if len(idx):
            d = np.asarray(rays.directions)[idx]
            outward = _get_transform(self.cs)[1][:, 2]
            dot = d @ outward
            front = dot < 0
            n1 = np.asarray(rays.n_current)[idx]
            flux = np.asarray(rays.flux)[idx]
            if np.any(np.asarray(rays.k_current)[idx] != 0):
                raise ValueError("Fiber entrance requires a transparent ambient medium.")
            eligible = front & (
                n1 * n1 * np.sum(np.cross(d, outward) ** 2, axis=1) <= self.fiber["na"] ** 2
            )
            transmitted = np.zeros(len(idx))
            if front.any():
                C = self.ledger.C[self.ledger.rows(np.asarray(rays.ray_id)[idx][front])]
                _, T, _ = dielectric_branches(
                    d[front],
                    np.broadcast_to(outward, (int(front.sum()), 3)),
                    n1[front],
                    np.full(int(front.sum()), self.fiber["coreIndex"]),
                    C,
                )
                transmitted[front] = T[2]
            self.fiber_stats["acceptedPower"] += float(np.sum(flux * transmitted * eligible))
            self.fiber_stats["frontPower"] += float(np.sum(flux * front))
            self.fiber_stats["eligibleHits"] += int(eligible.sum())
        super().record(rays, t, hit_mask)


class EllipseGeometry(FinitePlaneGeometry):
    def ray_intersect(self, origins, directions):
        t, n, hit, g = super().ray_intersect(origins, directions)
        safe_t = np.where(hit, t, 0)
        point = origins + safe_t[:, None] * directions
        hit = hit & (
            (point[:, 0] / (self.width / 2)) ** 2 + (point[:, 1] / (self.height / 2)) ** 2 <= 1
        )
        return np.where(hit, t, np.inf), n, hit, g


class UnitNormalSphereGeometry(SphereGeometry):
    """Sphere whose normal is the unit vector through the hit point.

    Headless, December 2026 bug hunt (divergence from v48): the pinned sphere
    returns hit point / radius, which is not a unit vector once the hit point
    is off the surface by rounding. A reflection then changes the length of the
    ray direction, the sphere quadratic (which takes a unit direction) puts the
    next hit further off, and the error grows by 1 + 16 cos^4(incidence) per
    internal reflection: about 1e-8 mm after ten bounces in a ball lens, where
    the two tracers then took different paths or stopped the ray. The compiled
    tracer makes the same change (engine/native/geometry.cpp, sphere_hit).
    """

    def ray_intersect(self, origins, directions):
        t, _, hit, _ = super().ray_intersect(origins, directions)
        t = np.asarray(t, float)
        hit = np.asarray(hit, bool)
        O = np.asarray(origins, float)
        D = np.asarray(directions, float)
        P = O + np.where(hit, t, 0.0)[:, None] * D
        x, y, z = P.T
        length = np.sqrt((x * x + y * y) + z * z)
        outward = np.zeros_like(P)
        np.divide(P, length[:, None], out=outward, where=(hit & (length > 0))[:, None])
        along = (D[:, 0] * outward[:, 0] + D[:, 1] * outward[:, 1]) + D[:, 2] * outward[:, 2]
        normals = np.where((along > 0)[:, None], -outward, outward)
        return t, normals, hit, -outward


def nsc_coating_evaluator(catalog, coating, reflective, object_name, face):
    def evaluate(wl, ci, n1, n2, reverse):
        try:
            return catalog.amplitudes(
                coating, wl, ci, n1, n2, reflective=reflective, reverse=reverse
            )
        except ValueError as e:
            raise ValueError(f"Object {object_name}, face {face}: {e}") from e

    return evaluate


# Headless 0.14.0 (divergence from v48): a detector that lies in the plane of a
# traced surface records nothing. Both are met at the same distance, the
# surface interaction is taken first, and the detector is then behind the
# ray's new start; the compiled and the reference tracer agree on this for
# offsets below about 1e-9 mm. Such a layout is rejected with the parts named.
#
# Headless, December 2026 bug hunt (divergence from v48): two more layouts gave
# a silent zero reading and are rejected by the same check. Of two overlapping
# detectors in one plane only the first-listed records a ray (both are met at
# the same distance, and the tracer takes one detector per step). A detector
# in the emitting plane of a source records nothing: the rays start at distance
# zero from it, below the tracer's minimum hit distance of 1e-9 mm.
NSC_DETECTOR_CLEARANCE = 1e-7


def nsc_conflict_detectors(objects):
    """(object, origin, R, half width, half height, round) per detector; a fibre core is round."""
    rows = []
    for o in objects:
        if o["type"] != "NSC_DETE":
            continue
        fiber = o.get("fiber")
        half = (
            (fiber["radius"], fiber["radius"])
            if fiber
            else (o["params"][1] * o["scale"], o["params"][2] * o["scale"])
        )
        rows.append(
            (
                o["index"],
                np.asarray(o["origin"], float),
                np.asarray(o["R"], float),
                float(half[0]),
                float(half[1]),
                bool(fiber),
            )
        )
    return rows


def nsc_conflict_sources(objects):
    """The emitting area of every traced source, in the layout of nsc_conflict_detectors.

    A source without rays or power is not traced. Switching one on through the
    run options changes the set of active sources, which prepares the scene
    (and runs this check) again.
    """
    rows = []
    for o in objects:
        p = o["params"]
        if o["type"] != "NSC_SR2A" or p.get(2, 0) <= 0 or p.get(3, 0) <= 0:
            continue
        rows.append(
            (
                o["index"],
                np.asarray(o["origin"], float),
                np.asarray(o["R"], float),
                abs(float(p.get(6, 0) * o["scale"])),
                abs(float(p.get(7, 0) * o["scale"])),
                p.get(10, 0) == 1,
            )
        )
    return rows


def nsc_area_outline(area, sides=96):
    """World points on the outline of a flat area: four corners, or a polygon inside an ellipse."""
    _, origin, R, hx, hy, is_round = area
    if is_round:
        angle = 2 * np.pi * np.arange(sides) / sides
        local = np.column_stack([hx * np.cos(angle), hy * np.sin(angle)])
    else:
        local = np.array([[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]], float)
    return origin + local[:, :1] * R[:, 0] + local[:, 1:] * R[:, 1]


def nsc_areas_coincide(first, second, clearance=NSC_DETECTOR_CLEARANCE):
    """Does the flat area `first` lie in the plane of `second` and share area with it?

    `first` lies in the plane when its whole outline is within the clearance of
    it: an area that only crosses the plane along a line does not count, a point
    or line source inside the plane does. Shared area is decided exactly for the
    two convex outlines (separating axes); outlines that only touch share none.
    """
    _, origin, R, hx, hy, _ = second
    reach = sum(max(a[3], a[4]) if a[5] else np.hypot(a[3], a[4]) for a in (first, second))
    if np.linalg.norm(first[1] - origin) >= reach:
        return False
    a = (nsc_area_outline(first) - origin) @ R
    if np.any(np.abs(a[:, 2]) > clearance):
        return False
    a = a[:, :2]
    b = ((nsc_area_outline(second) - origin) @ R)[:, :2]
    for outline in (a, b):
        edges = np.roll(outline, -1, axis=0) - outline
        length = np.hypot(edges[:, 0], edges[:, 1])
        if not np.any(length > 0):
            continue
        normals = (
            np.column_stack([-edges[:, 1], edges[:, 0]])[length > 0] / length[length > 0, None]
        )
        pa = a @ normals.T
        pb = b @ normals.T
        if np.any(
            (pa.max(axis=0) - pb.min(axis=0) <= 1e-9) | (pb.max(axis=0) - pa.min(axis=0) <= 1e-9)
        ):
            return False
    return True


def nsc_conflict_surfaces(scene, objects):
    by_id = {o["index"]: o for o in objects}
    rows = []
    for c in scene.surfaces:
        o = by_id[int(c.live_object_id)]
        R = np.asarray(o["R"], float)
        rows.append(
            (
                int(c.live_object_id),
                str(c.name),
                np.asarray(o["origin"], float) + R @ np.asarray(c.live_offset, float),
                R if c.live_rotation is None else R @ np.asarray(c.live_rotation, float),
                c.geometry,
            )
        )
    return rows


def nsc_detector_conflicts(
    surfaces, detectors, clearance=NSC_DETECTOR_CLEARANCE, samples=25, sources=()
):
    """Detectors that would silently record nothing, as tagged rows:
    ("surface", detector, object, surface name): the detector lies on a traced surface;
    ("detector", first-listed detector, detector): two overlapping detectors in one plane;
    ("source", detector, source): the detector lies in the source's emitting plane.

    surfaces: (object, name, origin, R, geometry) in world coordinates;
    detectors and sources: the rows of nsc_conflict_detectors and nsc_conflict_sources.
    """
    found = nsc_detector_surface_conflicts(surfaces, detectors, clearance, samples)
    for k, second in enumerate(detectors):
        for first in detectors[:k]:
            if nsc_areas_coincide(second, first, clearance) or nsc_areas_coincide(
                first, second, clearance
            ):
                found.append(("detector", first[0], second[0]))
    for detector in detectors:
        for source in sources:
            if nsc_areas_coincide(source, detector, clearance):
                found.append(("source", detector[0], source[0]))
    return found


def nsc_detector_surface_conflicts(surfaces, detectors, clearance, samples):
    """("surface", detector, object, surface name) for detectors lying on a traced surface.

    Probe rays along each detector's normal, from a grid of points just before
    and just behind its plane, are intersected with every surface (the tracer's
    own geometry code). A surface conflicts when it is met within the clearance
    of the plane, with its normal along the detector's, at two or more grid
    points: a curved face that only touches the plane at one point is not a
    conflict. Flat faces smaller than the grid pitch are caught through their
    own centre.
    """
    if not surfaces or not detectors:
        return []
    step = 1e-3
    u = (np.arange(samples) + 0.5) / samples * 2 - 1
    gx, gy = np.meshgrid(u, u)
    count = gx.size
    points = np.concatenate(
        [
            origin + np.outer(gx.ravel() * hw, R[:, 0]) + np.outer(gy.ravel() * hh, R[:, 1])
            for _, origin, R, hw, hh, _ in detectors
        ]
    )
    normals = np.concatenate([np.tile(R[:, 2], (count, 1)) for _, _, R, _, _, _ in detectors])
    found = []
    for owner, name, origin, R, geometry in surfaces:
        on = np.zeros(len(points), bool)
        for sign in (1.0, -1.0):
            direction = sign * normals
            local = direction @ R
            try:
                with np.errstate(all="ignore"):
                    t, n, hit, _ = geometry.ray_intersect(
                        (points - step * direction - origin) @ R, local
                    )
            except Exception:
                continue
            t = np.asarray(t, float)
            hit = np.asarray(hit, bool)
            n = np.broadcast_to(np.asarray(n, float), local.shape)
            with np.errstate(all="ignore"):
                on |= (
                    hit
                    & np.isfinite(t)
                    & (np.abs(t - step) <= clearance)
                    & (np.abs(np.sum(n * local, axis=1)) >= 1 - 1e-12)
                )
        hits = on.reshape(len(detectors), count).sum(axis=1)
        flat = None
        if isinstance(geometry, FinitePlaneGeometry):
            radius = getattr(geometry, "aperture_radius", None)
            hx, hy = (
                (float(radius), float(radius))
                if radius is not None
                else (float(geometry.width) / 2, float(geometry.height) / 2)
            )
            flat = (
                origin
                + np.array(
                    [
                        [0, 0, 0],
                        [0.5 * hx, 0, 0],
                        [-0.5 * hx, 0, 0],
                        [0, 0.5 * hy, 0],
                        [0, -0.5 * hy, 0],
                    ]
                )
                @ R.T
            )
        for k, (detector, d_origin, d_R, hw, hh, _) in enumerate(detectors):
            conflict = hits[k] >= 2
            if (
                not conflict
                and flat is not None
                and abs(abs(float(R[:, 2] @ d_R[:, 2])) - 1) <= 1e-12
            ):
                probe = (flat - d_origin) @ d_R
                conflict = bool(
                    np.any(
                        (np.abs(probe[:, 2]) <= clearance)
                        & (np.abs(probe[:, 0]) <= hw)
                        & (np.abs(probe[:, 1]) <= hh)
                    )
                )
            if conflict:
                found.append(("surface", detector, owner, name))
    return found


def nsc_detector_conflict_message(conflicts):
    kinds = {
        "surface": (
            lambda d, o, name: f"detector {d} lies on a surface of object {o} ({name})",
            "A detector in the plane of a traced surface records nothing: the surface is met first at the same distance. Move the detector at least 1e-3 mm off the surface, in front of it to measure the light arriving or behind it to measure the light leaving.",
        ),
        "detector": (
            lambda first, d: f"detector {d} lies in the same plane as detector {first} and overlaps it",
            "Of two overlapping detectors in one plane only the first-listed records a ray: both are met at the same distance. Move one of them at least 1e-3 mm along its normal, or sideways until they no longer overlap.",
        ),
        "source": (
            lambda d, source: f"detector {d} lies in the emitting plane of source {source}",
            "A detector in the plane where the rays start records nothing: the rays begin at distance zero from it. Move the detector at least 1e-3 mm in front of the source to measure the launched light.",
        ),
    }
    parts = []
    for kind, (describe, advice) in kinds.items():
        rows = [row[1:] for row in conflicts if row[0] == kind]
        if not rows:
            continue
        listed = "; ".join(describe(*row) for row in rows[:4])
        parts.append(
            listed[0].upper() + listed[1:] + ("; ..." if len(rows) > 4 else "") + ". " + advice
        )
    return " ".join(parts)


def nsc_scene(d, objects, materials):
    scene = NSQScene()
    scene.sampling_policy = SamplingPolicy(rr_start_flux=0)
    catalogues = nsc_coating_catalogues(d)
    default_coat = CoatingCatalog("", primary_um=d["wavelengths"][d.get("primary", 0)]["value"])
    active_wavelengths = nsc_active_wavelengths(d, objects)
    response_exteriors = {0} | {o["index"] for o in objects if o["material"] in ("", "AIR")}
    for o in objects:
        p = o["params"]
        s = o["scale"]
        kind = o["type"]
        i = o["index"]
        origin = o["origin"]
        R = o["R"]
        name = str(i)
        material = materials.get(o["material"], VACUUM)
        props = o.get("properties", nsc_properties(d, o))
        faces = props["faces"]

        def cs(offset=(0, 0, 0), rotation=None):
            return nsc_cs(origin + R @ np.asarray(offset), R if rotation is None else R @ rotation)

        def surface(
            geom, offset=(0, 0, 0), rotation=None, back=False, label="", optical_flag=0, face=0
        ):
            coords = cs(offset, rotation)
            front, inside = (material, VACUUM) if back else (VACUUM, material)
            settings = faces.get(face, {})
            override = settings.get("face_is", "object_default")
            coat = settings.get("coating")
            # Headless 0.14.0 (divergence from v48): a MIRROR is reflective with or
            # without a coating. Without one it takes the blank reflective default
            # below, bulk aluminium (0.7+7i), as a face set to reflective does and
            # as an uncoated mirror does in a standard polarization ray trace. v48
            # made it an ideal mirror (reflectance 1); a coating defined by value
            # with reflectance 1 still gives that.
            reflective = override == "reflective" or optical_flag == 1 or o["material"] == "MIRROR"
            absorbing = override == "absorbing" or optical_flag == -1 or o["material"] == "ABSORB"
            if absorbing:
                component = AbsorbingComponent(coords, geom, name=name + label)
            else:
                component = RefractiveComponent(coords, geom, front, inside, name=name + label)
                if coat or reflective:
                    cat = (
                        nsc_coating(coat, catalogues, o["material"], active_wavelengths)
                        if coat
                        else default_coat
                    )
                    if getattr(cat, "is_response", False):
                        component.response_exterior_ids = response_exteriors
                    component.coat_evaluator = nsc_coating_evaluator(
                        cat, coat, reflective, name + label, face
                    )
            component.live_object_id = i
            component.live_offset = np.asarray(offset).copy()
            component.live_rotation = None if rotation is None else np.asarray(rotation).copy()
            component.beam_planar = (
                isinstance(geom, FinitePlaneGeometry)
                or isinstance(geom, PobFaceGeometry)
                and np.allclose(geom.outward, geom.outward[0], rtol=0, atol=1e-10)
                and np.ptp(geom.triangles[:, 0] @ geom.outward[0]) < 1e-9
            )
            component.beam_guiding = kind == "NSC_CBLK" and label == ":side"
            component.surface_face = face
            component.geometry_inward_sign = -1 if back else 1
            scene.add_component(name + label, component)

        if kind in ("NSC_NULL", "NSC_SR2A"):
            continue
        if kind == "NSC_DETE":
            scene.add_detector(
                name,
                cs(),
                IrradianceDetectorConfig(
                    width=2 * p[1] * s,
                    height=2 * p[2] * s,
                    num_pixels_x=int(p[3]),
                    num_pixels_y=int(p[4]),
                    splat="bilinear" if props.get("pixel_interpolation") else "hard",
                    absorb=o["material"] == "ABSORB",
                ),
            )
            if o.get("fiber"):
                det = scene.detectors[-1]
                det.__class__ = FiberEntranceDetector
                det.fiber = o["fiber"]
                det.geometry = FinitePlaneGeometry(aperture_radius=o["fiber"]["radius"])
                det.reset()
            continue
        if kind in ("NSC_SLEN", "NSC_EVAS"):
            if o["material"] in ("MIRROR", "ABSORB"):
                raise ValueError(
                    "Compound lenses require a dielectric material; set individual face interactions instead."
                )
            if kind == "NSC_SLEN":
                ep = {1: p[3], 2: p[5], 5: p[1], 6: p[2], 15: p[6], 16: p[7]}
            else:
                ep = p
            front, back = evas_geometries(ep, s)
            a = ep[1] * s
            t = ep[2] * s
            za = float(front.sag_q(a * a))
            zb = t + float(back.sag_q(a * a))
            if any(ep.get(j, ep[1]) != ep[1] for j in (25, 26, 27)) or zb <= za:
                raise ValueError(
                    "Lens requires valid equal clear and edge apertures and noncrossing surfaces."
                )
            surface(front, label=".front", face=1)
            surface(back, offset=(0, 0, t), back=True, label=".back", face=2)
            surface(CylindricalFrustumGeometry(a, a, za, zb), back=True, label=".edge", face=0)
        elif kind == "NSC_CYLENS":
            if o["material"] in ("MIRROR", "ABSORB"):
                raise ValueError(
                    "Cylindrical lenses require a dielectric material; set individual face interactions instead."
                )
            for j, geom in enumerate(cylindrical_geometries(cylindrical_data(p, s))):
                surface(geom, label=f":cylinder{j}", face=geom.face)
                scene.surfaces[-1].beam_planar = geom.face == 0 or geom.radius == 0
        elif kind == "NSC_GRIN9":
            rod = grin_solid(o, material)
            for face, label in [(1, ":front"), (2, ":back"), (0, ":side")]:
                surface(
                    GrinFaceGeometry(rod.radius, rod.length, rod.tx, rod.ty, face),
                    label=label,
                    face=face,
                )
                component = scene.surfaces[-1]
                component.beam_planar = face in (1, 2)
                component.beam_guiding = face == 0
        elif kind == "NSC_POBJ":
            for (face, flag), geom in pob_groups(o["pob"]).items():
                surface(geom, label=f":face{face}:flag{flag}", optical_flag=flag, face=face)
        elif kind == "NSC_SPHE":
            surface(UnitNormalSphereGeometry(p[1] * s))
        elif kind == "NSC_ELLI":
            if o["material"] not in ("MIRROR", "ABSORB", "AIR", ""):
                raise ValueError(
                    f"Object {i}: a zero-thickness refractive ellipse does not define a volume."
                )
            surface(EllipseGeometry(width=2 * p[1] * s, height=2 * p[2] * s))
        elif kind == "NSC_CBLK":
            surface(FinitePlaneGeometry(aperture_radius=p[1] * s), label=":front", face=1)
            surface(
                FinitePlaneGeometry(aperture_radius=p[3] * s),
                offset=(0, 0, p[2] * s),
                back=True,
                label=":back",
                face=2,
            )
            surface(
                CylindricalFrustumGeometry(p[1] * s, p[3] * s, 0, p[2] * s),
                back=True,
                label=":side",
                face=0,
            )
        elif kind == "NSC_RBLK":
            x, y, z = p[1] * s, p[2] * s, p[3] * s
            surface(FinitePlaneGeometry(width=2 * x, height=2 * y), label=":front", face=1)
            surface(
                FinitePlaneGeometry(width=2 * x, height=2 * y),
                offset=(0, 0, z),
                back=True,
                label=":back",
                face=2,
            )
            for sign in (-1, 1):
                surface(
                    FinitePlaneGeometry(width=z, height=2 * y),
                    offset=(sign * x, 0, z / 2),
                    rotation=Rotation.from_rotvec([0, sign * np.pi / 2, 0]).as_matrix(),
                    back=True,
                    label=f":x{sign}",
                    face=0,
                )
                surface(
                    FinitePlaneGeometry(width=2 * x, height=z),
                    offset=(0, sign * y, z / 2),
                    rotation=Rotation.from_rotvec([-sign * np.pi / 2, 0, 0]).as_matrix(),
                    back=True,
                    label=f":y{sign}",
                    face=0,
                )
        else:
            raise ValueError(f"Object {i}: unsupported physical geometry {kind}.")
    scene.polarization_ledger = PolarizationLedger()
    install_coherency(scene, scene.polarization_ledger)
    scene.ownership = VolumeOwnership(exact_solids(objects, materials))
    scene.volume_backend = install_volume_interactions(scene, scene.ownership)
    if any(o["type"] == "NSC_GRIN9" for o in objects):
        scene.volume_backend = make_grin_backend(scene, objects)
    conflicts = nsc_detector_conflicts(
        nsc_conflict_surfaces(scene, objects),
        nsc_conflict_detectors(objects),
        sources=nsc_conflict_sources(objects),
    )
    if conflicts:
        raise ValueError(nsc_detector_conflict_message(conflicts))
    return scene


def nsc_report_trace_progress(phase, completed, total):
    """Best-effort reporting only; never turn partial physics into a result."""
    callback = globals().get("__trace_progress")
    if callable(callback):
        try:
            callback(phase, int(completed), int(total))
        except Exception:
            # A detached UI/progress sink cannot alter optical calculations.
            pass


def nsc_progress_source(source, completed_before_source, total):
    """The next generation starts only after the prior batch has propagated.

    The pinned ArrayTraceBackend is sequential inside one source. This wrapper
    preserves original IDs, RNG and flux, and never credits a newly born batch.
    The caller reports the final batch only after source conservation passes.
    """
    if not callable(globals().get("__trace_progress")):
        return source
    original_generate = source.generate
    generated = 0

    def generate(ray_id, rng):
        nonlocal generated
        nsc_report_trace_progress("tracing", completed_before_source + generated, total)
        rays = original_generate(ray_id, rng)
        generated += len(ray_id)
        return rays

    source.generate = generate
    return source


def nsc_trace(d, options):
    start = time.perf_counter()
    d = nsc_source_design(d, options)
    audit, objects, materials = nsc_audit(d)
    if audit["issues"]:
        raise ValueError(
            "\n".join(
                (f"Object {x['object']}: " if x["object"] else "") + x["message"]
                for x in audit["issues"]
            )
        )
    multiplier = int(options.get("multiplier", 1))
    max_depth = int(options.get("maxDepth", 160))
    seed = int(options.get("seed", 42))
    if multiplier not in (1, 4, 16) or not 1 <= max_depth <= 1000 or not 0 <= seed < 2**32:
        raise ValueError("Invalid trace settings.")
    active = [
        o
        for o in objects
        if o["type"] == "NSC_SR2A" and o["params"].get(2, 0) > 0 and o["params"].get(3, 0) > 0
    ]
    if sum(o["params"][2] * multiplier for o in active) > 2**30:
        raise ValueError(
            "This run exceeds 1,073,741,824 rays across all sources and the multiplier."
        )
    scene = nsc_scene(d, objects, materials)
    for det in scene.detectors:
        if isinstance(det, FiberEntranceDetector):
            det.ledger = scene.polarization_ledger
    beam = nsc_beam_collector(audit, options)
    detectors = {}
    paths = []
    source_results = []
    warnings_out = list(audit.get("warnings", []))
    total = {
        k: 0.0
        for k in (
            "launched",
            "inputPower",
            "recordedPower",
            "absorbedPower",
            "escapedPower",
            "truncatedPower",
        )
    }
    if any(o["type"] == "NSC_GRIN9" for o in objects):
        warnings_out.append(
            "Gradient 9 uses adaptive numerical curved-ray integration with local refractive index and polarization transport, relative tolerance 2e-11 and absolute tolerance 2e-12. This reference path has not been validated for the 25 calculations/s target. Its vendor prescription has no bulk-loss data and is modeled as real-index lossless glass; Fresnel losses remain active. Catalog indices below are axial values. Only isolated MM gradient rods are supported."
        )
    requested_rays = sum(int(o["params"][2]) * multiplier for o in active)
    nsc_report_trace_progress("tracing", 0, requested_rays)
    for o in active:
        p = o["params"]
        w = int(p.get(4, 0))
        spec = (
            Spectrum.monochromatic(d["wavelengths"][w - 1]["value"])
            if w
            else Spectrum(
                np.array([x["value"] for x in d["wavelengths"]]),
                np.array([x["weight"] for x in d["wavelengths"]]),
            )
        )
        scene.source_registry._registry.clear()
        scene.source_registry.add(
            str(o["index"]),
            nsc_progress_source(
                TwoAngleSource(
                    nsc_cs(o["origin"], o["R"]),
                    spec,
                    p,
                    o["scale"],
                    scene.polarization_ledger,
                    o.get("sampling", "random"),
                    scene.ownership,
                    o.get("fiber"),
                ),
                total["launched"],
                requested_rays,
            ),
        )
        scene.polarization_ledger.reset_trace()
        if beam is not None:
            nsc_observe_beam(scene, beam, o["index"])
        scene.volume_backend.grin_collector = beam
        scene.volume_backend.grin_source = o["index"]
        try:
            result = scene.trace(
                num_rays=int(p[2]) * multiplier,
                max_depth=max_depth,
                seed=nsc_source_trace_seed(d, o["index"], seed),
                batch_size=16384,
                record_paths=200,
                min_flux_fraction=0,
                backend=scene.volume_backend,
            )
        except ValueError as e:
            raise ValueError(
                f"Source {o['index']} ({o['comment'] or 'unnamed source'}): {e}"
            ) from e
        detector_absorbed = sum(
            float(result.detectors[str(x["index"])].total_flux)
            for x in objects
            if x["type"] == "NSC_DETE" and x["material"] == "ABSORB"
        )
        # A transmissive detector measures a ray without consuming its power.
        # The upstream aggregate counts every detector; close our ledger using
        # only absorbing detectors as a sink.
        coating_absorbed = scene.polarization_ledger.surface_absorbed
        energy_error = (
            abs(
                result.total_flux_in
                - coating_absorbed
                - result.total_flux_absorbed
                - result.total_flux_bulk_absorbed
                - detector_absorbed
                - result.total_flux_escaped
                - result.total_flux_lost
            )
            / result.total_flux_in
        )
        if not math.isfinite(energy_error) or energy_error > 1e-8:
            raise ValueError(
                f"The ray trace failed power conservation ({energy_error:.3g} relative residual). Results have not been accepted."
            )
        total["launched"] += int(p[2]) * multiplier
        total["inputPower"] += result.total_flux_in
        total["recordedPower"] += result.total_flux_detected
        total["absorbedPower"] += (
            coating_absorbed
            + result.total_flux_absorbed
            + result.total_flux_bulk_absorbed
            + detector_absorbed
        )
        total["escapedPower"] += result.total_flux_escaped
        total["truncatedPower"] += result.total_flux_lost
        nsc_report_trace_progress("tracing", total["launched"], requested_rays)
        source_results.append(
            {
                **(
                    {
                        "gradientSegments": scene.volume_backend.gradient_segments,
                        "finiteOpticalPaths": scene.volume_backend.optical_path,
                        "opticalPathUnit": "mm",
                    }
                    if hasattr(scene.volume_backend, "gradient_segments")
                    else {}
                ),
                "object": o["index"],
                "name": o["comment"] or f"Source {o['index']}",
                "rays": int(p[2]) * multiplier,
                "power": result.total_flux_in,
            }
        )
        from dataclasses import replace

        warnings_out.extend(
            replace(result.diagnostics, flux_conservation_error=energy_error).warnings()
        )
        for name, det in result.detectors.items():
            if name not in detectors:
                detectors[name] = {
                    "object": int(name),
                    "grid": np.asarray(det.irradiance).copy(),
                    "x": det.x_coords,
                    "y": det.y_coords,
                    "power": float(det.total_flux),
                    "hits": det.num_rays_hit,
                }
            else:
                detectors[name]["grid"] += det.irradiance
                detectors[name]["power"] += float(det.total_flux)
                detectors[name]["hits"] += det.num_rays_hit
        for port in scene.detectors:
            if isinstance(port, FiberEntranceDetector):
                row = detectors[str(port.fiber["object"])]
                stats = row.setdefault(
                    "fiber", {"acceptedPower": 0.0, "frontPower": 0.0, "eligibleHits": 0}
                )
                for key, value in port.fiber_stats.items():
                    stats[key] += value
        if result.ray_paths:
            events = result.ray_paths["events"]
            for ray_id in np.unique(events["ray_id"]):
                rows = events[events["ray_id"] == ray_id]
                points = np.array([rows["x"], rows["y"], rows["z"]]).T
                if len(points) > 1:
                    paths.append(
                        {
                            "source": o["index"],
                            "rayId": int(ray_id),
                            "wavelength": float(rows["wavelength"][0]),
                            "points": points.tolist(),
                        }
                    )
    nsc_report_trace_progress("finalizing", total["launched"], requested_rays)
    total["energyResidual"] = (
        total["inputPower"]
        - total["absorbedPower"]
        - total["escapedPower"]
        - total["truncatedPower"]
    )
    for det in detectors.values():
        if "fiber" in det:
            det["fiber"]["notAcceptedPower"] = det["power"] - det["fiber"]["acceptedPower"]
        detector_object = next(o for o in objects if o["index"] == det["object"])
        det["width"] = 2 * detector_object["params"][1] * detector_object["scale"]
        det["height"] = 2 * detector_object["params"][2] * detector_object["scale"]
        det["name"] = next((o["comment"] for o in objects if o["index"] == det["object"]), "")
        det["irradianceUnit"] = "W/mm²"
        det["displayUnit"] = audit["system"].get("irradianceUnit", "W/mm²")
        det["displayFactor"] = audit["system"].get("irradianceDisplayFactor", 1)
        grid = det["grid"]
        X, Y = np.meshgrid(det["x"], det["y"])
        weight = grid.sum()
        cx = float((grid * X).sum() / weight) if weight else None
        cy = float((grid * Y).sum() / weight) if weight else None
        det["centroid"] = [cx, cy]
        det["rmsRadius"] = (
            float(np.sqrt((grid * ((X - cx) ** 2 + (Y - cy) ** 2)).sum() / weight))
            if weight
            else None
        )
    beam_data = (
        None
        if beam is None
        else {
            "axis": beam.axis,
            "transverseAxes": beam.axes,
            "planes": beam.planes.tolist(),
            "rows": beam.summary(),
            "pathRows": beam.summary(path_only=True),
            "legs": beam.legs.summary(),
            "method": "Power-weighted geometric RMS on fixed global planes. pathRows includes all finite segments ending at an optic or detector; rows also includes free propagation after the last intersection for rays escaping the scene. No display-ray or power-threshold selection. Source and propagation sign remain separate. Repeat visits contribute again. Leg rows separately partition finite crossings by actual reflection history (cylindrical side guiding stays in its leg); each full population uses its dominant global axis chosen by power-distance direction-squared integral. Each leg uses fixed global section planes; no optical route or power cutoff is omitted. Surface planes use incident-side power. Parallel rays do not cross. Oblique footprints are not transverse beam widths; diffraction is not included.",
        }
    )
    return safe(
        {
            "geometry": audit["geometry"],
            "paths": paths,
            "sources": source_results,
            "beam": beam_data,
            "detectors": list(detectors.values()),
            "metrics": total,
            "warnings": list(dict.fromkeys(warnings_out)),
            "elapsedMs": (time.perf_counter() - start) * 1000,
            "repairs": audit.get("repairs", []),
            "method": "Independent incoherent detector ray trace with polarization coherency transport, exact analytic supported surfaces, contacting/nested media, passive isotropic coating films/tables or explicitly enabled sampled coating responses, and Beer-Lambert glass absorption. Interfaces use a weak bulk-absorption approximation. Sobol source samples are not claimed to match external ray-by-ray identities. Transmissive detectors may measure the same ray more than once.",
        }
    )


def nsc_component_materials(d, settings=None):
    """Resolve ordinary import dependencies without constructing an optical scene."""
    import hashlib
    from pathlib import Path

    settings = settings or {}
    names = settings.get("names")
    if names is None:
        names = [
            " ".join(nsc_record(o, "NSOP")[6:]).strip(chr(34)).strip()
            for o in d.get("objects", [])
            if o.get("type") not in ("NSC_NULL", "NSC_SR2A", "NSC_DETE", "NSC_GRIN9")
        ]
    if not isinstance(names, list):
        return {
            "materials": [{"name": None, "kind": None, "error": "Material names must be a list."}]
        }
    # A same-named GRIN object must not redirect ordinary material lookup.
    ordinary = {**d, "objects": [], "glasses": d.get("glasses", [])}
    rows, seen = [], set()
    for requested in names:
        row = {"name": requested, "kind": None, "indices": [], "concerns": []}
        try:
            if not isinstance(requested, str):
                raise ValueError("A material name must be text.")
            name = requested.strip().strip(chr(34)).upper()
            if name in seen:
                continue
            seen.add(name)
            row["name"] = name
            custom = [g for g in ordinary["glasses"] if g["name"].upper() == name]
            row["kind"] = (
                "special"
                if name in ("", "AIR", "MIRROR", "ABSORB")
                else "custom" if custom else "builtin"
            )
            wrapped = nsc_material(name, ordinary)
            material = wrapped.optiland_material
            wavelengths = [w["value"] for w in ordinary["wavelengths"]]
            row["indices"] = [
                {"wavelength": w, "n": scalar(wrapped.n(w)), "k": scalar(wrapped.k(w))}
                for w in wavelengths
            ]
            if row["kind"] == "builtin":
                metadata = material.material_data
                row["fileId"] = str(metadata["filename"]).replace("\\", "/")
                row["catalog"] = str(metadata["catalog_dir"])
                row["fingerprint"] = (
                    "sha256:" + hashlib.sha256(Path(material.filename).read_bytes()).hexdigest()
                )
                k, kw = material._k, material._k_wavelength
                available = k is not None and kw is not None and np.asarray(kw).size > 0
                coverage = [float(np.min(kw)), float(np.max(kw))] if available else None
                covered = bool(
                    available and all(coverage[0] <= w <= coverage[1] for w in wavelengths)
                )
                row["absorption"] = {
                    "available": available,
                    "range": coverage,
                    "covered": covered,
                    "interpolation": "k",
                }
                if not available:
                    row["concerns"].append(
                        "No extinction coefficient data: the current engine assumes zero absorption."
                    )
                elif not covered:
                    row["concerns"].append(
                        "A requested wavelength is outside the extinction table: the current engine uses an endpoint value."
                    )
            elif row["kind"] == "custom":
                glass = material.data
                row["catalog"] = glass.get("catalog", "")
                # Identity excludes names/aliases and presentation-only raw text.
                definition = [
                    glass.get(key)
                    for key in (
                        "formula",
                        "coefficients",
                        "nd",
                        "vd",
                        "min",
                        "max",
                        "transmission",
                        "thermal",
                    )
                ]
                encoded = json.dumps(
                    safe(definition), ensure_ascii=True, separators=(",", ":"), allow_nan=False
                ).encode("utf-8")
                row["fingerprint"] = "sha256:" + hashlib.sha256(encoded).hexdigest()
                transmission = glass["transmission"]
                coverage = [min(r[0] for r in transmission), max(r[0] for r in transmission)]
                row["absorption"] = {
                    "available": True,
                    "range": coverage,
                    "covered": True,
                    "interpolation": "alpha",
                }
            else:
                row["absorption"] = {
                    "available": True,
                    "range": None,
                    "covered": True,
                    "interpolation": None,
                }
        except Exception as error:
            row["error"] = str(error)
        rows.append(row)
    return {"materials": rows}


def nsc_component_gradients(d, settings=None):
    """Validate selected Gradient 9 laws/dimensions; scene placement is audited later."""
    settings = settings or {}
    ids = settings.get("objects")
    if ids is None:
        ids = [o["index"] for o in d.get("objects", []) if o.get("type") == "NSC_GRIN9"]
    rows = []
    for index in dict.fromkeys(ids):
        row = {"object": index, "name": None, "indices": []}
        try:
            matches = [o for o in d.get("objects", []) if o["index"] == index]
            if len(matches) != 1 or matches[0].get("type") != "NSC_GRIN9":
                raise ValueError("Choose one existing Gradient 9 object.")
            raw = matches[0]
            name = " ".join(nsc_record(raw, "NSOP")[6:]).strip(chr(34)).upper()
            row["name"] = name
            # The radial law and front/rear intersection criterion are invariant
            # under rigid placement, so this check does not resolve host frames.
            scope = {**d, "objects": [raw]}
            material = grin_material(name, scope)
            obj = {
                "index": index,
                "origin": np.zeros(3),
                "R": np.eye(3),
                "params": {int(p["index"]): nsc_number(p["value"]) for p in raw["parameters"]},
                "scale": SCALE[d["units"].upper()],
            }
            rod = grin_solid(obj, material)
            for wave in d["wavelengths"]:
                wavelength = wave["value"]
                n0, gradient = material.optiland_material.dispersion(wavelength)
                edge = material.optiland_material.local_n(
                    np.array([rod.radius, 0.0, 0.0]), wavelength
                )
                row["indices"].append(
                    {
                        "wavelength": wavelength,
                        "n": scalar(n0),
                        "radialCoefficient": scalar(gradient),
                        "edgeIndex": scalar(edge),
                    }
                )
        except Exception as error:
            row["error"] = str(error)
        rows.append(row)
    return {"gradients": rows}


def nsc_request(request):
    d = request.get("design", {})
    action = request.get("action")
    if action == "component_gradients":
        return json.dumps(
            safe(nsc_component_gradients(d, request.get("settings", {}))), allow_nan=False
        )
    if action == "component_materials":
        return json.dumps(
            safe(nsc_component_materials(d, request.get("settings", {}))), allow_nan=False
        )
    if action == "inspect":
        d = nsc_source_design(d, request.get("options", {}))
        result, objects, mats = nsc_audit(d)
        if not result["issues"]:
            try:
                nsc_scene(d, objects, mats)
            except Exception as e:
                result["issues"].append({"message": str(e), "object": None})
        return json.dumps(safe(result), allow_nan=False)
    if action == "trace":
        return json.dumps(nsc_trace(d, request.get("options", {})), allow_nan=False)
    raise ValueError("Unsupported non-sequential action.")
