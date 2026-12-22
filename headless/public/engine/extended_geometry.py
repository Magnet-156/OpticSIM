"""Float64 asphere and geometric volume ownership extensions.
Only the live NumPy NSC interpreter is supported. No geometry tessellation.
"""

import numpy as np, math
from optiland.nonsequential.components.geometry.analytic.conic import ConicGeometry
from optiland.nonsequential.components.geometry.base import AABB


class EvenPolynomialGeometry(ConicGeometry):
    def __init__(self, radius, conic, aperture_radius, coefficients):
        super().__init__(float(radius), float(conic), float(aperture_radius))
        self.coefficients = np.asarray(coefficients, dtype=np.float64)
        if (
            not np.all(np.isfinite(self.coefficients))
            or len(self.coefficients) > 8
            or self.aperture_radius <= 0
        ):
            raise ValueError("Invalid even-asphere coefficients/aperture.")
        self.c = 0 if not np.isfinite(radius) or radius == 0 else 1 / radius
        self.b = (1 + conic) * self.c * self.c
        Q = aperture_radius**2
        if 1 - self.b * Q <= 0:
            raise ValueError("Asphere aperture touches/exceeds singular conic domain.")

        # Analytic interval bounds for radial and tangential Hessian eigenvalues.
        # Conservative polynomial term bounds certify convex/concave sag over
        # the complete aperture, not just a finite set of sampled positions.
        def bounds(power, radial):
            endpoints = [self.c, self.c / (1 - self.b * Q) ** power]
            lo = min(endpoints)
            hi = max(endpoints)
            for j, a in enumerate(self.coefficients, 1):
                factor = 2 * j * (2 * j - 1) if radial else 2 * j
                value = factor * a * Q ** (j - 1)
                lo += min(0, value) if j > 1 else value
                hi += max(0, value) if j > 1 else value
            return lo, hi

        tr = bounds(0.5, False)
        rd = bounds(1.5, True)
        self.curvature_bounds = (tr, rd)
        if min(tr[0], rd[0]) >= 0:
            self.convex_sign = 1
        elif max(tr[1], rd[1]) <= 0:
            self.convex_sign = -1
        else:
            raise ValueError(
                "Nonconvex polynomial asphere requires a certified general multi-root solver."
            )
        edge = float(self.sag_q(Q))
        self.zmin = min(0, edge)
        self.zmax = max(0, edge)

    def sag_q(self, q):
        q = np.asarray(q, dtype=float)
        root = np.sqrt(np.maximum(1 - self.b * q, 0))
        v = self.c * q / (1 + root)
        # Horner q*(a1+q*(a2+...)) avoids large intermediate powers.
        poly = np.zeros_like(q)
        for a in self.coefficients[::-1]:
            poly = poly * q + a
        return v + q * poly

    def gradient_q(self, q):
        q = np.asarray(q, dtype=float)
        v = self.c / (2 * np.sqrt(np.maximum(1 - self.b * q, 1e-30)))
        poly = np.zeros_like(q)
        for j in range(len(self.coefficients), 0, -1):
            poly = poly * q + j * self.coefficients[j - 1]
        return v + poly

    def ray_intersect(self, origins, directions):
        if not np.any(self.coefficients):
            return super().ray_intersect(origins, directions)
        o = np.asarray(origins, float)
        d = np.asarray(directions, float)
        N = len(o)
        inf = np.full(N, np.inf)
        # Bound each ray by the aperture cylinder and exact sag z interval.
        aa = np.sum(d[:, :2] ** 2, axis=1)
        bb = 2 * np.sum(o[:, :2] * d[:, :2], axis=1)
        cc = np.sum(o[:, :2] ** 2, axis=1) - self.aperture_radius**2
        disc = bb * bb - 4 * aa * cc
        radial = aa > 1e-28
        valid = np.where(radial, disc >= 0, cc <= 0)
        den = np.where(radial, 2 * aa, 1)
        root = np.sqrt(np.maximum(disc, 0))
        lo = np.where(radial, (-bb - root) / den, -np.inf)
        hi = np.where(radial, (-bb + root) / den, np.inf)
        axial = np.abs(d[:, 2]) > 1e-15
        zden = np.where(axial, d[:, 2], 1)
        z1 = (self.zmin - o[:, 2]) / zden
        z2 = (self.zmax - o[:, 2]) / zden
        lo = np.maximum(lo, np.where(axial, np.minimum(z1, z2), -np.inf))
        hi = np.minimum(hi, np.where(axial, np.maximum(z1, z2), np.inf))
        valid &= axial | ((o[:, 2] >= self.zmin) & (o[:, 2] <= self.zmax))
        lo = np.maximum(lo, 1e-9)
        valid &= (hi >= lo) & np.isfinite(lo) & np.isfinite(hi)
        ids = np.flatnonzero(valid)
        out_t = inf.copy()
        out_n = np.zeros((N, 3))
        out_g = np.zeros((N, 3))
        if not len(ids):
            return out_t, out_n, np.isfinite(out_t), out_g
        O = o[ids]
        D = d[ids]
        L = lo[ids]
        H = hi[ids]
        sign = self.convex_sign

        def values(t, gradient=False):
            p = O + t[:, None] * D
            q = np.sum(p[:, :2] ** 2, axis=1)
            q = np.minimum(q, self.aperture_radius**2)
            if gradient:
                return sign * (
                    2 * self.gradient_q(q) * np.sum(p[:, :2] * D[:, :2], axis=1) - D[:, 2]
                )
            return sign * (self.sag_q(q) - p[:, 2])

        dl = values(L, True)
        dh = values(H, True)
        middle = (dl < 0) & (dh > 0)
        ml = L.copy()
        mh = H.copy()
        if middle.any():
            for _ in range(48):
                mid = (ml + mh) / 2
                left = values(mid, True) < 0
                ml = np.where(middle & left, mid, ml)
                mh = np.where(middle & ~left, mid, mh)
        minimum = np.where(dl >= 0, L, np.where(dh <= 0, H, (ml + mh) / 2))
        fl = values(L)
        fm = values(minimum)
        fh = values(H)
        left = (fl >= 0) & (fm <= 0)
        right = (fh >= 0) & (fm <= 0) & ~left
        # Exactly tangent rays touch without crossing. Retain the geometrical
        # tangent only if it meets a strict residual, never infer a crossing.
        tangent = (np.abs(fm) < 1e-13) & ~left & ~right
        hit = left | right | tangent
        if not hit.any():
            return out_t, out_n, np.isfinite(out_t), out_g
        bl = np.where(left, L, minimum)
        bh = np.where(left, minimum, H)
        for _ in range(52):
            mid = (bl + bh) / 2
            f = values(mid)
            go_right = np.where(left, f > 0, f < 0)
            bl = np.where(go_right, mid, bl)
            bh = np.where(go_right, bh, mid)
        t = np.where(tangent, minimum, (bl + bh) / 2)
        point = O + t[:, None] * D
        q = np.sum(point[:, :2] ** 2, axis=1)
        residual = np.abs(self.sag_q(q) - point[:, 2])
        hit &= (t > 1e-9) & (q <= self.aperture_radius**2 * (1 + 1e-12))
        if np.any(hit & (residual > 1e-9)):
            raise ValueError(
                "Aspheric intersection did not meet the 1e-9 mm surface-residual tolerance."
            )
        deriv = 2 * self.gradient_q(q)
        ng = np.stack([-deriv * point[:, 0], -deriv * point[:, 1], np.ones(len(t))], axis=1)
        ng /= np.linalg.norm(ng, axis=1)[:, None]
        facing = np.sum(ng * D, axis=1) > 0
        norm = np.where(facing[:, None], -ng, ng)
        sel = ids[hit]
        out_t[sel] = t[hit]
        out_g[sel] = ng[hit]
        out_n[sel] = norm[hit]
        return out_t, out_n, np.isfinite(out_t), out_g

    def bounding_box(self, transform):
        origin, R = transform
        a = self.aperture_radius
        pts = (
            np.array([[x, y, z] for x in (-a, a) for y in (-a, a) for z in (self.zmin, self.zmax)])
            @ np.asarray(R).T
            + origin
        )
        return AABB(pts.min(axis=0), pts.max(axis=0))


