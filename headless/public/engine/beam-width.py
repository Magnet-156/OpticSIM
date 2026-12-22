"""Streaming all-ray fixed-global-axis moments.
Inputs are pre-attenuation segment state in mm, um and W. No ray mutations.
Half-open physical segments (0,length], with birth-plane hits included once.
"""

import numpy as np, math


def beam_plane_range(planes, oa, da, end, born, todo):
    """Conservative union range using original floating division predicates.

    No coordinate-domain conversion of the distance tolerance. Positive and
    negative rays produce monotone opposite bounds, combined across rays.
    The returned interval may include empty gaps, but cannot omit a hit.
    """
    active = np.flatnonzero(todo)
    if not len(active):
        return 0, 0
    o = oa[active]
    d = da[active]
    e = end[active] + 1e-9
    b = born[active]
    pos = d > 0

    def predicate(j, lower):
        t = (planes[j] - o) / d
        lower_t = (t > 1e-9) | (b & (np.abs(t) <= 1e-9))
        upper_t = t <= e
        # lower_world is nondecreasing; upper_world is nonincreasing.
        return np.any(np.where(pos, lower_t if lower else upper_t, upper_t if lower else lower_t))

    # First possible plane; first impossible plane after last possible plane.
    lo = 0
    hi = len(planes)
    while lo < hi:
        mid = (lo + hi) // 2
        if predicate(mid, True):
            hi = mid
        else:
            lo = mid + 1
    first = lo
    lo = first
    hi = len(planes)
    while lo < hi:
        mid = (lo + hi) // 2
        if predicate(mid, False):
            lo = mid + 1
        else:
            hi = mid
    return first, lo


