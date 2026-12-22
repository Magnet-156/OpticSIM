"""Gradient 9 radial rod: numerical geometrical optics, never homogeneous.

Gradient 9: n=(B+C/lambda**2)*(1 - .5*A*(x*x+y*y)),
A=(K0+K1/lambda**2+K2/lambda**4)**2. Wavelength um; lengths mm.
DOP853 integrates arc length, optical path, direction and parallel transport.
The dense polynomial is used for every boundary and measurement-plane crossing.
"""

import math
import numpy as np
from numpy.polynomial import Polynomial as Poly
from scipy.integrate import DOP853


class Gradient9:
    def __init__(self, name, coeff):
        self.name = name
        self.coeff = np.asarray(coeff, float)
        if self.coeff.shape != (5,) or not np.all(np.isfinite(self.coeff)):
            raise ValueError("Gradient 9 needs five finite coefficients.")

    def dispersion(self, wl):
        wl = np.asarray(wl, float)
        if np.any(~np.isfinite(wl)) or np.any(wl <= 0):
            raise ValueError("Gradient 9 wavelength must be positive and finite.")
        B, C, K0, K1, K2 = self.coeff
        u = 1 / wl**2
        n0 = B + C * u
        A = (K0 + K1 * u + K2 * u * u) ** 2
        if np.any(~np.isfinite(n0)) or np.any(n0 <= 0) or np.any(~np.isfinite(A)):
            raise ValueError(
                "Gradient 9 dispersion requires a finite positive axial index and finite radial coefficient."
            )
        return n0, A

    def n(self, wl):
        return self.dispersion(wl)[0]

    def k(self, wl):
        return np.zeros_like(np.asarray(wl, float))

    def local_n(self, points, wl):
        n0, A = self.dispersion(wl)
        p = np.asarray(points, float)
        n = n0 * (1 - 0.5 * A * np.sum(p[..., :2] ** 2, axis=-1))
        if np.any(n <= 0) or np.any(~np.isfinite(n)):
            raise ValueError(
                "Gradient 9 refractive index is not positive at this position/wavelength."
            )
        return n


def parse_gradient9(text):
    rows = [
        line.strip()
        for line in text.lstrip("\ufeff").splitlines()
        if line.strip() and not line.lstrip().startswith("!")
    ]
    if len(rows) % 6:
        raise ValueError("GRADIENT_9.DAT must contain a name and five coefficients per entry.")
    result = {}
    for j in range(0, len(rows), 6):
        name = rows[j].upper()
        if name in result:
            raise ValueError("Duplicate Gradient 9 material " + name)
        try:
            coeff = [float(v.replace("D", "E").replace("d", "e")) for v in rows[j + 1 : j + 6]]
        except ValueError as e:
            raise ValueError("Invalid Gradient 9 coefficient.") from e
        result[name] = Gradient9(name, coeff)
    return result


def dense_polynomials(dense):
    """Exact arithmetic transcription of SciPy's DOP853 dense interpolant."""
    result = []
    for column, value in enumerate(dense.y_old[:3]):
        p = Poly([0.0])
        for i, f in enumerate(dense.F[::-1, column]):
            p = p + f
            p = p * Poly([0, 1] if i % 2 == 0 else [1, -1])
        result.append(p + value)
    return result


def crossing_roots(p, end=1.0, include_start=False):
    """All isolated real crossings of a dense polynomial in the half-open step.
    Exact tangencies do not cross. Ill-conditioned ambiguous roots fail closed.
    """
    coefficients = np.asarray(p.coef)
    if not np.any(coefficients[1:]):
        return []
    amplitude = float(np.max(np.abs(coefficients)))
    p = p / amplitude
    coefficients = p.coef
    roots = p.roots()
    out = []
    scale = float(np.sum(np.abs(coefficients)))
    tol = 2e-11
    for v in roots:
        if abs(v.imag) > 0:
            if abs(v.imag) < 1e-7 and -tol <= v.real <= end + tol:
                raise ValueError(
                    "Ambiguous nearly real GRIN crossing roots require tighter integration."
                )
            continue
        x = float(v.real)
        if x < (-tol if include_start else 1e-12) or x > end + tol:
            continue
        x = min(end, max(0.0, x))
        residual = abs(float(p(x)))
        if residual > 2e-10 * scale:
            raise ValueError("GRIN dense crossing root failed residual validation.")
        derivative = float(p.deriv()(x))
        if abs(derivative) < 1e-12 * scale:
            raise ValueError("Stationary or unresolved GRIN crossing requires tighter integration.")
        if out and min(abs(x - r) for r in out) <= 1e-9:
            raise ValueError("Closely spaced GRIN crossings require tighter integration.")
        out.append(x)
    return sorted(out)