def evas_geometries(params, unit_scale=1):
    p = params
    s = unit_scale
    front = p[1] * s
    rear = p.get(26, p[1]) * s
    a = EvenPolynomialGeometry(
        p[5] * s, p[6], front, [p.get(j, 0) / s ** (2 * (j - 6) - 1) for j in range(7, 15)]
    )
    b = EvenPolynomialGeometry(
        p[15] * s, p[16], rear, [p.get(j, 0) / s ** (2 * (j - 16) - 1) for j in range(17, 25)]
    )
    return a, b


def solid_local_bounds(solid):
    d = solid.data
    kind = solid.kind
    if kind == "sphere":
        r = d["radius"]
        lo = [-r, -r, -r]
        hi = [r, r, r]
    elif kind == "cylinder":
        r = max(abs(d["r0"]), abs(d["r1"]))
        lo = [-r, -r, 0]
        hi = [r, r, d["height"]]
    elif kind == "box":
        lo = [-d["x"], -d["y"], 0]
        hi = [d["x"], d["y"], d["height"]]
    elif kind == "lens":
        # Both sags have certified monotone extrema on the complete aperture.
        r = d["radius"]
        lo = [-r, -r, d["front"].zmin]
        hi = [r, r, d["thickness"] + d["back"].zmax]
    elif kind == "cylindrical":
        lo = [-d["x"], -d["y"], d["front"].zmin]
        hi = [d["x"], d["y"], d["thickness"] + d["back"].zmax]
    elif kind == "polygon":
        # Caller must pass parse_pob(...).bounds, or all triangle vertices.
        # Existing d['points'] only includes each triangle's first vertex.
        if "bounds" in d:
            lo, hi = d["bounds"]
        elif "vertices" in d:
            p = np.asarray(d["vertices"], float).reshape(-1, 3)
            lo = p.min(axis=0)
            hi = p.max(axis=0)
        else:
            return None
    else:
        return None
    lo = np.asarray(lo, float)
    hi = np.asarray(hi, float)
    if lo.shape != (3,) or hi.shape != (3,) or not np.all(np.isfinite([lo, hi])) or np.any(lo > hi):
        return None
    return lo, hi


def solid_world_bounds(solid):
    local = solid_local_bounds(solid)
    if local is None:
        return None
    lo, hi = local
    R = np.asarray(solid.R, float)
    O = np.asarray(solid.origin, float)
    if (
        R.shape != (3, 3)
        or O.shape != (3,)
        or not np.all(np.isfinite(R))
        or not np.all(np.isfinite(O))
    ):
        return None
    orth_error = float(np.max(np.abs(R.T @ R - np.eye(3))))
    if orth_error > 1e-10:
        return None
    # This padding affects rejection only. It does not shift any geometry.
    # 1e-6 mm comfortably covers current 1e-9 geometry/1e-7 ownership probes;
    # relative terms cover aperture/barycentric tolerances and rigid-frame ULPs.
    extent = max(1.0, float(np.max(np.abs([lo, hi]))))
    pad = 1e-6 + (1e-11 + 16 * orth_error + 128 * np.finfo(float).eps) * extent
    lo = np.nextafter(lo - pad, -np.inf)
    hi = np.nextafter(hi + pad, np.inf)
    world_lo = O.copy()
    world_hi = O.copy()
    # Interval affine transform: round each product and addition outwards,
    # avoiding dependence on BLAS reduction order or fused multiply-add.
    with np.errstate(all="ignore"):
        for j in range(3):
            a = R[:, j] * lo[j]
            b = R[:, j] * hi[j]
            low = np.nextafter(np.minimum(a, b), -np.inf)
            high = np.nextafter(np.maximum(a, b), np.inf)
            world_lo = np.nextafter(world_lo + low, -np.inf)
            world_hi = np.nextafter(world_hi + high, np.inf)
    if not np.all(np.isfinite([world_lo, world_hi])):
        return None
    return world_lo, world_hi