class BeamPlaneMoments:
    def __init__(self, axis, planes):
        self.axis = int(axis)
        self.axes = [a for a in range(3) if a != self.axis]
        self.planes = np.asarray(planes, float)
        if (
            self.axis not in (0, 1, 2)
            or self.planes.ndim != 1
            or not 1 <= len(self.planes) <= 512
            or np.any(~np.isfinite(self.planes))
            or np.any(np.diff(self.planes) <= 0)
        ):
            raise ValueError("Invalid beam planes")
        self.rows = {}
        self.path_rows = {}

    def segments(self, source, positions, directions, flux, k, wavelength, length, alive, born):
        O = np.asarray(positions, float)
        D = np.asarray(directions, float)
        F = np.asarray(flux, float)
        K = np.broadcast_to(k, F.shape)
        WL = np.broadcast_to(wavelength, F.shape)
        end = np.broadcast_to(length, F.shape)
        live = np.asarray(alive, bool) & (F > 0)
        born = np.asarray(born, bool)
        da = D[:, self.axis]
        # Exact parallel rays do not cross; near-parallel finite intersections
        # are retained if they lie inside the requested physical segment.
        todo = live & (da != 0)
        for j in range(*beam_plane_range(self.planes, O[:, self.axis], da, end, born, todo)):
            z = self.planes[j]
            s = np.divide(z - O[:, self.axis], da, out=np.full(len(F), np.inf), where=todo)
            at_birth = born & (np.abs(s) <= 1e-9)
            hit = todo & ((s > 1e-9) | at_birth) & (s <= end + 1e-9)
            if not hit.any():
                continue
            idx = np.flatnonzero(hit)
            distance = np.maximum(s[idx], 0)
            uv = (O[idx] + distance[:, None] * D[idx])[:, self.axes]
            weight = F[idx] * np.exp(-4000 * np.pi * K[idx] * distance / WL[idx])
            self.crossings(source, j, da[idx], uv, weight, np.isfinite(end[idx]))

    def crossings(self, source, j, direction, uv, weight, finite):
        for sign in (-1, 1):
            side = direction * sign > 0
            # Keep the between-interaction population separate from light
            # continuing beyond its last hit. Neither population is clipped
            # by the display subset, an aperture drawing, or a power cutoff.
            path_side = side & finite
            if np.array_equal(side, path_side):
                self.add((int(source), sign, j), uv[side], weight[side], also=self.path_rows)
            else:
                self.add((int(source), sign, j), uv[side], weight[side])
                self.add((int(source), sign, j), uv[path_side], weight[path_side], self.path_rows)

    def add(self, key, uv, w, rows=None, also=None):
        if (
            len(w) == 1
            and uv.shape[1] in (2, 3)
            and uv.dtype == np.float64
            and w.dtype == np.float64
        ):
            return self.add_single(key, uv, w, rows, also)
        if rows is None:
            rows = self.rows
        if not len(w):
            return
        valid = w > 0
        uv = uv[valid]
        w = w[valid]
        if not len(w):
            return
        if np.any(~np.isfinite(uv)) or np.any(~np.isfinite(w)):
            raise ValueError("Invalid beam crossing")
        if len(w) == 1:
            W = w[0]
            W2 = float(w[0] * w[0])
            mean = uv[0].copy()
            M = np.zeros((uv.shape[1], uv.shape[1]))
        else:
            W = w.sum()
            W2 = float(np.sum(w * w))
            anchor = uv[0]
            mean = anchor + np.sum(w[:, None] * (uv - anchor), axis=0) / W
            delta = uv - mean
            M = np.einsum("ni,nj,n->ij", delta, delta, w)
        # Each table owns its mutable centroid/covariance state, even when its
        # population is identical and the new batch's moments are reused.
        for target in (rows,) if also is None else (rows, also):
            if key not in target:
                target[key] = [len(w), W, W2, mean.copy(), M.copy()]
                continue
            row = target[key]
            prior = row[1]
            change = mean - row[3]
            total = prior + W
            row[4] += M + np.outer(change, change) * (prior * W / total)
            row[3] += change * (W / total)
            row[0] += len(w)
            row[1] = total
            row[2] += W2

    def add_single(self, key, uv, w, rows=None, also=None):
        W = float(w[0])
        # Match the existing w>0 filter, including discarded NaN/nonpositive weights.
        if not W > 0:
            return
        dim = uv.shape[1]
        x = float(uv[0, 0])
        y = float(uv[0, 1])
        z = float(uv[0, 2]) if dim == 3 else 0.0
        if not (math.isfinite(W) and math.isfinite(x) and math.isfinite(y) and math.isfinite(z)):
            raise ValueError("Invalid beam crossing")
        if rows is None:
            rows = self.rows
        W2 = W * W
        for target in (rows,) if also is None else (rows, also):
            if key not in target:
                target[key] = [
                    1,
                    W,
                    W2,
                    np.array((x, y, z) if dim == 3 else (x, y)),
                    np.zeros((dim, dim)),
                ]
                continue
            row = target[key]
            prior = float(row[1])
            mean = row[3]
            M = row[4]
            dx = x - float(mean[0])
            dy = y - float(mean[1])
            dz = z - float(mean[2]) if dim == 3 else 0.0
            total = prior + W
            factor = prior * W / total
            fraction = W / total
            # Same operations/order as M += zeros + outer(change,change)*factor.
            # Deliberately neither fused operations nor symmetry-based reuse.
            M[0, 0] = float(M[0, 0]) + (0.0 + (dx * dx) * factor)
            M[0, 1] = float(M[0, 1]) + (0.0 + (dx * dy) * factor)
            M[1, 0] = float(M[1, 0]) + (0.0 + (dy * dx) * factor)
            M[1, 1] = float(M[1, 1]) + (0.0 + (dy * dy) * factor)
            if dim == 3:
                M[0, 2] = float(M[0, 2]) + (0.0 + (dx * dz) * factor)
                M[1, 2] = float(M[1, 2]) + (0.0 + (dy * dz) * factor)
                M[2, 0] = float(M[2, 0]) + (0.0 + (dz * dx) * factor)
                M[2, 1] = float(M[2, 1]) + (0.0 + (dz * dy) * factor)
                M[2, 2] = float(M[2, 2]) + (0.0 + (dz * dz) * factor)
            mean[0] = float(mean[0]) + dx * fraction
            mean[1] = float(mean[1]) + dy * fraction
            if dim == 3:
                mean[2] = float(mean[2]) + dz * fraction
            row[0] += 1
            row[1] = total
            row[2] += W2

    def summary(self, path_only=False):
        output = []
        for (source, sign, j), (count, W, W2, mean, M) in sorted(
            (self.path_rows if path_only else self.rows).items()
        ):
            cov = M / W
            ev = np.linalg.eigvalsh(cov)
            output.append(
                dict(
                    source=source,
                    direction=sign,
                    position=float(self.planes[j]),
                    crossings=count,
                    power=W,
                    weightEffectiveCrossings=W * W / W2,
                    centroid=mean.tolist(),
                    covariance=cov.tolist(),
                    sigma=np.sqrt(np.maximum(np.diag(cov), 0)).tolist(),
                    diameter4Sigma=(4 * np.sqrt(np.maximum(np.diag(cov), 0))).tolist(),
                    principalDiameter4Sigma=(4 * np.sqrt(np.maximum(ev[::-1], 0))).tolist(),
                    rmsRadius=float(np.sqrt(np.trace(cov))),
                )
            )
        return output


