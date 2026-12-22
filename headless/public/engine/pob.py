"""Strict convex closed POB adapter: no file content is executed.
POB V/T/R/C/I syntax follows the published Polygon Object documentation.
Uses only NumPy and the existing Optiland NSC overlay. Facet optical flags
and face IDs are kept separate so caller-owned coating/material mapping is
required at component construction. No implicit coating substitution.
"""

import math, re, shlex
from collections import defaultdict, deque
import numpy as np
from optiland.nonsequential.components.geometry.analytic.plane import PlaneGeometry
from optiland.nonsequential.components.geometry.base import AABB


class PobError(ValueError):
    pass


def parse_pob(text, scale=1.0, is_volume=True):
    if not math.isfinite(scale) or scale == 0:
        raise PobError("POB scale must be finite and nonzero.")
    vertices = {}
    faces = []
    names = {}
    hidden = set()
    used_edges = set()

    def integer(value, label):
        if not re.fullmatch(r"[+-]?\d+", value):
            raise PobError(f"{label} must be an integer.")
        return int(value)

    for lineno, line in enumerate(text.lstrip("\ufeff").splitlines(), 1):
        line = line.strip()
        if not line or line.startswith("!"):
            continue
        try:
            a = shlex.split(line, comments=False, posix=True)
            key = a[0].upper()
            if key == "V":
                if len(a) != 5:
                    raise PobError("V needs an index and three coordinates.")
                idx = integer(a[1], "Vertex index")
                if idx in vertices:
                    raise PobError("Duplicate vertex index.")
                point = (
                    np.array([float(x.replace("D", "E").replace("d", "e")) for x in a[2:]]) * scale
                )
                if not np.all(np.isfinite(point)):
                    raise PobError("Nonfinite vertex.")
                vertices[idx] = point
            elif key in ("T", "R"):
                count = 3 if key == "T" else 4
                if len(a) not in (count + 2, count + 3):
                    raise PobError("Facet needs its vertices, optical flag, and optional face ID.")
                ids = [integer(x, "Vertex index") for x in a[1 : count + 1]]
                if len(set(ids)) != count or any(i not in vertices for i in ids):
                    raise PobError("Facet vertices must be distinct and previously defined.")
                flag = integer(a[count + 1], "Optical flag")
                face = integer(a[count + 2], "Face ID") if len(a) > count + 2 else 0
                if flag not in (-1, 0, 1) or face < 0:
                    raise PobError("Optical flag must be -1,0,1; face ID must be nonnegative.")
                points = np.array([vertices[i] for i in ids])
                extent = max(np.ptp(points, axis=0))
                tol = 1e-10 * max(extent, 1e-3)
                normal = np.cross(points[1] - points[0], points[2] - points[0])
                area2 = np.linalg.norm(normal)
                if area2 <= 1e-14 * max(extent * extent, 1e-6):
                    raise PobError("Degenerate facet.")
                if count == 4:
                    if abs(np.dot(points[3] - points[0], normal / area2)) > tol:
                        raise PobError("Nonplanar rectangle.")
                    # POB R requires continuously ordered corners. Check all
                    # four turns, rejecting bow ties/concave quadrilaterals.
                    for j in range(4):
                        turn = np.cross(
                            points[(j + 1) % 4] - points[j],
                            points[(j + 2) % 4] - points[(j + 1) % 4],
                        )
                        if np.dot(turn, normal) <= 0:
                            raise PobError("Rectangle is not continuously ordered and convex.")
                for j in range(count):
                    used_edges.add(tuple(sorted((ids[j], ids[(j + 1) % count]))))
                tris = [ids[:3]] if count == 3 else [ids[:3], [ids[0], ids[2], ids[3]]]
                faces.extend(
                    {"ids": t, "flag": flag, "face": face, "source_line": lineno} for t in tris
                )
            elif key == "C":
                if len(a) != 3 or '"' not in line:
                    raise PobError("C needs a face ID and quoted name.")
                face = integer(a[1], "Face ID")
                if face < 0 or face in names:
                    raise PobError("Invalid or duplicate face name.")
                names[face] = a[2]
            elif key == "I":
                if len(a) != 3:
                    raise PobError("I needs two vertex IDs.")
                edge = tuple(sorted(integer(x, "Vertex index") for x in a[1:]))
                if edge in used_edges:
                    raise PobError("I must precede facets that use its vertices.")
                hidden.add(edge)
            else:
                raise PobError(f"Unsupported POB record {key}.")
        except (ValueError, IndexError) as exc:
            raise PobError(f"POB line {lineno}: {exc}") from exc
    if not vertices or not faces:
        raise PobError("POB has no optical geometry.")
    if not is_volume:
        raise PobError(
            "This adapter requires a closed volume; open POB surface sidedness is not implemented."
        )
    if len(faces) > 5000:
        raise PobError("This browser adapter limits POB volumes to 5000 triangles.")
    edge_map = defaultdict(list)
    for ti, face in enumerate(faces):
        ids = face["ids"]
        for j in range(3):
            u, v = ids[j], ids[(j + 1) % 3]
            edge_map[tuple(sorted((u, v)))].append((ti, 1 if u < v else -1))
    if any(len(v) != 2 for v in edge_map.values()):
        raise PobError(
            "POB volume is not a closed two-manifold: each edge must join exactly two triangles."
        )
    signs = {0: 1}
    queue = deque([0])
    adj = defaultdict(list)
    for uses in edge_map.values():
        (i, di), (j, dj) = uses
        adj[i].append((j, -di * dj))
        adj[j].append((i, -di * dj))
    while queue:
        i = queue.popleft()
        for j, relative in adj[i]:
            wanted = signs[i] * relative
            if j in signs and signs[j] != wanted:
                raise PobError("POB surface is not orientable.")
            if j not in signs:
                signs[j] = wanted
                queue.append(j)
    if len(signs) != len(faces):
        raise PobError("Disconnected/nested POB shells require separate volume handling.")
    for ti, face in enumerate(faces):
        if signs[ti] < 0:
            face["ids"] = [face["ids"][0], face["ids"][2], face["ids"][1]]
    center = np.mean(list(vertices.values()), axis=0)
    signed_volume = sum(
        np.dot(
            vertices[f["ids"][0]] - center,
            np.cross(vertices[f["ids"][1]] - center, vertices[f["ids"][2]] - center),
        )
        / 6
        for f in faces
    )
    extent = max(np.ptp(np.array(list(vertices.values())), axis=0))
    if abs(signed_volume) <= 1e-12 * extent**3:
        raise PobError("POB closed volume is degenerate.")
    if signed_volume < 0:
        for f in faces:
            f["ids"] = [f["ids"][0], f["ids"][2], f["ids"][1]]
    # This deliberately supports closed convex POBs. It both identifies
    # outward normals and rejects hidden/internal faces or self-intersections
    # for this envelope; nonconvex POBs need a separate robust containment test.
    allpoints = np.array(list(vertices.values()))
    triangles = []
    for f in faces:
        pts = np.array([vertices[j] for j in f["ids"]])
        norm = np.cross(pts[1] - pts[0], pts[2] - pts[0])
        norm /= np.linalg.norm(norm)
        if np.any((allpoints - pts[0]) @ norm > 1e-9 * max(extent, 1e-3)):
            raise PobError(
                "Nonconvex or interior POB facets are outside the validated geometry envelope."
            )
        triangles.append({**f, "points": pts, "outward": norm})
    return {
        "vertices": vertices,
        "triangles": triangles,
        "face_names": names,
        "hidden_edges": hidden,
        "edges": used_edges,
        "volume": abs(signed_volume),
        "bounds": (allpoints.min(axis=0), allpoints.max(axis=0)),
    }