def bounds_may_reach(bounds, positions, directions, alive):
    if bounds is None:
        return True
    live = np.asarray(alive, bool)
    if not live.any():
        return False
    O = np.asarray(positions, float)[live]
    D = np.asarray(directions, float)[live]
    if not np.all(np.isfinite(O)) or not np.all(np.isfinite(D)):
        return True
    lo, hi = bounds
    if not np.all(np.isfinite([lo, hi])):
        return True
    enter = np.zeros(len(O))
    exit = np.full(len(O), np.inf)
    possible = np.ones(len(O), bool)
    with np.errstate(all="ignore"):
        for axis in range(3):
            o = O[:, axis]
            d = D[:, axis]
            parallel = d == 0
            possible &= ~parallel | ((o >= lo[axis]) & (o <= hi[axis]))
            # Directed-round subtraction and division include exact real
            # quotients of the input doubles, even for very small d != 0.
            a = np.nextafter(lo[axis] - o, -np.inf)
            b = np.nextafter(hi[axis] - o, np.inf)
            numerator_lo = np.where(d > 0, a, b)
            numerator_hi = np.where(d > 0, b, a)
            near = np.full(len(O), -np.inf)
            far = np.full(len(O), np.inf)
            np.divide(numerator_lo, d, out=near, where=~parallel)
            np.divide(numerator_hi, d, out=far, where=~parallel)
            near = np.nextafter(near, -np.inf)
            far = np.nextafter(far, np.inf)
            enter = np.maximum(enter, near)
            exit = np.minimum(exit, far)
            possible &= exit >= enter
            if not possible.any():
                return False
    # Overflow toward infinite t is conservatively retained, not excluded.
    return bool(possible.any())


class AnalyticSolid:
    """Object-local exact solid containment, with global rigid transform."""

    def __init__(self, index, material, origin, R, kind, data):
        self.index = int(index)
        self.material = material
        self.origin = np.asarray(origin, float)
        self.R = np.asarray(R, float)
        self.kind = kind
        self.data = data
        self.trace_bounds = solid_world_bounds(self)
        self.ownership_bounds = (
            None
            if self.trace_bounds is None
            else tuple(tuple(float(v) for v in side) for side in self.trace_bounds)
        )

    def contains(self, points):
        p = (np.asarray(points, float) - self.origin) @ self.R
        x, y, z = p.T
        d = self.data
        if self.kind == "sphere":
            return np.sum(p * p, axis=1) < d["radius"] ** 2
        if self.kind == "cylinder":
            r = d["r0"] + (d["r1"] - d["r0"]) * z / d["height"]
            return (z > 0) & (z < d["height"]) & (x * x + y * y < r * r)
        if self.kind == "box":
            return (np.abs(x) < d["x"]) & (np.abs(y) < d["y"]) & (z > 0) & (z < d["height"])
        if self.kind == "lens":
            q = x * x + y * y
            inside = q < d["radius"] ** 2
            ids = np.flatnonzero(inside)
            if len(ids):
                inside[ids] = (z[ids] > d["front"].sag_q(q[ids])) & (
                    z[ids] < d["thickness"] + d["back"].sag_q(q[ids])
                )
            return inside
        if self.kind == "polygon":
            points = d["points"]
            normals = d["normals"]
            inside = np.ones(len(p), bool)
            for point, normal in zip(points, normals):
                inside &= (p - point) @ normal < 0
            return inside
        raise ValueError("Unsupported solid containment " + self.kind)


def certify_lens_separation(front, back, thickness, radius, tolerance=1e-10):
    """Certify a positive axial gap over every radius, using monotone sag bounds.

    EvenPolynomialGeometry already certifies convex or concave rotational sag,
    hence each sag is monotone on q = r squared. Endpoint ranges bound each
    sag over an entire interval; their difference gives a conservative lower
    bound for the lens thickness. Adaptive bisection rejects crossing/touching
    surfaces and fails closed when numerical separation cannot be certified.
    """
    if thickness <= tolerance or radius <= 0:
        raise ValueError("Lens thickness and aperture must be positive.")
    lo = np.array([0.0])
    hi = np.array([float(radius) ** 2])
    intervals = 0
    certified_lower = float("inf")
    for _ in range(52):
        f0 = front.sag_q(lo)
        f1 = front.sag_q(hi)
        b0 = back.sag_q(lo)
        b1 = back.sag_q(hi)
        if np.any(thickness + b0 - f0 <= tolerance) or np.any(thickness + b1 - f1 <= tolerance):
            raise ValueError("Lens front/back surfaces cross or touch within the aperture.")
        lower = thickness + np.minimum(b0, b1) - np.maximum(f0, f1)
        proven = lower > tolerance
        if proven.any():
            certified_lower = min(certified_lower, float(lower[proven].min()))
        intervals += int(proven.sum())
        if proven.all():
            return {"lower_gap_mm": certified_lower, "certified_intervals": intervals}
        a = lo[~proven]
        b = hi[~proven]
        mid = (a + b) / 2
        if len(a) > 32768 or np.any((mid <= a) | (mid >= b)):
            break
        lo = np.concatenate([a, mid])
        hi = np.concatenate([mid, b])
    raise ValueError(
        "Lens separation could not be certified above 1e-10 mm over the complete aperture."
    )