class BeamLegMoments:
    """Full finite-path moments separated by reflection history.
    An oblique planar interface separates its reflected and transmitted branches.
    Other transmissions preserve membership. Internal cylindrical side
    reflections preserve a guided leg; other reflections start a new population.
    All rays cross all three fixed plane families, before choosing a display axis.
    """

    def __init__(self, points, count):
        self.collectors = []
        for axis in range(3):
            low = float(np.min(points[:, axis]))
            high = float(np.max(points[:, axis]))
            if high - low < 1e-9:
                low -= 1
                high += 1
            self.collectors.append(BeamPlaneMoments(axis, np.linspace(low, high, count)))
        self.routes = {(): 0}
        self.histories = [()]
        self.rows = {}
        self.orientation = {}
        self.footprints = {}
        self.face_rows = {}

    def turn(
        self,
        ledger,
        source,
        label,
        ids,
        positions,
        incoming,
        outgoing,
        normals,
        flux,
        planar,
        guiding,
        reflected,
        incoming_flux=None,
    ):
        if not len(ids):
            return
        slots = ledger.rows(ids)
        old = ledger.beam_legs[slots].copy()
        for prior, branch in sorted(set(zip(old[~guiding].tolist(), reflected[~guiding].tolist()))):
            take = (old == prior) & (reflected == branch) & ~guiding
            history = self.histories[int(prior)] + (str(label) + (" R" if branch else " T"),)
            if history not in self.routes:
                self.routes[history] = len(self.histories)
                self.histories.append(history)
            new = self.routes[history]
            ledger.beam_legs[slots[take]] = new
            if planar:
                for side, directions, weights in [
                    ("end", incoming, flux if incoming_flux is None else incoming_flux),
                    ("start", outgoing, flux),
                ]:
                    for axis in range(3):
                        signs = np.sign(directions[:, axis]).astype(int)
                        for sign in np.unique(signs[take]):
                            if not sign:
                                continue
                            pick = take & (signs == sign)
                            P = positions[pick]
                            w = weights[pick]
                            key = (int(source), int(prior), int(new), side, axis, int(sign))
                            self.collectors[0].add(key, P, w, self.face_rows)
                            lo = P.min(axis=0)
                            hi = P.max(axis=0)
                            if key in self.footprints:
                                f = self.footprints[key]
                                f[0] = np.minimum(f[0], lo)
                                f[1] = np.maximum(f[1], hi)
                            else:
                                self.footprints[key] = [lo, hi, str(label)]

    def segments(self, ledger, source, ids, O, D, F, K, WL, end, alive, born, shared=None):
        O = np.asarray(O)
        D = np.asarray(D)
        F = np.asarray(F)
        end = np.asarray(end)
        legs = ledger.beam_legs[ledger.rows(ids)]
        live = np.asarray(alive, bool) & (F > 0)
        valid = live & np.isfinite(end)
        born = np.asarray(born, bool)
        for leg in np.unique(legs[valid]):
            take = valid & (legs == leg)
            v = np.sum((F[take] * end[take])[:, None] * D[take] ** 2, axis=0)
            key = (int(source), int(leg))
            self.orientation[key] = self.orientation.get(key, np.zeros(3)) + v
        K = np.broadcast_to(K, F.shape)
        WL = np.broadcast_to(WL, F.shape)
        shared_done = False
        for a, c in enumerate(self.collectors):
            reuse = (
                shared is not None and shared.axis == a and np.array_equal(shared.planes, c.planes)
            )
            shared_done |= reuse
            da = D[:, a]
            todo = (live if reuse else valid) & (da != 0)
            codes = 2 * legs + (da > 0)
            if not todo.any():
                continue
            for j in range(*beam_plane_range(c.planes, O[:, a], da, end, born, todo)):
                z = c.planes[j]
                t = np.divide(z - O[:, a], da, out=np.full(len(F), np.inf), where=todo)
                hit = todo & ((t > 1e-9) | (born & (np.abs(t) <= 1e-9))) & (t <= end + 1e-9)
                idx = np.flatnonzero(hit)
                if not len(idx):
                    continue
                distance = np.maximum(t[idx], 0)
                uv = (O[idx] + distance[:, None] * D[idx])[:, c.axes]
                weight = F[idx] * np.exp(-4000 * np.pi * K[idx] * distance / WL[idx])
                if reuse:
                    finite = np.isfinite(end[idx])
                    shared.crossings(source, j, da[idx], uv, weight, finite)
                    idx = idx[finite]
                    uv = uv[finite]
                    weight = weight[finite]
                groups = codes[idx]
                for code in np.unique(groups):
                    take = groups == code
                    leg = int(code) // 2
                    sign = 1 if int(code) % 2 else -1
                    c.add(
                        (int(source), leg, sign, j),
                        uv[take],
                        weight[take],
                        self.rows.setdefault(a, {}),
                    )
        if shared is not None and not shared_done:
            shared.segments(source, O, D, F, K, WL, end, alive, born)

    def summary(self):
        output = []
        axes = {k: int(np.argmax(v)) for k, v in self.orientation.items()}
        for axis, rows in sorted(self.rows.items()):
            c = self.collectors[axis]
            for (source, leg, sign, j), (count, W, W2, mean, M) in sorted(rows.items()):
                if axes[(source, leg)] != axis:
                    continue
                sigma = np.sqrt(np.maximum(np.diag(M / W), 0))
                output.append(
                    dict(
                        source=source,
                        leg=leg,
                        axis=axis,
                        transverseAxes=c.axes,
                        direction=sign,
                        position=float(c.planes[j]),
                        crossings=count,
                        power=float(W),
                        centroid=mean.tolist(),
                        sigma=sigma.tolist(),
                        covariance=(M / W).tolist(),
                        diameter4Sigma=(4 * sigma).tolist(),
                        rmsRadius=float(np.sqrt(np.trace(M / W))),
                    )
                )
        faces = []
        for key, (count, W, W2, mean, M) in sorted(self.face_rows.items()):
            source, parent, leg, side, axis, sign = key
            if axes.get((source, leg if side == "start" else parent)) != axis:
                continue
            lo, hi, label = self.footprints[key]
            faces.append(
                dict(
                    source=source,
                    parent=parent,
                    leg=leg,
                    side=side,
                    axis=axis,
                    direction=sign,
                    surface=label,
                    crossings=count,
                    power=float(W),
                    centroid=mean.tolist(),
                    covariance=(M / W).tolist(),
                    low=lo.tolist(),
                    high=hi.tolist(),
                )
            )
        return dict(
            rows=output,
            planes=[c.planes.tolist() for c in self.collectors],
            histories=[list(h) for h in self.histories],
            faces=faces,
        )


