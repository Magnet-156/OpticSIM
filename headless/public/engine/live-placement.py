"""Translation-only patches for a previously fully audited native scene.
Run in the same Python globals as nsc-export.py. No caches of propagated rays.
The caller must commit the returned patch atomically after a completed trace;
None means use the unchanged full audit/export preparation path.
"""

import copy
import struct
import re


def _lp_equal(a, b):
    """Exact JSON-value identity, including float signed zero and bool/int type."""
    if a is b:
        return True
    if type(a) is not type(b):
        return False
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(_lp_equal(a[k], b[k]) for k in a)
    if isinstance(a, list):
        return len(a) == len(b) and all(_lp_equal(x, y) for x, y in zip(a, b))
    if isinstance(a, float):
        return struct.pack("!d", a) == struct.pack("!d", b)
    return a == b


def _lp_line_pair(old, new):
    """Allow NSOP XYZ values and equivalent formatting of unchanged tilts only."""
    if old == new:
        return True
    a, b = old.split(), new.split()
    if not a or not b or a[0] != "NSOP" or b[0] != "NSOP" or len(a) < 7 or len(a) != len(b):
        return False
    if a[7:] != b[7:]:
        return False
    try:
        av, bv = [nsc_number(v) for v in a[1:7]], [nsc_number(v) for v in b[1:7]]
        return all(struct.pack("!d", x) == struct.pack("!d", y) for x, y in zip(av[3:], bv[3:]))
    except (ValueError, OverflowError):
        return False


def _lp_lines_pair(old, new):
    return len(old) == len(new) and all(_lp_line_pair(a, b) for a, b in zip(old, new))


def _lp_valid_placement_inventory(d):
    """The retained text and parsed object inventory must agree on every NSOP."""
    text_rows = [
        line.split()[1:]
        for line in d.get("source", {}).get("text", "").splitlines()
        if line.split() and line.split()[0] == "NSOP"
    ]
    objects = d.get("objects", [])
    if len(text_rows) != len(objects):
        return False
    for o, text in zip(objects, text_rows):
        rows = [
            line.split()[1:]
            for line in o.get("raw", [])
            if line.split() and line.split()[0] == "NSOP"
        ]
        if len(rows) != 1 or rows[0] != text:
            return False
    return True


def live_translation_request_compatible(previous, current):
    """Fail closed on any prescription, dependency, wavelength or option change."""
    # Exact measurement planes can coincide with a moving regular grid, changing
    # packed family lengths. Rebuild preparation instead of emitting a bad patch.
    if isinstance(current, dict) and any(
        current.get("options", {}).get("beam", {}).get("extraPlanes", [])
    ):
        return False
    if not isinstance(current, dict) or previous.keys() != current.keys():
        return False
    if not _lp_equal(
        {k: v for k, v in previous.items() if k != "design"},
        {k: v for k, v in current.items() if k != "design"},
    ):
        return False
    a, b = previous["design"], current["design"]
    if a.get("mode") != "NSC" or b.get("mode") != "NSC":
        return False
    excluded = {"source", "objects", "originalSource"}
    if not _lp_equal(
        {k: v for k, v in a.items() if k not in excluded},
        {k: v for k, v in b.items() if k not in excluded},
    ):
        return False
    # The editor adds the unchanged original archive on its first edit. This is
    # file provenance only; no executable source record is ignored here.
    original = a.get("originalSource", a.get("source"))
    if "originalSource" in b and not _lp_equal(b["originalSource"], original):
        return False
    if "originalSource" in a and "originalSource" not in b:
        return False
    sa, sb = a.get("source", {}), b.get("source", {})
    if not _lp_equal(
        {k: v for k, v in sa.items() if k != "text"}, {k: v for k, v in sb.items() if k != "text"}
    ):
        return False
    if not _lp_lines_pair(
        sa.get("text", "").splitlines(keepends=True), sb.get("text", "").splitlines(keepends=True)
    ):
        return False
    ao, bo = a.get("objects", []), b.get("objects", [])
    if len(ao) != len(bo):
        return False
    for x, y in zip(ao, bo):
        if not _lp_equal(
            {k: v for k, v in x.items() if k != "raw"}, {k: v for k, v in y.items() if k != "raw"}
        ):
            return False
        if not _lp_lines_pair(x["raw"], y["raw"]):
            return False
    return _lp_valid_placement_inventory(a) and _lp_valid_placement_inventory(b)