def exact_solids(objects, materials):
    solids = []
    from optiland.nonsequential.materials import VACUUM

    for o in objects:
        p = o["params"]
        s = o["scale"]
        kind = o["type"]
        material = materials.get(o["material"], VACUUM)
        if kind == "NSC_SPHE":
            which = "sphere"
            data = {"radius": p[1] * s}
        elif kind == "NSC_CBLK":
            which = "cylinder"
            data = {"r0": p[1] * s, "r1": p[3] * s, "height": p[2] * s}
        elif kind == "NSC_RBLK":
            if p[1] != p[4] or p[2] != p[5] or any(p.get(i, 0) for i in range(6, 10)):
                raise ValueError("Tapered/sloped box containment is not implemented.")
            which = "box"
            data = {"x": p[1] * s, "y": p[2] * s, "height": p[3] * s}
        elif kind in ("NSC_EVAS", "NSC_SLEN"):
            if kind == "NSC_EVAS":
                front, back = evas_geometries(p, s)
                radius = p[1] * s
                t = p[2] * s
                if any(p.get(i, p[1]) != p[1] for i in (25, 26, 27)):
                    raise ValueError(
                        "Distinct aspheric edge/clear apertures need annular solid containment."
                    )
            else:
                if not p[3] == p[4] == p[8] == p[9]:
                    raise ValueError(
                        "Distinct spherical edge/clear apertures need annular solid containment."
                    )
                radius = p[3] * s
                t = p[5] * s
                front = EvenPolynomialGeometry(p[1] * s, p[2], radius, [])
                back = EvenPolynomialGeometry(p[6] * s, p[7], radius, [])
            certify_lens_separation(front, back, t, radius)
            which = "lens"
            data = {"radius": radius, "thickness": t, "front": front, "back": back}
        elif kind == "NSC_CYLENS":
            solids.append(
                CylinderLensSolid(o["index"], material, o["origin"], o["R"], cylindrical_data(p, s))
            )
            continue
        elif kind == "NSC_GRIN9":
            solids.append(grin_solid(o, material))
            continue
        elif kind == "NSC_POBJ":
            if "pob" not in o:
                raise ValueError("POB geometry is missing.")
            which = "polygon"
            data = {
                "points": [t["points"][0] for t in o["pob"]["triangles"]],
                "normals": [t["outward"] for t in o["pob"]["triangles"]],
                "bounds": o["pob"]["bounds"],
            }
        else:
            continue
        solids.append(AnalyticSolid(o["index"], material, o["origin"], o["R"], which, data))
    return solids


class VolumeOwnership:
    """Higher-object-index ownership of actual overlapping solids."""

    def __init__(self, solids):
        from optiland.nonsequential.materials import VACUUM

        self.solids = sorted(solids, key=lambda v: v.index, reverse=True)
        self.by_id = {v.index: v for v in solids}
        self.materials = {0: VACUUM, **{v.index: v.material for v in solids}}

    def owners(self, points):
        points = np.asarray(points, float)
        ids = np.zeros(len(points), dtype=np.int32)
        if not len(points):
            return ids
        low = tuple(float(v) for v in points.min(axis=0))
        high = tuple(float(v) for v in points.max(axis=0))
        for solid in self.solids:
            bounds = solid.ownership_bounds
            # Reject only a complete cloud outside an enclosing interval. The
            # exact containment and higher-object precedence remain unchanged.
            if bounds is not None:
                a, b = bounds
                if (
                    high[0] < a[0]
                    or low[0] > b[0]
                    or high[1] < a[1]
                    or low[1] > b[1]
                    or high[2] < a[2]
                    or low[2] > b[2]
                ):
                    continue
            todo = np.flatnonzero(ids == 0)
            if not len(todo):
                break
            ids[todo[solid.contains(points[todo])]] = solid.index
        return ids

    def constants(self, ids, wavelength, which, points=None):
        ids = np.asarray(ids)
        wl = np.broadcast_to(wavelength, ids.shape)
        values = np.zeros(ids.shape, float)
        for owner in np.unique(ids):
            m = ids == owner
            solid = self.by_id.get(int(owner))
            if which == "n" and solid is not None and hasattr(solid, "local_n"):
                if points is None:
                    raise ValueError(
                        "Gradient index evaluation requires actual interface positions."
                    )
                values[m] = solid.local_n(np.asarray(points)[m], wl[m])
            else:
                values[m] = np.broadcast_to(
                    getattr(self.materials[int(owner)], which)(wl[m]), (int(m.sum()),)
                )
        return values

    def seed(self, rays):
        ids = self.owners(rays.positions)
        rays.n_current = self.constants(ids, rays.wavelength, "n", rays.positions)
        rays.k_current = self.constants(ids, rays.wavelength, "k")
        self.set_stack(rays, np.arange(rays.num_rays), ids)

    def set_stack(self, rays, idx, ids):
        from optiland.nonsequential.materials.nsq_material import medium_stack_id
        from optiland.nonsequential.ray_bundle import MEDIUM_STACK_EMPTY

        rays.medium_stack[idx, :] = MEDIUM_STACK_EMPTY
        rays.medium_depth[idx] = 0
        for owner in np.unique(ids):
            mid = medium_stack_id(self.materials[int(owner)])
            rows = idx[ids == owner]
            if mid:
                rays.medium_stack[rows, 0] = mid
                rays.medium_depth[rows] = 1


from optiland.nonsequential.backends.numpy_backend import NumpyBackend
from optiland.nonsequential.components.refractive import RefractiveComponent
from optiland.nonsequential.ray_bundle import NSQRayBundle