class GrinRod:
    def __init__(self, index, material, origin, R, radius, length, max_step, tx=0.0, ty=0.0):
        self.index = int(index)
        self.material = material
        self.origin = np.asarray(origin, float)
        self.R = np.asarray(R, float)
        self.radius = float(radius)
        self.length = float(length)
        self.max_step = float(max_step)
        self.tx = float(tx)
        self.ty = float(ty)
        if (
            not all(math.isfinite(v) for v in [radius, length, max_step, tx, ty])
            or min(radius, length, max_step) <= 0
        ):
            raise ValueError("Gradient rod needs positive finite dimensions and integration step.")
        if length <= radius * math.hypot(tx, ty) + 1e-9:
            raise ValueError("Gradient rod front and rear planes intersect within the aperture.")
        self.kind = "grin9"
        self.data = {"radius": radius, "length": length, "tx": tx, "ty": ty}
        z = radius * math.hypot(tx, ty)
        local = np.array(
            [
                [x, y, z0]
                for x in (-radius, radius)
                for y in (-radius, radius)
                for z0 in (-z, length)
            ]
        )
        pts = local @ self.R.T + self.origin
        self.trace_bounds = (
            np.nextafter(pts.min(axis=0) - 1e-6, -np.inf),
            np.nextafter(pts.max(axis=0) + 1e-6, np.inf),
        )
        self.ownership_bounds = self.trace_bounds

    @property
    def gradient(self):
        return self.material.optiland_material

    def contains(self, points):
        p = (np.asarray(points) - self.origin) @ self.R
        x, y, z = p.T
        return (
            (x * x + y * y < self.radius**2) & (z > self.tx * x + self.ty * y) & (z < self.length)
        )

    def local_n(self, points, wl):
        return self.gradient.local_n((np.asarray(points) - self.origin) @ self.R, wl)

    def inequalities(self, p):
        x, y, z = p[:3]
        return [z - self.tx * x - self.ty * y, self.length - z, self.radius**2 - x * x - y * y]

    def inward(self, point, face):
        n = (
            np.array([-self.tx, -self.ty, 1.0])
            if face == 1
            else np.array([0.0, 0.0, -1.0]) if face == 2 else np.array([-point[0], -point[1], 0.0])
        )
        return n / np.linalg.norm(n)

    def propagate(self, position, direction, wl, rtol=2e-11, atol=2e-12):
        p = (np.asarray(position) - self.origin) @ self.R
        d = np.asarray(direction) @ self.R
        d = d / np.linalg.norm(d)
        n0, A = (float(x) for x in self.gradient.dispersion(wl))
        if (
            not math.isfinite(n0)
            or n0 <= 0
            or not math.isfinite(A)
            or n0 * (1 - 0.5 * A * self.radius**2) <= 0
        ):
            raise ValueError("Gradient index must remain positive throughout the rod aperture.")
        # Q is an orthogonal parallel-transport matrix. OPL and the world-axis
        # direction-square path integral are integrated with the same tolerance.
        initial = np.concatenate([p, d, [0.0], np.eye(3).ravel(), np.zeros(3)])

        def rhs(s, y):
            pos = y[:3]
            unit = y[3:6]
            n = n0 * (1 - 0.5 * A * np.dot(pos[:2], pos[:2]))
            if n <= 0 or not math.isfinite(n):
                raise ValueError("Gradient integration left the positive-index domain.")
            grad = -n0 * A * np.array([pos[0], pos[1], 0.0])
            bend = (grad - unit * np.dot(unit, grad)) / n
            W = np.outer(bend, unit) - np.outer(unit, bend)
            Q = y[7:16].reshape(3, 3)
            world = self.R @ unit
            return np.concatenate([unit, bend, [n], (W @ Q).ravel(), world * world])

        # An arc-length step no larger than saved delta-z also respects its
        # local-z maximum. The additional cap resolves transverse curvature.
        cap = min(self.max_step, 0.15 / math.sqrt(A)) if A > 0 else self.max_step
        solver = DOP853(
            rhs, 0.0, initial, max(1000.0, 100 * self.length), max_step=cap, rtol=rtol, atol=atol
        )
        pieces = []
        face = None
        endpoint = None
        length = None
        for count in range(20000):
            if solver.status != "running":
                break
            solver.step()
            if solver.status == "failed":
                raise ValueError("Gradient integration did not converge.")
            dense = solver.dense_output()
            polys = dense_polynomials(dense)
            x, y, z = polys[:3]
            boundary = [
                z - self.tx * x - self.ty * y,
                self.length - z,
                self.radius**2 - x * x - y * y,
            ]
            candidates = []
            for j, f in enumerate(boundary):
                for u in crossing_roots(f):
                    if f.deriv()(u) >= 0:
                        continue
                    P = np.array([v(u) for v in polys[:3]])
                    if min(self.inequalities(P)) >= -1e-8:
                        candidates.append((u, (1, 2, 0)[j]))
            end, face = min(candidates) if candidates else (1.0, None)
            if face is not None and any(
                other != face and abs(u - end) * dense.h < 1e-9 for u, other in candidates
            ):
                raise ValueError(
                    "Gradient ray hits an unresolved sharp rim; a unique physical surface normal is required."
                )
            pieces.append((dense, polys, end))
            if face is not None:
                length = dense.t_old + end * dense.h
                endpoint = np.asarray(dense(length))
                break
        if endpoint is None:
            raise ValueError(
                "A GRIN ray did not reach a boundary within 20,000 integration steps / the bounded arc length; no straight-ray substitute was used."
            )
        out_d = endpoint[3:6].copy()
        Q = endpoint[7:16].reshape(3, 3)
        raw_error = max(
            abs(np.linalg.norm(out_d) - 1),
            float(np.max(np.abs(Q.T @ Q - np.eye(3)))),
            abs(np.linalg.det(Q) - 1),
            float(np.max(np.abs(Q @ d - out_d))),
        )
        if raw_error > 2e-8:
            raise ValueError(
                "Gradient direction/polarization integration failed its raw orthogonality/transport invariant."
            )
        out_d /= np.linalg.norm(out_d)
        U, _, Vh = np.linalg.svd(Q)
        Q = U @ Vh
        normal = self.inward(endpoint[:3], face)
        worldp = self.origin + self.R @ endpoint[:3]
        worldd = self.R @ out_d
        worldQ = self.R @ Q @ self.R.T
        n_end = float(self.gradient.local_n(endpoint[:3], wl))
        pz_error = abs(n_end * out_d[2] - float(self.gradient.local_n(p, wl)) * d[2])
        if pz_error > 2e-8 or np.max(np.abs(Q.T @ Q - np.eye(3))) > 1e-10:
            raise ValueError(
                "Gradient propagation failed its optical-momentum/parallel-transport invariant."
            )
        return dict(
            position=worldp,
            direction=worldd,
            normal=self.R @ normal,
            face=face,
            opl=float(endpoint[6]),
            length=float(length),
            Q=worldQ,
            pieces=pieces,
            orientation=endpoint[16:19],
            pzError=pz_error,
            transportError=raw_error,
        )