class PobFaceGeometry(PlaneGeometry):
    """One optical group of triangles in object-local coordinates.

    PlaneGeometry is the existing IR family accepted by this pinned NumPy
    interpreter. Only live NumPy tracing is supported: IR serialization would
    discard triangle extents, so never export/reload this via SceneIR.
    n_geom points inward: material_front is outside; material_back is inside.
    """

    def __init__(self, triangles):
        self.triangles = np.asarray([x["points"] for x in triangles], dtype=np.float64)
        self.outward = np.asarray([x["outward"] for x in triangles], dtype=np.float64)

    def ray_intersect(self, origins, directions):
        origins = np.asarray(origins, dtype=np.float64)
        directions = np.asarray(directions, dtype=np.float64)
        N = len(origins)
        nearest = np.full(N, np.inf)
        normals = np.zeros((N, 3))
        n_geom = np.zeros((N, 3))
        for pts, outward in zip(self.triangles, self.outward):
            a, b, c = pts
            e1 = b - a
            e2 = c - a
            den = directions @ outward
            valid = np.abs(den) > 1e-14
            t = np.full(N, np.inf)
            np.divide((a - origins) @ outward, den, out=t, where=valid)
            relative = origins + np.where(np.isfinite(t), t, 0)[:, None] * directions - a
            aa = np.dot(e1, e1)
            ab = np.dot(e1, e2)
            bb = np.dot(e2, e2)
            det = aa * bb - ab * ab
            u = (bb * (relative @ e1) - ab * (relative @ e2)) / det
            v = (aa * (relative @ e2) - ab * (relative @ e1)) / det
            hit = (
                valid
                & (t > 1e-9)
                & (t < nearest)
                & (u >= -1e-12)
                & (v >= -1e-12)
                & (u + v <= 1 + 1e-12)
            )
            nearest = np.where(hit, t, nearest)
            n_geom[hit] = -outward
            normals[hit] = np.where((den[hit] > 0)[:, None], -outward, outward)
        return nearest, normals, np.isfinite(nearest), n_geom

    def bounding_box(self, transform):
        translation, rotation = transform
        points = self.triangles.reshape(-1, 3) @ np.asarray(rotation).T + np.asarray(translation)
        return AABB(points.min(axis=0), points.max(axis=0))


def pob_groups(parsed):
    groups = defaultdict(list)
    for triangle in parsed["triangles"]:
        groups[(triangle["face"], triangle["flag"])].append(triangle)
    return {key: PobFaceGeometry(triangles) for key, triangles in groups.items()}