def nsc_source_design(d, options):
    """Explicit run choices leave the original prescription unchanged."""
    import copy

    selected = options.get("sources")
    if selected is None:
        return d
    if not isinstance(selected, list):
        raise ValueError("Invalid source selection.")
    objects = {o["index"]: o for o in d.get("objects", []) if o["type"] == "NSC_SR2A"}
    counts = {}
    for row in selected:
        i = row.get("object")
        r = row.get("rays")
        if (
            isinstance(i, bool)
            or i not in objects
            or i in counts
            or isinstance(r, bool)
            or not isinstance(r, (int, float))
            or not np.isfinite(r)
            or r != int(r)
            or not 0 <= r <= 2**30
        ):
            raise ValueError(
                "Select existing sources with integer ray counts from 0 to 1,073,741,824."
            )
        counts[i] = int(r)
    next = copy.copy(d)
    next["objects"] = []
    for o in d.get("objects", []):
        if o["index"] not in objects:
            next["objects"].append(o)
            continue
        updated = copy.copy(o)
        updated["parameters"] = [
            dict(p, value=str(counts.get(o["index"], 0))) if int(p["index"]) == 2 else p
            for p in o["parameters"]
        ]
        next["objects"].append(updated)
    return next


def nsc_beam_collector(audit, options):
    b = options.get("beam", {})
    if not b.get("enabled", False):
        return None
    axis = b.get("axis", 2)
    count = b.get("samples", 201)
    if isinstance(axis, bool) or axis not in (0, 1, 2) or count not in (101, 201, 401):
        raise ValueError("Choose a global beam axis and 101, 201 or 401 planes.")
    physical = [o for o in audit["geometry"] if o["type"] != "NSC_NULL"]
    points = [p for o in physical for line in o["lines"] for p in line] + [
        o["origin"] for o in physical
    ]
    if not points:
        raise ValueError("Beam analysis requires finite system geometry.")
    extent = np.asarray(points, float)[:, axis]
    low = float(np.min(extent))
    high = float(np.max(extent))
    if high - low < 1e-9:
        low -= 1
        high += 1
    legs = BeamLegMoments(np.asarray(points, float), int(count))
    extras = b.get("extraPlanes", [[], [], []])
    if not isinstance(extras, list) or len(extras) != 3:
        raise ValueError("Entrance measurements require three global plane lists.")
    for a, extra in enumerate(extras):
        if (
            not isinstance(extra, list)
            or len(extra) > 100
            or any(
                isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v)
                for v in extra
            )
        ):
            raise ValueError("Use at most 100 finite entrance positions per axis.")
        legs.collectors[a] = BeamPlaneMoments(
            a, np.unique(np.concatenate((legs.collectors[a].planes, extra)))
        )
    collector = BeamPlaneMoments(axis, legs.collectors[axis].planes)
    collector.legs = legs
    return collector


def nsc_observe_beam(scene, collector, source):
    from optiland.nonsequential.detectors.dispatch import intersect_detectors

    def observe(rays, component_distance):
        detector_distance, _, _ = intersect_detectors(rays, scene.detectors)
        ledger = scene.polarization_ledger
        collector.legs.segments(
            ledger,
            source,
            np.asarray(rays.ray_id),
            rays.positions,
            rays.directions,
            rays.flux,
            rays.k_current,
            rays.wavelength,
            np.minimum(component_distance, detector_distance),
            rays.alive,
            np.asarray(rays.bounce) == 0,
            shared=collector,
        )

    scene.volume_backend.segment_observer = observe
    scene.polarization_ledger.reflection_observer = lambda label, ids, points, incoming, outgoing, normals, flux, planar, guiding, reflected, incoming_flux: collector.legs.turn(
        scene.polarization_ledger,
        source,
        label,
        ids,
        points,
        incoming,
        outgoing,
        normals,
        flux,
        planar,
        guiding,
        reflected,
        incoming_flux,
    )