from optiland.nonsequential.components.geometry.analytic.plane import PlaneGeometry
from optiland.nonsequential.components.geometry.base import AABB


class GrinFaceGeometry(PlaneGeometry):
    """Exact tilted circular plane or clipped cylindrical side; inward normal."""

    def __init__(self, radius, length, tx, ty, face):
        self.radius = radius
        self.length = length
        self.tx = tx
        self.ty = ty
        self.face = face

    def ray_intersect(self, O, D):
        O = np.asarray(O, float)
        D = np.asarray(D, float)
        count = len(O)
        best = np.full(count, np.inf)
        G = np.zeros((count, 3))
        if self.face in (1, 2):
            n = (
                np.array([-self.tx, -self.ty, 1.0])
                if self.face == 1
                else np.array([0.0, 0.0, -1.0])
            )
            n /= np.linalg.norm(n)
            den = D @ n
            origin = np.array([0.0, 0.0, 0.0 if self.face == 1 else self.length])
            t = np.divide((origin - O) @ n, den, out=best.copy(), where=den != 0)
            candidates = [t]
        else:
            aa = np.sum(D[:, :2] ** 2, axis=1)
            bb = 2 * np.sum(O[:, :2] * D[:, :2], axis=1)
            cc = np.sum(O[:, :2] ** 2, axis=1) - self.radius**2
            disc = bb * bb - 4 * aa * cc
            root = np.sqrt(np.maximum(disc, 0))
            ok = (aa > 0) & (disc >= 0)
            candidates = [
                np.divide(-bb + sign * root, 2 * aa, out=best.copy(), where=ok) for sign in (-1, 1)
            ]
        for t in candidates:
            P = O + np.where(np.isfinite(t), t, 0)[:, None] * D
            x, y, z = P.T
            hit = (
                (t > 1e-9)
                & np.isfinite(t)
                & (x * x + y * y <= self.radius**2 * (1 + 1e-12))
                & (z >= self.tx * x + self.ty * y - 1e-10)
                & (z <= self.length + 1e-10)
                & (t < best)
            )
            g = (
                np.tile(n, (count, 1))
                if self.face in (1, 2)
                else np.stack([-x, -y, np.zeros(count)], axis=1) / self.radius
            )
            best[hit] = t[hit]
            G[hit] = g[hit]
        G /= np.where(np.linalg.norm(G, axis=1) > 0, np.linalg.norm(G, axis=1), 1)[:, None]
        normal = np.where((np.sum(G * D, axis=1) > 0)[:, None], -G, G)
        return best, normal, np.isfinite(best), G

    def bounding_box(self, transform):
        origin, R = transform
        r = self.radius
        z = r * math.hypot(self.tx, self.ty)
        points = (
            np.array([[x, y, k] for x in (-r, r) for y in (-r, r) for k in (-z, self.length)])
            @ np.asarray(R).T
            + origin
        )
        return AABB(points.min(axis=0), points.max(axis=0))