class LivePlacementCache:
    """Capture only after export_native_scene has successfully completed.

    Arguments are the same request, source-adjusted audited objects, instantiated
    scene and audit used to create that native scene. Missing face metadata
    rejects cache creation; the caller retains the normal full-export path.
    Patches always use this immutable baseline, avoiding cumulative translation
    roundoff or assumptions that a previous failed/native-rejected patch committed.
    """

    def __init__(self, request, objects, scene, audit):
        if audit.get("issues") or not _lp_valid_placement_inventory(request["design"]):
            raise ValueError("A complete audited NSC placement inventory is required.")
        self.request = copy.deepcopy(request)
        self.objects = copy.deepcopy(objects)
        if len(self.objects) != len(self.request["design"]["objects"]):
            raise ValueError("Translation cache source placement count changed.")
        # parse_pob uses a set of edge tuples. deepcopy can change its iteration
        # order; retain the exact audited wire order for display/audit equality.
        for original, retained in zip(objects, self.objects):
            if "pob" in original:
                retained["pob"]["edges"] = tuple(original["pob"]["edges"])
        self.by_id = {o["index"]: o for o in self.objects}
        if len(self.by_id) != len(self.objects):
            raise ValueError("Translation cache requires unique NSC object identities.")
        self.audit = copy.deepcopy(audit)
        self.primitive_frames = []
        # Headless 0.14.0: the surfaces' geometry, to re-check after a move that
        # no detector lies on a traced surface (nsc_detector_conflicts).
        self.conflict_geometry = [
            (str(component.name), component.geometry) for component in scene.surfaces
        ]
        for ordinal, component in enumerate(scene.surfaces):
            if not all(
                hasattr(component, a) for a in ("live_object_id", "live_offset", "live_rotation")
            ):
                raise ValueError(
                    "Translation cache requires explicit component placement metadata."
                )
            owner = int(component.live_object_id)
            if owner not in self.by_id:
                raise ValueError("Translation cache component owner is unavailable.")
            origin, R = _get_transform(component.cs)
            rotated_offset = self.by_id[owner]["R"] @ np.asarray(component.live_offset)
            if not np.array_equal(
                np.asarray(origin).view(np.uint64),
                (self.by_id[owner]["origin"] + rotated_offset).view(np.uint64),
            ):
                raise ValueError("Component translation construction is not recognized.")
            self.primitive_frames.append(
                (
                    ordinal,
                    owner,
                    rotated_offset.copy(),
                    (
                        None
                        if component.live_rotation is None
                        else np.asarray(component.live_rotation).copy()
                    ),
                    np.asarray(origin).copy(),
                    np.asarray(R).copy(),
                )
            )
        self.solid_frames = [(int(s.index), np.asarray(s.R).copy()) for s in scene.ownership.solids]
        detector_objects = [o for o in self.objects if o["type"] == "NSC_DETE"]
        if len(detector_objects) != len(scene.detectors):
            raise ValueError("Translation cache detector order is unavailable.")
        self.detector_frames = [
            (o["index"], np.asarray(_get_transform(det.cs)[1]).copy())
            for o, det in zip(detector_objects, scene.detectors)
        ]
        for o, det in zip(detector_objects, scene.detectors):
            if not np.array_equal(
                np.asarray(_get_transform(det.cs)[0]).view(np.uint64), o["origin"].view(np.uint64)
            ):
                raise ValueError("Detector translation construction is not recognized.")
        self.source_ids = [
            o["index"]
            for o in self.objects
            if o["type"] == "NSC_SR2A" and o["params"].get(2, 0) > 0 and o["params"].get(3, 0) > 0
        ]
        self.raw_slots = []
        for raw in self.request["design"]["objects"]:
            slots = {
                line.split()[0]: i
                for i, line in enumerate(raw["raw"])
                if line.split() and line.split()[0] in ("NSOH", "NSOP")
            }
            if "NSOH" not in slots or "NSOP" not in slots:
                raise ValueError("Translation cache is missing placement records.")
            self.raw_slots.append((slots["NSOH"], slots["NSOP"]))
        self.placement_scale = SCALE.get(self.request["design"]["units"].upper())
        if not self.placement_scale:
            raise ValueError("Unsupported lens units.")
        self.placement_frames = []
        self.expression_frames = {}
        nsc_validate_placement_expressions(self.request["design"])
        frames = {0: (np.zeros(3), np.eye(3))}
        for raw, old in zip(self.request["design"]["objects"], self.objects):
            header, position = nsc_record(raw, "NSOH"), nsc_record(raw, "NSOP")
            index = raw["index"]
            if index != old["index"] or len(header) < 3 or len(position) < 6:
                raise ValueError("Translation cache placement order is unavailable.")
            reference = int(header[1])
            reference = index + reference if reference < 0 else reference
            if reference not in frames or reference >= index:
                raise ValueError("Translation reference must precede the object.")
            p = np.array([nsc_number(x) for x in position[:6]])
            origin0, R0 = frames[reference]
            # Exact production nsc_objects expression. Rotations, references and
            # scale are immutable after the complete eligibility check.
            expression = nsc_active_placement_expression(self.request["design"], raw)
            if expression is None:
                origin = origin0 + R0 @ (p[:3] * self.placement_scale)
            else:
                baseline_origin, baseline_rotation = nsc_expression_frame(
                    expression, expression["pose"], self.placement_scale
                )
                if not np.array_equal(baseline_rotation.view(np.uint64), old["R"].view(np.uint64)):
                    raise ValueError("Preserved placement rotation changed.")
                self.expression_frames[index] = (
                    baseline_origin.copy(),
                    np.asarray([nsc_number(v) for v in expression["pose"][:3]]),
                )
                origin = nsc_expression_translate(
                    baseline_origin, expression["pose"][:3], position[:3], self.placement_scale
                )
            if not np.array_equal(origin.view(np.uint64), old["origin"].view(np.uint64)):
                raise ValueError("Translation construction is not recognized.")
            self.placement_frames.append((index, reference, p[:3].copy(), R0.copy()))
            frames[index] = (old["origin"], old["R"])
        self.geometry_rows = {g["object"]: g for g in self.audit["geometry"]}
        self.geometry_offsets = {}
        for o in self.objects:
            try:
                wire = nsc_wire(o, translated=False)
                references = nsc_view_references(o, offsets=True)
            except TypeError as error:
                raise ValueError("Exact display geometry offsets are unavailable.") from error
            self.geometry_offsets[o["index"]] = (wire, references)
            # Fail closed if any geometry construction differs from the fully
            # audited baseline. No world-coordinate subtraction is used.
            lines = [safe(offset + o["origin"]) for offset in wire]
            points = [
                {
                    "label": r["label"],
                    "point": safe(o["origin"] if r["point"] is None else o["origin"] + r["point"]),
                }
                for r in references
            ]
            baseline = self.geometry_rows[o["index"]]
            if not _lp_equal(lines, baseline["lines"]) or not _lp_equal(
                points, baseline["references"]
            ):
                raise ValueError("Exact display geometry construction is not recognized.")
        self.last_fallback = None

    def patch_delta(self, delta):
        """Absolute stored NSOP XYZ in model units, relative to this baseline.

        Only IDs present in positions change. Omitted IDs use baseline XYZ.
        Caller must send all intended differences from the baseline, not merely
        the last incremental mouse movement. No option/library is accepted.
        """
        self.last_fallback = None
        try:
            if (
                not isinstance(delta, dict)
                or set(delta) != {"positions"}
                or not isinstance(delta["positions"], list)
            ):
                raise ValueError("Expected only a positions array.")
            positions = {}
            for row in delta["positions"]:
                if not isinstance(row, dict) or set(row) != {"object", "xyz"}:
                    raise ValueError("Expected object and xyz only.")
                index, xyz = row["object"], row["xyz"]
                if type(index) is not int or index not in self.by_id or index in positions:
                    raise ValueError("Unknown or duplicate object ID.")
                if (
                    not isinstance(xyz, list)
                    or len(xyz) != 3
                    or any(type(x) not in (int, float) or not np.isfinite(x) for x in xyz)
                ):
                    raise ValueError("XYZ must contain three finite numbers.")
                positions[index] = [float(x) for x in xyz]
            # Sparse input changes XYZ only. It need not rebuild an archival
            # source string or object records that the resolver never reads.
            return self._patch_positions(positions, self.request["options"])
        except Exception as error:
            self.last_fallback = str(error)
            return None

    def patch(self, current):
        self.last_fallback = None
        if not live_translation_request_compatible(self.request, current):
            self.last_fallback = "The edit changes more than finite NSOP XYZ placement."
            return None
        return self._patch_prevalidated(current)

    def _patch_prevalidated(self, current):
        # Full request callers already passed the complete static gate.
        try:
            positions = {}
            for raw, (_, position_slot) in zip(current["design"]["objects"], self.raw_slots):
                values = raw["raw"][position_slot].split()[1:4]
                positions[raw["index"]] = [nsc_number(x) for x in values]
            return self._patch_positions(positions, current["options"])
        except Exception as error:
            self.last_fallback = str(error)
            return None

    def _patch_positions(self, positions, options):
        if any(options.get("beam", {}).get("extraPlanes", [])):
            raise ValueError("Exact entrance planes require complete geometry preparation.")
        # Both entry points prove that local tilts, references, units and all
        # physics inputs equal this immutable baseline. Only local XYZ varies.
        try:
            origins = {0: np.zeros(3)}
            objects, moved = [], []
            for old, (index, reference, baseline_xyz, R0) in zip(
                self.objects, self.placement_frames
            ):
                p = np.asarray(positions.get(index, baseline_xyz), dtype=float)
                origin0 = origins[reference]
                # Preserve the production operation order; do not turn this
                # into a world-delta addition or propagate previous results.
                expression = self.expression_frames.get(index)
                if expression is None:
                    origin = origin0 + R0 @ (p * self.placement_scale)
                else:
                    baseline_origin, baseline_position = expression
                    delta = (p - baseline_position) * self.placement_scale
                    origin = baseline_origin if np.all(delta == 0) else baseline_origin + delta
                origins[index] = origin
                obj = dict(old, origin=origin)
                objects.append(obj)
                if not np.array_equal(old["origin"].view(np.uint64), origin.view(np.uint64)):
                    moved.append(index)
            by_id = {o["index"]: o for o in objects}
            primitives = []
            for (
                ordinal,
                owner,
                offset,
                local_rotation,
                old_origin,
                expected_R,
            ) in self.primitive_frames:
                o = by_id[owner]
                if owner not in moved:
                    primitives.append(
                        {"id": ordinal, "object": owner, "origin": old_origin.tolist()}
                    )
                    continue
                # The unchanged object R is guaranteed by eligibility. Reuse its exact
                # matrix-product offset and the baseline component R. Pinned
                # CoordinateSystem without reference_cs returns XYZ unchanged;
                # constructor validates this equality before enabling caching.
                origin = o["origin"] + offset
                primitives.append(
                    {"id": ordinal, "object": owner, "origin": np.asarray(origin).tolist()}
                )
            # Headless 0.14.0: a move that puts a detector on a traced surface
            # is not patched; the full preparation that follows rejects it.
            # December 2026 bug hunt: likewise a move into the plane of another
            # detector or of a source's emitting area.
            conflicts = nsc_detector_conflicts(
                [
                    (owner, name, np.asarray(row["origin"], dtype=float), R, geometry)
                    for row, (_, owner, _, _, _, R), (name, geometry) in zip(
                        primitives, self.primitive_frames, self.conflict_geometry
                    )
                ],
                nsc_conflict_detectors(objects),
                sources=nsc_conflict_sources(objects),
            )
            if conflicts:
                raise ValueError(nsc_detector_conflict_message(conflicts))
            solids = []
            for owner, expected_R in self.solid_frames:
                o = by_id[owner]
                if not np.array_equal(o["R"].view(np.uint64), expected_R.view(np.uint64)):
                    raise ValueError("Solid rotation changed; full preparation required.")
                solids.append({"id": owner, "origin": o["origin"].tolist()})
            detectors = []
            for owner, expected_R in self.detector_frames:
                o = by_id[owner]
                # nsc_cs passes detector XYZ directly through unchanged.
                detectors.append({"id": owner, "origin": o["origin"].tolist()})
            # Native full export uses the resolved object frames for sources.
            sources = [{"id": i, "origin": by_id[i]["origin"].tolist()} for i in self.source_ids]
            geometry = []
            for o in objects:
                if o["index"] not in moved:
                    geometry.append(self.geometry_rows[o["index"]])
                else:
                    wire, landmarks = self.geometry_offsets[o["index"]]
                    # Identical final additions and safe() calls, using exact
                    # immutable products generated by the original functions.
                    references = [
                        {
                            "label": r["label"],
                            "point": safe(
                                o["origin"] if r["point"] is None else o["origin"] + r["point"]
                            ),
                        }
                        for r in landmarks
                    ]
                    lines = [safe(offset + o["origin"]) for offset in wire]
                    geometry.append(
                        {
                            "object": o["index"],
                            "type": o["type"],
                            "comment": o["comment"],
                            "origin": safe(o["origin"]),
                            "rotation": safe(o["R"]),
                            "references": references,
                            "lines": lines,
                        }
                    )
            audit = dict(self.audit, geometry=geometry)
            beam = nsc_beam_collector(
                audit, dict(options, beam=dict(options.get("beam", {}), enabled=True))
            )
            result = {
                "kind": "translation-v1",
                "movedObjects": moved,
                "primitives": primitives,
                "solids": solids,
                "sources": sources,
                "detectors": detectors,
                "beam": {
                    "axis": beam.axis,
                    "enabled": bool(options.get("beam", {}).get("enabled", False)),
                    "planes": [c.planes.tolist() for c in beam.legs.collectors],
                },
                "audit": audit,
            }
            # Caller serializes once with allow_nan=False before native mutation.
            if any(
                not np.isfinite(row["origin"]).all()
                for key in ("primitives", "solids", "sources", "detectors")
                for row in result[key]
            ):
                raise ValueError("Nonfinite resolved placement.")
            return result
        except Exception as error:
            self.last_fallback = str(error)
            return None