def resolve_boundary_media(ownership, volume, points, directions, normals, media):
    """Refine disagreeing media probes without moving/merging any geometry.

    Strict containment has no epsilon. Ordinary consistent probes are unchanged;
    ambiguous candidates must stay above intersection/coordinate uncertainty.
    """
    a, b, a2, b2 = np.split(media, 4)
    for i in np.flatnonzero((a != a2) | (b != b2)):
        point, direction, normal = points[i], directions[i], normals[i]
        own = ownership.by_id.get(int(volume))
        scale = max(1.0, float(np.max(np.abs(point))))
        for solid in ownership.solids:
            bounds = solid.ownership_bounds
            if bounds is not None and any(
                point[k] + 1e-7 < bounds[0][k] or point[k] - 1e-7 > bounds[1][k] for k in range(3)
            ):
                continue
            scale = max(
                scale,
                float(np.max(np.abs(solid.origin))),
                float(np.max(np.abs(point - solid.origin))),
            )
        incidence = abs(
            float((direction[0] * normal[0] + direction[1] * normal[1]) + direction[2] * normal[2])
        )
        uncertainty = max(1e-9, 64 * np.finfo(float).eps * scale)
        floor = 2 * uncertainty / incidence if incidence > 0 else np.inf
        outer = 5e-8
        accepted = False
        while own is not None and outer / 8 > floor:
            cloud = np.array(
                [
                    point - direction * outer,
                    point + direction * outer,
                    point - direction * (outer / 8),
                    point + direction * (outer / 8),
                ]
            )
            if not np.all(np.any(cloud != point, axis=1)):
                break
            owners = ownership.owners(cloud)
            if owners[0] == owners[2] and owners[1] == owners[3]:
                inside = own.contains(cloud)
                if inside[0] != inside[1] and inside[0] == inside[2] and inside[1] == inside[3]:
                    a[i], b[i], a2[i], b2[i] = owners
                    accepted = True
                break
            outer *= 0.5
        if not accepted:
            raise ValueError(
                "Boundary media remain unresolved above the intersection and coordinate uncertainty floor."
            )
    return a, b


class VolumeNumpyBackend(NumpyBackend):
    """Use actual solid boundaries; higher-number object wins coincidence."""

    def __init__(self, ownership, seed=0):
        super().__init__(seed)
        self.ownership = ownership

    def intersect_scene(self, rays, components):
        O = np.asarray(rays.positions)
        D = np.asarray(rays.directions)
        N = len(O)
        best = np.full(N, np.inf)
        norm = np.zeros((N, 3))
        ng = np.zeros((N, 3))
        comp = np.full(N, -1, dtype=np.int32)
        priority = np.full(N, -1, dtype=np.int32)
        from dataclasses import replace

        # Conservative whole-bundle rejection only. Candidate components keep
        # the original full ray order, exact intersections and hit priority.
        reachable = {}
        for i, c in enumerate(components):
            vid = getattr(c, "volume_id", None)
            if vid is not None:
                if vid not in reachable:
                    reachable[vid] = bounds_may_reach(
                        self.ownership.by_id[vid].trace_bounds, O, D, rays.alive
                    )
                if not reachable[vid]:
                    continue
            if vid is None:
                t, n, h, g = c.intersect(rays)
                chosen = h & (t < best)
                best = np.where(chosen, t, best)
                norm[chosen] = n[chosen]
                ng[chosen] = g[chosen]
                comp[chosen] = i
                continue
            offset = np.zeros(N)
            pending = np.asarray(rays.alive).copy()
            ct = np.full(N, np.inf)
            cn = np.zeros((N, 3))
            cg = np.zeros((N, 3))
            before = np.zeros(N, np.int32)
            after = np.zeros(N, np.int32)
            for _ in range(64):
                if not pending.any():
                    break
                shifted = O + offset[:, None] * D
                shadow = replace(
                    rays, x=shifted[:, 0], y=shifted[:, 1], z=shifted[:, 2], alive=pending
                )
                t, n, h, g = c.intersect(shadow)
                absolute = t + offset
                h &= pending
                idx = np.flatnonzero(h)
                if not len(idx):
                    break
                P = O[idx] + absolute[idx, None] * D[idx]
                step = 1e-7
                media = self.ownership.owners(
                    np.concatenate(
                        (
                            P - step * D[idx],
                            P + step * D[idx],
                            P - (step / 8) * D[idx],
                            P + (step / 8) * D[idx],
                        )
                    )
                )
                a, b = resolve_boundary_media(self.ownership, vid, P, D[idx], g[idx], media)
                visible = (a != b) & ((a == vid) | (b == vid))
                keep = idx[visible]
                ct[keep] = absolute[keep]
                cn[keep] = n[keep]
                cg[keep] = g[keep]
                before[keep] = a[visible]
                after[keep] = b[visible]
                pending[:] = False
                retry = idx[~visible]
                pending[retry] = True
                offset[retry] = absolute[retry] + 1e-8
            else:
                raise ValueError(
                    "Too many hidden boundary crossings while resolving nested solids."
                )
            c._owner_before = before
            c._owner_after = after
            tie = np.abs(ct - best) <= 1e-10
            chosen = np.isfinite(ct) & ((ct < best - 1e-10) | (tie & (vid > priority)))
            best = np.where(chosen, ct, best)
            norm[chosen] = cn[chosen]
            ng[chosen] = cg[chosen]
            comp[chosen] = i
            priority[chosen] = vid
        observer = getattr(self, "segment_observer", None)
        if observer is not None:
            observer(rays, best)
        return best, norm, comp, ng