def grin_material(name, d):
    if d.get("units", "").upper() != "MM":
        raise ValueError(
            "Gradient 9 catalog coefficients require verified original lens units; this initial adapter supports MM prescriptions only."
        )
    entries = []
    for dep in d.get("dependencies", []):
        if (
            dep.get("kind") == "gradient9"
            or dep.get("kind") == "data"
            and dep.get("name", "").replace("\\", "/").split("/")[-1].upper() == "GRADIENT_9.DAT"
        ):
            catalog = parse_gradient9(dep["text"])
            if name in catalog:
                entries.append(catalog[name])
    if not entries:
        raise ValueError(
            name
            + ": Missing original Gradient 9 data. Add GRADIENT_9.DAT as supporting data, or import the lens with its matching vendor ZAR."
        )
    if len(entries) > 1:
        raise ValueError(
            name
            + ": Multiple Gradient 9 definitions are loaded. Keep one original definition for this material."
        )
    # The material object stores the radial law; n(wl) is explicitly its on-axis
    # value for audit display. Volume interfaces always call local_n(point,wl).
    from optiland.nonsequential.materials import NSQMaterial

    for w in d.get("wavelengths", []):
        entries[0].dispersion(w["value"])
        for o in d.get("objects", []):
            if o["type"] == "NSC_GRIN9":
                pos = next(
                    (line.split()[1:] for line in o["raw"] if line.strip().split()[0] == "NSOP"), []
                )
                if " ".join(pos[6:]).strip(chr(34)).upper() != name:
                    continue
                radius = float(next(p["value"] for p in o["parameters"] if int(p["index"]) == 1))
                entries[0].local_n(np.array([radius, 0, 0]), w["value"])
    return NSQMaterial(entries[0])


def grin_solid(o, material):
    p = o["params"]
    s = o["scale"]
    return GrinRod(
        o["index"],
        material,
        o["origin"],
        o["R"],
        p[1] * s,
        p[2] * s,
        p[3] * s,
        p.get(4, 0),
        p.get(5, 0),
    )


def grin_validate_layout(scene, objects):
    """Certified broad-phase isolation; no untraced internal optic is allowed.
    Conservative overlap is rejected, not interpreted as proof of intersection.
    """
    from optiland.nonsequential.components.base import _get_transform

    rods = [s for s in scene.ownership.solids if isinstance(s, GrinRod)]
    for solid in scene.ownership.solids:
        if not isinstance(solid, GrinRod) and isinstance(
            solid.material.optiland_material, Gradient9
        ):
            raise ValueError(
                "A Gradient 9 material may only be assigned to its spatially varying rod object, never to a homogeneous solid."
            )
    for rod in rods:
        lo, hi = rod.trace_bounds
        for s in scene.ownership.solids:
            if s is rod:
                continue
            bounds = s.trace_bounds
            if bounds is None or np.all(np.minimum(hi, bounds[1]) - np.maximum(lo, bounds[0]) > 0):
                raise ValueError(
                    f"Gradient rod {rod.index}: object {s.index} overlaps its conservative bounds. Curved propagation through internal/overlapping objects is not supported."
                )
        for o in objects:
            if o["type"] in ("NSC_NULL", "NSC_SR2A") or o["index"] in scene.ownership.by_id:
                continue
            if o["type"] not in ("NSC_DETE", "NSC_ELLI"):
                raise ValueError("Unknown non-volume optic near a gradient rod.")
            p = o["params"]
            r = o["scale"]
            xy = (
                np.array([[x * p[1] * r, y * p[2] * r, 0] for x in (-1, 1) for y in (-1, 1)])
                @ o["R"].T
                + o["origin"]
            )
            if np.all(
                np.minimum(hi, xy.max(axis=0) + 1e-7) - np.maximum(lo, xy.min(axis=0) - 1e-7) > 0
            ):
                raise ValueError(
                    f'Gradient rod {rod.index}: detector/surface {o["index"]} overlaps its conservative bounds; internal curved intersections require additional support.'
                )
    return rods


