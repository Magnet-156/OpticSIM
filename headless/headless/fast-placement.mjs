// Fast audited JS translation-only placement patch for NSC scenes.
// Mirrors public/engine/live-placement.py's static compatibility gate and
// finite NSOP XYZ translation math in-process, avoiding a Python IPC round-trip.
// Fails closed (returns {fallback: true}) on any complex case (parent references,
// placement expressions, GRINs, beam enabled, full detail, or detector within
// safety margin of any face/detector/source plane) so Python runs the full check.

const SCALE = {MM: 1.0, CM: 10.0, M: 1000.0, IN: 25.4, INCH: 25.4};

function sameFloat(a, b) {
  return Object.is(a, b);
}

function definedKeys(obj) {
  const keys = Object.keys(obj);
  const out = [];
  for (let i = 0; i < keys.length; i++) {
    if (obj[keys[i]] !== undefined) out.push(keys[i]);
  }
  return out;
}

function deepEqual(a, b) {
  if (a === b) return typeof a === 'number' ? sameFloat(a, b) : true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  if (typeof a === 'object') {
    const ka = definedKeys(a);
    const kb = definedKeys(b);
    if (ka.length !== kb.length) return false;
    for (let i = 0; i < ka.length; i++) {
      const k = ka[i];
      if (!Object.prototype.hasOwnProperty.call(b, k) || b[k] === undefined || !deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

function parseNscNumber(token) {
  const v = Number(token);
  if (!Number.isFinite(v)) return NaN;
  return v;
}

function nsopLinePair(oldLine, newLine) {
  if (oldLine === newLine) return true;
  const a = oldLine.trim().split(/\s+/);
  const b = newLine.trim().split(/\s+/);
  if (!a[0] || !b[0] || a[0] !== 'NSOP' || b[0] !== 'NSOP' || a.length < 7 || a.length !== b.length) {
    return false;
  }
  for (let i = 7; i < a.length; i++) if (a[i] !== b[i]) return false;
  for (let i = 1; i < 7; i++) {
    const av = parseNscNumber(a[i]);
    const bv = parseNscNumber(b[i]);
    if (!Number.isFinite(av) || !Number.isFinite(bv)) return false;
    if (i >= 4 && !sameFloat(av, bv)) return false;
  }
  return true;
}

function nsopLinesPair(oldLines, newLines) {
  if (oldLines.length !== newLines.length) return false;
  for (let i = 0; i < oldLines.length; i++) {
    if (!nsopLinePair(oldLines[i], newLines[i])) return false;
  }
  return true;
}

function splitLinesKeepEnds(text) {
  if (!text) return [];
  return text.match(/[^\r\n]*(?:\r\n|\n|\r|$)/g).filter(s => s.length > 0);
}

function validPlacementInventory(d) {
  const text = d?.source?.text ?? '';
  const textRows = [];
  for (const line of text.split(/\r\n|\n|\r/)) {
    const parts = line.trim().split(/\s+/);
    if (parts[0] === 'NSOP') textRows.push(parts.slice(1));
  }
  const objects = d?.objects ?? [];
  if (textRows.length !== objects.length) return false;
  for (let i = 0; i < objects.length; i++) {
    const raw = objects[i].raw ?? [];
    const rows = [];
    for (const line of raw) {
      const parts = line.trim().split(/\s+/);
      if (parts[0] === 'NSOP') rows.push(parts.slice(1));
    }
    if (rows.length !== 1) return false;
    const r = rows[0];
    const t = textRows[i];
    if (r.length !== t.length) return false;
    for (let j = 0; j < r.length; j++) if (r[j] !== t[j]) return false;
  }
  return true;
}

/** Exact port of live_translation_request_compatible(previous, current). */
export function isTranslationCompatible(previous, current) {
  if (!current || typeof current !== 'object') return false;
  if (current.options?.beam?.extraPlanes?.length) return false;
  const pk = definedKeys(previous);
  const ck = definedKeys(current);
  if (pk.length !== ck.length) return false;
  for (const k of pk) {
    if (current[k] === undefined) return false;
    if (k !== 'design' && !deepEqual(previous[k], current[k])) return false;
  }
  const a = previous.design;
  const b = current.design;
  if (!a || !b || a.mode !== 'NSC' || b.mode !== 'NSC') return false;
  const excluded = new Set(['source', 'objects', 'originalSource']);
  const ak = definedKeys(a).filter(k => !excluded.has(k));
  const bk = definedKeys(b).filter(k => !excluded.has(k));
  if (ak.length !== bk.length) return false;
  for (const k of ak) {
    if (b[k] === undefined || !deepEqual(a[k], b[k])) return false;
  }
  const hasOrigA = a.originalSource !== undefined;
  const hasOrigB = b.originalSource !== undefined;
  const orig = hasOrigA ? a.originalSource : a.source;
  if (hasOrigB && !deepEqual(b.originalSource, orig)) {
    return false;
  }
  if (hasOrigA && !hasOrigB) {
    return false;
  }
  const sa = a.source ?? {};
  const sb = b.source ?? {};
  const sak = definedKeys(sa).filter(k => k !== 'text');
  const sbk = definedKeys(sb).filter(k => k !== 'text');
  if (sak.length !== sbk.length) return false;
  for (const k of sak) {
    if (sb[k] === undefined || !deepEqual(sa[k], sb[k])) return false;
  }
  if (!nsopLinesPair(splitLinesKeepEnds(sa.text ?? ''), splitLinesKeepEnds(sb.text ?? ''))) {
    return false;
  }
  const ao = a.objects ?? [];
  const bo = b.objects ?? [];
  if (ao.length !== bo.length) return false;
  for (let i = 0; i < ao.length; i++) {
    const x = ao[i];
    const y = bo[i];
    const xk = definedKeys(x).filter(k => k !== 'raw');
    const yk = definedKeys(y).filter(k => k !== 'raw');
    if (xk.length !== yk.length) return false;
    for (const k of xk) {
      if (y[k] === undefined || !deepEqual(x[k], y[k])) return false;
    }
    if (!nsopLinesPair(x.raw ?? [], y.raw ?? [])) return false;
  }
  return validPlacementInventory(a) && validPlacementInventory(b);
}

/** Build immutable baseline cache from a successful Python export_native_scene.
 * Returns null if the scene has parent-referenced objects, placement expressions,
 * GRINs, or unrecognized structure (caller falls back to Python live-placement.py). */
export function buildFastPlacementCache(payload, scene) {
  try {
    const d = payload.design;
    if (!d || d.mode !== 'NSC') return null;
    if (d.placementExpressions && Object.keys(d.placementExpressions).length > 0) return null;
    if (scene.audit?.issues?.length) return null;
    const scale = SCALE[(d.units ?? 'MM').toUpperCase()];
    if (!scale) return null;
    if (!validPlacementInventory(d)) return null;
    if ((scene.solids ?? []).some(s => s.kind === 'Grin9')) return null;

    const objects = d.objects ?? [];
    const baseOrigins = new Map();
    const frames = new Map([[0, {origin: [0, 0, 0], R: [[1, 0, 0], [0, 1, 0], [0, 0, 1]]}]]);
    const sceneR = new Map();
    for (const s of scene.solids ?? []) sceneR.set(s.id, s.R);
    for (const s of scene.sources ?? []) sceneR.set(s.object, s.R);
    for (const det of scene.detectors ?? []) sceneR.set(det.object, det.R);
    const nsopSlots = [];
    for (const raw of objects) {
      let nsoh = null;
      let nsopIdx = -1;
      for (let i = 0; i < (raw.raw?.length ?? 0); i++) {
        const parts = raw.raw[i].trim().split(/\s+/);
        if (parts[0] === 'NSOH') nsoh = parts.slice(1);
        else if (parts[0] === 'NSOP') nsopIdx = i;
      }
      if (!nsoh || nsopIdx < 0 || nsoh.length < 3) return null;
      let ref = Number(nsoh[1]);
      if (!Number.isInteger(ref)) return null;
      ref = ref < 0 ? raw.index + ref : ref;
      if (!frames.has(ref) || ref >= raw.index) return null;
      const posParts = raw.raw[nsopIdx].trim().split(/\s+/);
      if (posParts.length < 7) return null;
      const x = parseNscNumber(posParts[1]);
      const y = parseNscNumber(posParts[2]);
      const z = parseNscNumber(posParts[3]);
      const tx = parseNscNumber(posParts[4]);
      const ty = parseNscNumber(posParts[5]);
      const tz = parseNscNumber(posParts[6]);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) ||
          !Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(tz)) return null;
      const parent = frames.get(ref);
      const R0 = parent.R;
      const lx = x * scale, ly = y * scale, lz = z * scale;
      const origin = [
        parent.origin[0] + R0[0][0] * lx + R0[0][1] * ly + R0[0][2] * lz,
        parent.origin[1] + R0[1][0] * lx + R0[1][1] * ly + R0[1][2] * lz,
        parent.origin[2] + R0[2][0] * lx + R0[2][1] * ly + R0[2][2] * lz,
      ];
      // Resolve this object's world rotation R for any children referencing it:
      // use sceneR if present, or parent.R if local tilt is (0,0,0), else fall back.
      let myR = sceneR.get(raw.index);
      if (!myR) {
        if (tx === 0 && ty === 0 && tz === 0) myR = R0;
        else myR = null;
      }
      baseOrigins.set(raw.index, origin);
      if (myR) frames.set(raw.index, {origin, R: myR});
      nsopSlots.push({index: raw.index, ref, nsopIdx, R0});
    }

    // Verify every primitive, solid, source, detector maps cleanly to an object ID.
    // Note: in export_native_scene, primitive.volume is the object ID for solids,
    // and -1 for non-volume surfaces (baffles, thin mirrors). If any primitive has
    // volume < 0, we can't safely map its owner without live_object_id -> fall back!
    const primOwners = [];
    for (const p of scene.primitives ?? []) {
      if (p.volume < 0 || !baseOrigins.has(p.volume)) return null;
      const bo = baseOrigins.get(p.volume);
      primOwners.push({
        id: p.id,
        owner: p.volume,
        kind: p.kind,
        offset: [p.origin[0] - bo[0], p.origin[1] - bo[1], p.origin[2] - bo[2]],
        R: p.R,
        sag: p.sag,
      });
    }
    const solidOwners = [];
    for (const s of scene.solids ?? []) {
      if (!baseOrigins.has(s.id)) return null;
      const bo = baseOrigins.get(s.id);
      // Verify solid origin equals object origin
      if (s.origin[0] !== bo[0] || s.origin[1] !== bo[1] || s.origin[2] !== bo[2]) return null;
      solidOwners.push({id: s.id});
    }
    const sourceOwners = [];
    for (const src of scene.sources ?? []) {
      if (!baseOrigins.has(src.object)) return null;
      const bo = baseOrigins.get(src.object);
      if (src.origin[0] !== bo[0] || src.origin[1] !== bo[1] || src.origin[2] !== bo[2]) return null;
      sourceOwners.push({id: src.object, R: src.R});
    }
    const detectorOwners = [];
    for (const det of scene.detectors ?? []) {
      if (!baseOrigins.has(det.object)) return null;
      const bo = baseOrigins.get(det.object);
      if (det.origin[0] !== bo[0] || det.origin[1] !== bo[1] || det.origin[2] !== bo[2]) return null;
      detectorOwners.push({id: det.object, R: det.R});
    }

    return {
      request: payload,
      scale,
      baseOrigins,
      nsopSlots,
      primOwners,
      solidOwners,
      sourceOwners,
      detectorOwners,
      beamAxis: scene.beam.axis,
      beamPlanes: scene.beam.planes,
      audit: scene.audit,
    };
  } catch {
    return null;
  }
}

function planeNormal(R) {
  return [R[0][2], R[1][2], R[2][2]];
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/** Attempt to produce a native translation-v1 patch in JS.
 * Returns:
 *   {status: 'patched', patchJson, audit}
 *   {status: 'incompatible', reason}  -> guaranteed incompatible, skip Python placement!
 *   {status: 'fallback'}              -> delegate to Python live-placement.py
 */
export function tryFastPlacementPatch(cache, currentPayload, {beamEnabled, detail}) {
  if (!cache) return {status: 'fallback'};
  // Check static compatibility first — if incompatible (e.g. radius or tilt edit),
  // we immediately know Python live-placement.py would return the exact same fallback message!
  if (!isTranslationCompatible(cache.request, currentPayload)) {
    return {status: 'incompatible', reason: 'The edit changes more than finite NSOP XYZ placement.'};
  }
  // For beamEnabled or full output (which exposes updated audit.geometry lines),
  // delegate to Python so beam planes and display wireframes stay exact.
  if (beamEnabled || detail === 'full') return {status: 'fallback'};

  const objects = currentPayload.design.objects;
  const newOrigins = new Map([[0, [0, 0, 0]]]);
  for (let i = 0; i < cache.nsopSlots.length; i++) {
    const {index, ref, nsopIdx, R0} = cache.nsopSlots[i];
    const parts = objects[i].raw[nsopIdx].trim().split(/\s+/);
    const x = parseNscNumber(parts[1]);
    const y = parseNscNumber(parts[2]);
    const z = parseNscNumber(parts[3]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return {status: 'fallback'};
    const p0 = newOrigins.get(ref);
    if (!p0) return {status: 'fallback'};
    const lx = x * cache.scale, ly = y * cache.scale, lz = z * cache.scale;
    newOrigins.set(index, [
      p0[0] + R0[0][0] * lx + R0[0][1] * ly + R0[0][2] * lz,
      p0[1] + R0[1][0] * lx + R0[1][1] * ly + R0[1][2] * lz,
      p0[2] + R0[2][0] * lx + R0[2][1] * ly + R0[2][2] * lz,
    ]);
  }

  const primitives = cache.primOwners.map(p => {
    const o = newOrigins.get(p.owner);
    return {id: p.id, origin: [o[0] + p.offset[0], o[1] + p.offset[1], o[2] + p.offset[2]]};
  });
  const solids = cache.solidOwners.map(s => ({id: s.id, origin: newOrigins.get(s.id)}));
  const sources = cache.sourceOwners.map(s => ({id: s.id, origin: newOrigins.get(s.id)}));
  const detectors = cache.detectorOwners.map(d => ({id: d.id, origin: newOrigins.get(d.id)}));

  // Conservative detector conflict guard (mirrors nsc_detector_conflicts):
  // If any detector plane lies within 1e-3 mm of any planar surface, flat conic,
  // other detector, or source plane with nearly parallel normal, fall back to Python
  // so nsc_detector_conflicts performs the exact overlap check and rejection!
  const PLANE_TOL = 1e-3;
  for (let di = 0; di < cache.detectorOwners.length; di++) {
    const dn = planeNormal(cache.detectorOwners[di].R);
    const dp = detectors[di].origin;
    const dd = dot3(dn, dp);
    // Check against other detectors
    for (let dj = di + 1; dj < cache.detectorOwners.length; dj++) {
      const on = planeNormal(cache.detectorOwners[dj].R);
      if (Math.abs(dot3(dn, on)) > 0.999999) {
        const dist = Math.abs(dot3(dn, detectors[dj].origin) - dd);
        if (dist < PLANE_TOL) return {status: 'fallback'};
      }
    }
    // Check against sources
    for (let si = 0; si < cache.sourceOwners.length; si++) {
      const sn = planeNormal(cache.sourceOwners[si].R);
      if (Math.abs(dot3(dn, sn)) > 0.999999) {
        const dist = Math.abs(dot3(dn, sources[si].origin) - dd);
        if (dist < PLANE_TOL) return {status: 'fallback'};
      }
    }
    // Check against primitives (planes, flat conics, polygons, etc.)
    for (let pi = 0; pi < cache.primOwners.length; pi++) {
      const pm = cache.primOwners[pi];
      if (pm.kind === 'Polygon') return {status: 'fallback'};
      if (pm.kind === 'Plane' || ((pm.kind === 'Conic' || pm.kind === 'EvenPolynomial') && pm.sag?.c === 0)) {
        const pn = planeNormal(pm.R);
        if (Math.abs(dot3(dn, pn)) > 0.999999) {
          const dist = Math.abs(dot3(dn, primitives[pi].origin) - dd);
          if (dist < PLANE_TOL) return {status: 'fallback'};
        }
      }
    }
  }

  const patchJson = JSON.stringify({
    kind: 'translation-v1',
    primitives,
    solids,
    sources,
    detectors,
    beam: {axis: cache.beamAxis, planes: cache.beamPlanes},
  });

  // Translate baseline audit.geometry in-place from the immutable baseline origins
  // so detail === 'live' (and any subsequent cache reuse) has exact world outlines
  // with zero Python IPC and zero cumulative roundoff.
  let audit = cache.audit;
  if (Array.isArray(cache.audit?.geometry)) {
    let anyMoved = false;
    const geometry = cache.audit.geometry.map(g => {
      const bo = cache.baseOrigins.get(g.object);
      const no = newOrigins.get(g.object);
      if (!bo || !no) return g;
      const dx = no[0] - bo[0];
      const dy = no[1] - bo[1];
      const dz = no[2] - bo[2];
      if (dx === 0 && dy === 0 && dz === 0) return g;
      anyMoved = true;
      return {
        ...g,
        origin: [no[0], no[1], no[2]],
        lines: Array.isArray(g.lines)
          ? g.lines.map(line => line.map(pt => [pt[0] + dx, pt[1] + dy, pt[2] + dz]))
          : g.lines,
        references: Array.isArray(g.references)
          ? g.references.map(r => ({
              ...r,
              point: Array.isArray(r.point) ? [r.point[0] + dx, r.point[1] + dy, r.point[2] + dz] : r.point,
            }))
          : g.references,
      };
    });
    if (anyMoved) audit = {...cache.audit, geometry};
  }

  return {status: 'patched', patchJson, audit};
}