class _InterfaceMaterial:
    def __init__(self, ownership, ids, subset, points=None):
        self.ownership = ownership
        self.ids = ids
        self.subset = subset
        self.points = points
        self.optiland_material = self

    def _value(self, wl, which):
        wl = np.asarray(wl)
        ids = (
            self.ids
            if wl.size == len(self.ids)
            else self.ids[self.subset] if wl.size == len(self.subset) else None
        )
        if ids is None:
            raise ValueError("Unexpected wavelength shape in per-ray material evaluation.")
        points = (
            self.points
            if len(ids) == len(self.ids)
            else self.points[self.subset] if self.points is not None else None
        )
        return self.ownership.constants(ids, wl, which, points)

    def n(self, wl):
        return self._value(wl, "n")

    def k(self, wl):
        return self._value(wl, "k")


def install_volume_interactions(scene, ownership):
    """Install AFTER coatings/coherency class adaptation; original interactions
    execute unchanged with actual adjacent media. Do not use split children.
    """
    import re, types

    if scene.sampling_policy.split_depth:
        raise ValueError(
            "Volume/coherency adapters require ordinary roulette without split children."
        )
    for c in scene.surfaces:
        match = re.match(r"^(\d+)", c.name)
        vid = int(match[1]) if match and int(match[1]) in ownership.by_id else None
        c.volume_id = vid
        if vid is None or not isinstance(c, RefractiveComponent):
            continue
        ownmat = ownership.materials[vid]
        c.inward_sign = getattr(c, "geometry_inward_sign", 1 if c.material_back is ownmat else -1)
        original = c.interact

        def interact(
            self,
            rays,
            t,
            normals,
            hit_mask,
            rng,
            bsdf_ir,
            n_geom,
            sampling=None,
            forced_branch=None,
            _original=original,
        ):
            idx = np.flatnonzero(hit_mask)
            if not len(idx):
                return
            if forced_branch is not None:
                raise ValueError("Volume adapter does not support forced split branches.")
            incoming = np.asarray(rays.directions).copy()
            into = np.sum(incoming * n_geom, axis=1) > 0
            before = self._owner_before
            after = self._owner_after
            front = np.where(into, before, after)
            back = np.where(into, after, before)
            exteriors = getattr(self, "response_exterior_ids", None)
            if exteriors is not None:
                entering = np.isin(before[idx], list(exteriors)) & (after[idx] == self.volume_id)
                leaving = (before[idx] == self.volume_id) & np.isin(after[idx], list(exteriors))
                reverse = (
                    np.sum(incoming[idx] * np.asarray(n_geom)[idx], axis=1) * self.inward_sign < 0
                )
                if np.any(~(entering | leaving)) or np.any(reverse != leaving):
                    raise ValueError(
                        f"Object {self.volume_id}: sampled coating requires its calibrated AIR/substrate boundary and physical direction; the current contact is different."
                    )
            saved_front, saved_back = self.material_front, self.material_back
            underflows = rays.medium_stack_underflows[idx].copy()
            points = np.asarray(rays.positions) + np.where(np.isfinite(t), t, 0)[:, None] * incoming
            self.material_front = _InterfaceMaterial(ownership, front, idx, points)
            self.material_back = _InterfaceMaterial(ownership, back, idx, points)
            self.reverse_layers = (
                np.sum(incoming[idx] * np.asarray(n_geom)[idx], axis=1) * self.inward_sign < 0
            )
            try:
                _original(rays, t, normals, hit_mask, rng, bsdf_ir, n_geom, sampling, forced_branch)
            finally:
                self.material_front = saved_front
                self.material_back = saved_back
            out = np.asarray(rays.directions)
            transmitted = (
                np.sum(incoming[idx] * n_geom[idx], axis=1) * np.sum(out[idx] * n_geom[idx], axis=1)
                > 0
            )
            owners = np.where(transmitted, after[idx], before[idx])
            expected = ownership.constants(
                owners, np.asarray(rays.wavelength)[idx], "n", np.asarray(rays.positions)[idx]
            )
            if np.any(np.abs(expected - np.asarray(rays.n_current)[idx]) > 1e-10):
                raise ValueError(
                    "Transmitted ray medium disagrees with geometric volume ownership."
                )
            ownership.set_stack(rays, idx, owners)
            rays.medium_stack_underflows[idx] = underflows

        c.interact = types.MethodType(interact, c)
    return VolumeNumpyBackend(ownership)


def add_even_asphere(scene, name, cs, params, unit_scale, material):
    """Build exact EVAS front/back and closed cylindrical edge for equal apertures.
    Returns components named .front/.back/.edge for faces 1/2/0.
    """
    from optiland.coordinate_system import CoordinateSystem
    from optiland.nonsequential.materials import VACUUM
    from optiland.nonsequential.components.geometry.analytic.frustum import (
        CylindricalFrustumGeometry,
    )
    from optiland.nonsequential.components.lens import _offset_cs

    front, back = evas_geometries(params, unit_scale)
    a = params[1] * unit_scale
    t = params[2] * unit_scale
    if any(params.get(i, params[1]) != params[1] for i in (25, 26, 27)):
        raise ValueError("Distinct EVAS clear/edge apertures need explicit annular/rim geometry.")
    za = float(front.sag_q(a * a))
    zb = t + float(back.sag_q(a * a))
    if not zb > za:
        raise ValueError("Asphere front/back edges are inverted.")
    components = [
        RefractiveComponent(cs, front, VACUUM, material, name=name + ".front"),
        RefractiveComponent(_offset_cs(cs, t), back, material, VACUUM, name=name + ".back"),
        RefractiveComponent(
            cs, CylindricalFrustumGeometry(a, a, za, zb), material, VACUUM, name=name + ".edge"
        ),
    ]
    for c, face in zip(components, (1, 2, 0)):
        c.surface_face = face
        scene.add_component(c.name, c)
    return components