def grin_record_beam(collector, ledger, source, ray_id, rod, propagation, flux, born):
    """All rays, all dense curve-plane roots; display sampling is not consulted."""
    if collector is None:
        return
    leg = int(ledger.beam_legs[ledger.rows(np.array([ray_id]))][0])
    key = (int(source), leg)
    collector.legs.orientation[key] = (
        collector.legs.orientation.get(key, np.zeros(3)) + flux * propagation["orientation"]
    )
    targets = [(c, False) for c in collector.legs.collectors] + [(collector, True)]
    for dense, polys, end in propagation["pieces"]:
        local = polys[:3]
        global_polys = [
            sum((rod.R[a, j] * local[j] for j in range(3)), Poly([rod.origin[a]])) for a in range(3)
        ]
        for target, shared in targets:
            axis = target.axis
            p = global_polys[axis]
            extrema = [0.0, end] + [
                float(v.real) for v in p.deriv().roots() if abs(v.imag) < 1e-8 and 0 < v.real < end
            ]
            values = p(np.asarray(extrema))
            low = float(min(values)) - 1e-10
            high = float(max(values)) + 1e-10
            first = np.searchsorted(target.planes, low)
            last = np.searchsorted(target.planes, high, side="right")
            for j in range(first, last):
                q = p - float(target.planes[j])
                for u in crossing_roots(q, end, include_start=bool(born and dense.t_old == 0)):
                    direction = float(p.deriv()(u)) / dense.h
                    if not direction:
                        continue
                    xyz = np.array([v(u) for v in global_polys])
                    uv = xyz[target.axes][None, :]
                    weight = np.array([flux])
                    if shared:
                        target.crossings(
                            source, j, np.array([direction]), uv, weight, np.array([True])
                        )
                    else:
                        target.add(
                            (int(source), leg, 1 if direction > 0 else -1, j),
                            uv,
                            weight,
                            collector.legs.rows.setdefault(axis, {}),
                        )