"""Exact rectangular conic-cylinder lens geometry for the NumPy NSC adapter.
App-native NSC_CYLENS: xHalf,yHalf,thickness,frontR,frontK,backR,backK.
All six geometric normals point INTO the glass. No mesh or paraxial geometry.
The parent adapter supplies AnalyticSolid and certified bounds/separation helpers.
"""
import math
import numpy as np
from optiland.nonsequential.components.geometry.base import AABB
from optiland.nonsequential.components.geometry.analytic.plane import PlaneGeometry


class CylinderSag:
    def __init__(self, radius, conic, half_y):
        self.radius = float(radius)
        self.conic = float(conic)
        self.half_y = float(half_y)
        if (
            not all(math.isfinite(v) for v in (self.radius, self.conic, self.half_y))
            or self.half_y <= 0
        ):
            raise ValueError(
                "Cylindrical lens dimensions and conics must be finite, with positive aperture."
            )
        self.c = 0.0 if self.radius == 0 else 1.0 / self.radius
        self.b = (1.0 + self.conic) * self.c * self.c
        if not math.isfinite(self.b) or 1.0 - self.b * self.half_y * self.half_y <= 0.0:
            raise ValueError("Cylindrical aperture touches or exceeds the singular conic domain.")
        edge = float(self.sag_q(self.half_y * self.half_y))
        self.zmin = min(0.0, edge)
        self.zmax = max(0.0, edge)
        if not all(math.isfinite(v) for v in (edge, self.zmin, self.zmax)):
            raise ValueError("Cylindrical surface sag is not finite.")

    def sag_q(self, q):
        q = np.asarray(q, dtype=np.float64)
        disc = 1.0 - self.b * q
        if np.any(disc <= 0):
            raise ValueError("Cylindrical sag evaluated at a singular or non-real point.")
        return self.c * q / (1.0 + np.sqrt(disc))

    def sag(self, y):
        return self.sag_q(np.asarray(y, dtype=np.float64) ** 2)

    def slope(self, y):
        y = np.asarray(y, dtype=np.float64)
        disc = 1.0 - self.b * y * y
        if np.any(disc <= 0):
            raise ValueError("Cylindrical normal evaluated at a singular or non-real point.")
        return self.c * y / np.sqrt(disc)


def cylindrical_data(params, unit_scale=1.0):
    p = params
    s = float(unit_scale)
    if not math.isfinite(s) or s <= 0:
        raise ValueError("Cylindrical lens unit scale must be positive.")
    required = [p.get(i) for i in range(1, 8)]
    if any(v is None or not math.isfinite(float(v)) for v in required):
        raise ValueError("Cylindrical lens needs seven finite parameters.")
    x, y, t = p[1] * s, p[2] * s, p[3] * s
    if min(x, y, t) <= 0 or not all(math.isfinite(v) for v in (x, y, t)):
        raise ValueError("Cylindrical lens half widths and thickness must be positive and finite.")
    front = CylinderSag(p[4] * s, p[5], y)
    back = CylinderSag(p[6] * s, p[7], y)
    # q denotes y squared here; the existing separation proof needs only each
    # sag's monotonicity on q, not rotational symmetry.
    certificate = certify_lens_separation(front, back, t, y)
    return dict(x=x, y=y, thickness=t, front=front, back=back, separation=certificate)


def cylindrical_local_bounds(data):
    d = data
    return np.array([-d["x"], -d["y"], d["front"].zmin]), np.array(
        [d["x"], d["y"], d["thickness"] + d["back"].zmax]
    )


# PlaneGeometry supplies only the pinned scene-IR lowering tag (as for GRIN).
# The NumPy backend intersects live components through ray_intersect below;
# the compiled exporter serializes this exact class before generic plane types.
class CylinderLensGeometry(PlaneGeometry):
    """One face in the front-vertex object frame; all n_geom point inward.
    Faces1/2 are front/back. Face0 requires side_axis0/1 and side_sign−1/+1.
    The back face includes thickness internally; do NOT also offset its frame.
    """

    def __init__(self, data, face, side_axis=None, side_sign=None):
        self.data = data
        self.face = int(face)
        self.side_axis = side_axis
        self.side_sign = side_sign
        if (
            self.face not in (0, 1, 2)
            or self.face == 0
            and (side_axis not in (0, 1) or side_sign not in (-1, 1))
        ):
            raise ValueError("Invalid cylindrical lens face.")
        self.half_x = data["x"]
        self.half_y = data["y"]
        self.thickness = data["thickness"]
        self.shape = data["front" if self.face == 1 else "back"] if self.face else None
        self.radius = self.shape.radius if self.shape else 0.0
        self.conic = self.shape.conic if self.shape else 0.0
        self.z_vertex = self.thickness if self.face == 2 else 0.0

    def ray_intersect(self, origins, directions):
        O = np.asarray(origins, dtype=np.float64)
        D = np.asarray(directions, dtype=np.float64)
        if (
            O.ndim != 2
            or O.shape[1:] != (3,)
            or D.shape != O.shape
            or not np.all(np.isfinite(O))
            or not np.all(np.isfinite(D))
        ):
            raise ValueError("Cylindrical intersections need finite Nx3 ray arrays.")
        count = len(O)
        best = np.full(count, np.inf)
        G = np.zeros((count, 3))
        d = self.data
        if not count:
            return best, G.copy(), np.zeros(0, dtype=bool), G
        if self.face == 0:
            axis = self.side_axis
            bound = self.side_sign * (self.half_x if axis == 0 else self.half_y)
            t = np.divide(bound - O[:, axis], D[:, axis], out=best.copy(), where=D[:, axis] != 0)
            candidates = [t]
        else:
            c = self.shape.c
            kp = 1.0 + self.shape.conic
            oy = O[:, 1]
            oz = O[:, 2] - self.z_vertex
            dy = D[:, 1]
            dz = D[:, 2]
            if c == 0:
                candidates = [np.divide(-oz, dz, out=best.copy(), where=dz != 0)]
            else:
                # Exact conic-cylinder quadric c*y²+kp*c*z²−2z=0.
                # Only exact zero A enters the linear case; no small-slope cutoff.
                a = c * (dy * dy + kp * dz * dz)
                b = 2.0 * (c * (oy * dy + kp * oz * dz) - dz)
                cc = c * (oy * oy + kp * oz * oz) - 2.0 * oz
                if not np.all(np.isfinite([a, b, cc])):
                    raise ValueError("Cylindrical quadratic overflowed.")
                scale = np.maximum.reduce([np.abs(a), np.abs(b), np.abs(cc)])
                scale = np.where(scale > 0, scale, 1.0)
                a = a / scale
                b = b / scale
                cc = cc / scale
                disc = b * b - 4.0 * a * cc
                quadratic = (a != 0) & (disc >= 0)
                root = np.sqrt(np.maximum(disc, 0.0))
                q = -0.5 * (b + np.copysign(root, b))
                t1 = np.divide(q, a, out=best.copy(), where=quadratic)
                t2 = np.divide(cc, q, out=best.copy(), where=quadratic & (q != 0))
                linear = np.divide(-cc, b, out=best.copy(), where=(a == 0) & (b != 0))
                candidates = [t1, t2, linear]
        for t in candidates:
            valid = np.isfinite(t) & (t > 1e-9) & (t < best)
            P = O + np.where(valid, t, 0.0)[:, None] * D
            x, y, z = P.T
            # Headless, December 2026 bug hunt (divergence from v48): on a side
            # face the hit lies in the plane x or y = +-half width by
            # construction, and O + t*D lands one rounding step outside that
            # bound for a few percent of the rays. Testing that coordinate
            # discarded those hits and the ray left through the wall as if it
            # were absent. Only the other coordinate limits a side face.
            if self.face != 0 or self.side_axis != 0:
                valid &= np.abs(x) <= self.half_x
            if self.face != 0 or self.side_axis != 1:
                valid &= np.abs(y) <= self.half_y
            ids = np.flatnonzero(valid)
            if not len(ids):
                continue
            if self.face == 0:
                # Side planes are clipped to the actual curved front/back edges,
                # never just an enclosing rectangular bounding box.
                valid[ids] &= (z[ids] >= d["front"].sag(y[ids]) - 1e-10) & (
                    z[ids] <= self.thickness + d["back"].sag(y[ids]) + 1e-10
                )
                g = np.zeros((len(ids), 3))
                g[:, self.side_axis] = -self.side_sign
            else:
                localz = z[ids] - self.z_vertex
                sheet = 1.0 - (1.0 + self.shape.conic) * self.shape.c * localz >= 0.0
                valid[ids] &= sheet
                physical = ids[sheet]
                if len(physical):
                    residual = np.abs(z[physical] - self.z_vertex - self.shape.sag(y[physical]))
                    if np.any(residual > 1e-9):
                        raise ValueError(
                            "Cylindrical intersection did not meet 1e-9 mm surface-residual tolerance."
                        )
                slope = self.shape.slope(y[ids])
                g = np.stack([np.zeros(len(ids)), -slope, np.ones(len(ids))], axis=1)
                if self.face == 2:
                    g = -g
                g /= np.linalg.norm(g, axis=1)[:, None]
            keep = valid[ids]
            sel = ids[keep]
            best[sel] = t[sel]
            G[sel] = g[keep]
        normal = np.where((np.sum(G * D, axis=1) > 0)[:, None], -G, G)
        return best, normal, np.isfinite(best), G

    def bounding_box(self, transform):
        lo, hi = cylindrical_local_bounds(self.data)
        if self.face:
            lo[2] = self.z_vertex + self.shape.zmin
            hi[2] = self.z_vertex + self.shape.zmax
        else:
            lo[self.side_axis] = hi[self.side_axis] = self.side_sign * (
                self.half_x if self.side_axis == 0 else self.half_y
            )
        origin, R = transform
        points = (
            np.array(
                [[x, y, z] for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])]
            )
            @ np.asarray(R).T
            + origin
        )
        return AABB(points.min(axis=0), points.max(axis=0))


class CylinderLensSolid(AnalyticSolid):
    """Standalone integration option; root may put these two branches in AnalyticSolid."""

    def __init__(self, index, material, origin, R, data):
        super().__init__(index, material, origin, R, "cylindrical", data)
        # Reuse the production conservative outward-rounded transformed-box
        # implementation. Its polygon-bounds branch only uses the supplied box.
        from types import SimpleNamespace

        proxy = SimpleNamespace(
            kind="polygon",
            data={"bounds": cylindrical_local_bounds(data)},
            origin=self.origin,
            R=self.R,
        )
        self.trace_bounds = solid_world_bounds(proxy)
        self.ownership_bounds = (
            None
            if self.trace_bounds is None
            else tuple(tuple(float(v) for v in side) for side in self.trace_bounds)
        )

    def contains(self, points):
        p = (np.asarray(points, dtype=np.float64) - self.origin) @ self.R
        x, y, z = p.T
        d = self.data
        inside = (np.abs(x) < d["x"]) & (np.abs(y) < d["y"])
        ids = np.flatnonzero(inside)
        if len(ids):
            inside[ids] = (z[ids] > d["front"].sag(y[ids])) & (
                z[ids] < d["thickness"] + d["back"].sag(y[ids])
            )
        return inside


def cylindrical_geometries(data):
    return [CylinderLensGeometry(data, 1), CylinderLensGeometry(data, 2)] + [
        CylinderLensGeometry(data, 0, axis, sign)
        for axis, sign in ((0, -1), (0, 1), (1, -1), (1, 1))
    ]