def make_grin_backend(scene, objects):
    rods = grin_validate_layout(scene, objects)
    if not rods:
        return scene.volume_backend
    base = scene.volume_backend.__class__
    from dataclasses import replace
    from optiland.nonsequential.detectors.dispatch import intersect_detectors
    from optiland.nonsequential.path_recording import resolve_path_sample_mask

    class GrinBackend(base):
        def trace(self, *args, **kwargs):
            self.curves = {}
            self.optical_path = {}
            self.gradient_segments = []
            self.total_count = int(kwargs.get("num_rays", args[1] if len(args) > 1 else 0))
            self.record_count = kwargs.get("record_paths", False)
            result = super().trace(*args, **kwargs)
            if result.ray_paths:
                events = result.ray_paths["events"]
                parts = []
                for row in events:
                    key = (int(row["ray_id"]), int(row["bounce"]))
                    if row["event_type"] == "hit" and key in self.curves:
                        points, directions = self.curves.pop(key)
                        extra = np.repeat(row[None], len(points), axis=0)
                        extra["event_type"] = "grin"
                        extra["x"] = points[:, 0]
                        extra["y"] = points[:, 1]
                        extra["z"] = points[:, 2]
                        extra["L"] = directions[:, 0]
                        extra["M"] = directions[:, 1]
                        extra["N"] = directions[:, 2]
                        parts.extend([extra])
                    parts.append(row[None])
                result.ray_paths["events"] = np.concatenate(parts)
            return result

        def intersect_scene(self, rays, components):
            O = np.asarray(rays.positions).copy()
            D = np.asarray(rays.directions).copy()
            live = np.asarray(rays.alive).copy()
            ids = self.ownership.owners(O + 1e-8 * D)
            curved = live & np.isin(ids, [r.index for r in rods])
            rays.alive = live & ~curved
            for c in components:
                if getattr(c, "volume_id", None) in [r.index for r in rods]:
                    c._owner_before = np.zeros(len(O), np.int32)
                    c._owner_after = np.zeros(len(O), np.int32)
            # Straight propagation and its ordinary observer retain the original
            # implementation for every ray not currently within a gradient rod.
            best, normal, comp, ng = super().intersect_scene(rays, components)
            dt, _, _ = intersect_detectors(rays, scene.detectors)
            finite = live & ~curved & np.isfinite(np.minimum(best, dt))
            for j in np.flatnonzero(finite):
                rid = int(rays.ray_id[j])
                self.optical_path[rid] = self.optical_path.get(rid, 0.0) + float(
                    rays.n_current[j] * min(best[j], dt[j])
                )
            rays.alive = live
            for j in np.flatnonzero(curved):
                rod = self.ownership.by_id[int(ids[j])]
                rid = int(rays.ray_id[j])
                bounce = int(rays.bounce[j])
                wl = float(rays.wavelength[j])
                flux = float(rays.flux[j])
                expected_index = float(rod.local_n(O[j], wl))
                if abs(float(rays.n_current[j]) - expected_index) > 1e-9:
                    raise ValueError(
                        "A ray/source on an unresolved GRIN boundary has inconsistent birth medium; place the source clearly inside or outside the rod."
                    )
                curve = rod.propagate(O[j], D[j], wl)
                grin_record_beam(
                    getattr(self, "grin_collector", None),
                    scene.polarization_ledger,
                    getattr(self, "grin_source", 0),
                    rid,
                    rod,
                    curve,
                    flux,
                    bounce == 0,
                )
                slots = scene.polarization_ledger.rows(np.array([rid]))
                C = scene.polarization_ledger.C[slots[0]]
                Q = curve["Q"]
                C = Q @ C @ Q.T
                out = curve["direction"]
                P = np.eye(3) - np.outer(out, out)
                C = P @ C @ P
                C /= np.trace(C).real
                scene.polarization_ledger.C[slots[0]] = C
                point = curve["position"]
                rays.x[j], rays.y[j], rays.z[j] = point
                rays.L[j], rays.M[j], rays.N[j] = out
                rays.n_current[j] = rod.local_n(point, wl)
                rays.k_current[j] = 0.0
                checks = self.ownership.owners(
                    np.array(
                        [
                            point - 1e-7 * out,
                            point + 1e-7 * out,
                            point - 1.25e-8 * out,
                            point + 1.25e-8 * out,
                        ]
                    )
                )
                if (
                    checks[0] != rod.index
                    or checks[0] != checks[2]
                    or checks[1] != checks[3]
                    or checks[0] == checks[1]
                ):
                    raise ValueError(
                        "Gradient boundary media do not resolve consistently at the existing ownership tolerances."
                    )
                k = next(
                    k
                    for k, c in enumerate(components)
                    if getattr(c, "volume_id", None) == rod.index and c.surface_face == curve["face"]
                )
                c = components[k]
                c._owner_before[j] = checks[0]
                c._owner_after[j] = checks[1]
                best[j] = 0.0
                comp[j] = k
                ng[j] = curve["normal"]
                normal[j] = ng[j] if np.dot(out, ng[j]) < 0 else -ng[j]
                self.optical_path[rid] = self.optical_path.get(rid, 0.0) + curve["opl"]
                self.gradient_segments.append(
                    dict(
                        rayId=rid,
                        bounce=bounce,
                        object=rod.index,
                        arcLength=curve["length"],
                        opticalPath=curve["opl"],
                        momentumError=curve["pzError"],
                    )
                )
                if resolve_path_sample_mask(
                    np.array([rid]), self.total_count, self.record_count, self.rng.seed
                )[0]:
                    points = []
                    directions = []
                    for dense, polys, end in curve["pieces"]:
                        for u in (0.25 * end, 0.5 * end, 0.75 * end, end):
                            if dense is curve["pieces"][-1][0] and u == end:
                                continue
                            points.append(rod.origin + rod.R @ np.array([p(u) for p in polys[:3]]))
                            values = dense(dense.t_old + u * dense.h)
                            direction = rod.R @ values[3:6]
                            directions.append(direction / np.linalg.norm(direction))
                    self.curves[(rid, bounce)] = (np.asarray(points), np.asarray(directions))
            return best, normal, comp, ng

    return GrinBackend(scene.ownership)
