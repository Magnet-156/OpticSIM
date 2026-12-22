// Size and possible collisions of an NSC layout, from the engine's own object
// outlines (inspect geometry) and the mounts recorded on part groups. Each
// solid is boxed in its own frame, so tilted parts are not inflated; a mount
// is the tube around its frame's local z axis. Parts of one group (a placed
// part with its mount, a fibre bundle) are not checked against each other.
// The caller decides what an overlap means.
import {componentRecords} from '../lib/optics/component-parts.ts';

const SOLIDS = new Set([
  'NSC_SLEN',
  'NSC_EVAS',
  'NSC_RBLK',
  'NSC_CBLK',
  'NSC_SPHE',
  'NSC_POBJ',
  'NSC_CYLENS',
  'NSC_GRIN9',
]);
const DRAWN = g =>
  !['NSC_NULL', 'NSC_SR2A'].includes(g.type) && Array.isArray(g.lines) && g.lines.some(line => line.length);
const DEPTH = 1e-3; // mm: smaller intersections are contact, not collision

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
// Engine frames: world = origin + R · local, so the columns of R are the local axes.
const axesOf = R => [0, 1, 2].map(j => [R[0][j], R[1][j], R[2][j]]);
const toWorld = (origin, axes, p) =>
  [0, 1, 2].map(k => origin[k] + axes[0][k] * p[0] + axes[1][k] * p[1] + axes[2][k] * p[2]);

/** Mounts recorded on part groups: [{frame, objects, name, mount}]. */
export function mountsOf(design) {
  return componentRecords(design.nscComponents ?? [])
    .filter(part => part.mount)
    .map(part => ({frame: part.objects[0], objects: part.objects, name: part.name, mount: part.mount}));
}

/** Outline polylines of a mount tube in world coordinates (rims, bore and four generators). */
export function mountLines(row, mount, segments = 48) {
  const axes = axesOf(row.rotation),
    ends = [mount.offset, mount.offset + mount.length],
    lines = [];
  for (const radius of [mount.outerDiameter / 2, mount.bore / 2]) {
    for (const z of ends)
      lines.push(
        Array.from({length: segments + 1}, (_, i) => {
          const a = (2 * Math.PI * i) / segments;
          return toWorld(row.origin, axes, [radius * Math.cos(a), radius * Math.sin(a), z]);
        }),
      );
    for (let k = 0; k < 4; k++) {
      const a = (k * Math.PI) / 2,
        c = [radius * Math.cos(a), radius * Math.sin(a)];
      lines.push(ends.map(z => toWorld(row.origin, axes, [...c, z])));
    }
  }
  return lines;
}

/** Whether a polyline passes through a mount's wall (between bore and outer
 * radius, within its length): the squared radius along a segment is a convex
 * quadratic, so its range over the clipped segment decides. */
export function crossesMountWall(points, row, mount) {
  const axes = axesOf(row.rotation),
    local = p => {
      const d = sub(p, row.origin);
      return [dot(d, axes[0]), dot(d, axes[1]), dot(d, axes[2])];
    };
  const z0 = mount.offset,
    z1 = mount.offset + mount.length,
    rb = (mount.bore / 2) ** 2,
    ro = (mount.outerDiameter / 2) ** 2;
  for (let i = 1; i < points.length; i++) {
    const a = local(points[i - 1]),
      b = local(points[i]),
      d = sub(b, a);
    let t0 = 0,
      t1 = 1;
    if (Math.abs(d[2]) < 1e-15) {
      if (a[2] < z0 || a[2] > z1) continue;
    } else {
      const ta = (z0 - a[2]) / d[2],
        tb = (z1 - a[2]) / d[2];
      t0 = Math.max(0, Math.min(ta, tb));
      t1 = Math.min(1, Math.max(ta, tb));
      if (t0 >= t1) continue;
    }
    const r2 = t => (a[0] + t * d[0]) ** 2 + (a[1] + t * d[1]) ** 2;
    const A = d[0] ** 2 + d[1] ** 2,
      vertex = A > 0 ? -(a[0] * d[0] + a[1] * d[1]) / A : t0;
    const lo = Math.min(r2(t0), r2(t1), vertex > t0 && vertex < t1 ? r2(vertex) : Infinity),
      hi = Math.max(r2(t0), r2(t1));
    if (hi > rb * (1 + 1e-9) && lo < ro) return true;
  }
  return false;
}

function objectBox(row) {
  const axes = axesOf(row.rotation),
    lo = [Infinity, Infinity, Infinity],
    hi = [-Infinity, -Infinity, -Infinity];
  for (const p of row.lines.flat()) {
    const d = sub(p, row.origin);
    for (let k = 0; k < 3; k++) {
      const v = dot(d, axes[k]);
      lo[k] = Math.min(lo[k], v);
      hi[k] = Math.max(hi[k], v);
    }
  }
  return {
    axes,
    center: toWorld(
      row.origin,
      axes,
      lo.map((v, k) => (v + hi[k]) / 2),
    ),
    half: lo.map((v, k) => (hi[k] - v) / 2),
  };
}
function mountBox(row, mount) {
  const axes = axesOf(row.rotation),
    r = mount.outerDiameter / 2;
  return {
    axes,
    center: toWorld(row.origin, axes, [0, 0, mount.offset + mount.length / 2]),
    half: [r, r, mount.length / 2],
  };
}
// Separating-axis test for two oriented boxes: the smallest overlap over the
// candidate axes, or 0 when an axis separates them.
function overlapDepth(a, b) {
  const d = sub(b.center, a.center),
    candidates = [...a.axes, ...b.axes];
  for (const u of a.axes)
    for (const v of b.axes) {
      const c = cross(u, v),
        n = Math.hypot(...c);
      if (n > 1e-9) candidates.push(c.map(x => x / n));
    }
  let depth = Infinity;
  for (const axis of candidates) {
    const extent = box => box.half.reduce((sum, h, i) => sum + h * Math.abs(dot(box.axes[i], axis)), 0);
    const overlap = extent(a) + extent(b) - Math.abs(dot(d, axis));
    if (overlap <= 0) return 0;
    depth = Math.min(depth, overlap);
  }
  return depth;
}

/** {envelope, boxOverlaps, mounts?} for inspect geometry rows. */
export function nscEnvelope(geometry, design = {}) {
  const rows = new Map((geometry ?? []).map(g => [g.object, g]));
  const drawn = (geometry ?? []).filter(DRAWN);
  const mounts = mountsOf(design).filter(m => rows.has(m.frame));
  if (!drawn.length && !mounts.length) return {};
  const lo = [Infinity, Infinity, Infinity],
    hi = [-Infinity, -Infinity, -Infinity];
  const extend = (p, pad = [0, 0, 0]) => {
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k], p[k] - pad[k]);
      hi[k] = Math.max(hi[k], p[k] + pad[k]);
    }
  };
  for (const g of drawn) for (const p of g.lines.flat()) extend(p);
  for (const m of mounts) {
    // Exact box of a cylinder: its end centres widened by r·sqrt(1 − a_k²).
    const row = rows.get(m.frame),
      axis = axesOf(row.rotation)[2],
      r = m.mount.outerDiameter / 2;
    const pad = axis.map(a => r * Math.sqrt(Math.max(0, 1 - a * a)));
    for (const z of [m.mount.offset, m.mount.offset + m.mount.length])
      extend(toWorld(row.origin, axesOf(row.rotation), [0, 0, z]), pad);
  }
  const groupOf = new Map();
  for (const part of componentRecords(design.nscComponents ?? []))
    for (const id of part.objects) if (!groupOf.has(id)) groupOf.set(id, part.objects[0]);
  const items = [
    ...drawn
      .filter(g => SOLIDS.has(g.type))
      .map(g => ({object: g.object, name: g.comment ?? '', group: groupOf.get(g.object), box: objectBox(g)})),
    ...mounts.map(m => ({
      mount: m.frame,
      name: `mount of ${m.name}`,
      group: m.frame,
      box: mountBox(rows.get(m.frame), m.mount),
    })),
  ];
  const overlaps = [];
  for (let i = 0; i < items.length; i++)
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i],
        b = items[j];
      if (a.group !== undefined && a.group === b.group) continue;
      const depth = overlapDepth(a.box, b.box);
      if (depth > DEPTH)
        overlaps.push({
          objects: [a, b].filter(x => x.object !== undefined).map(x => x.object),
          mounts: [a, b].filter(x => x.mount !== undefined).map(x => x.mount),
          names: [a.name, b.name],
          depth,
        });
    }
  return {
    envelope: {
      min: lo,
      max: hi,
      size: hi.map((h, k) => h - lo[k]),
      objects: drawn.length,
      mounts: mounts.length,
      note: 'Box around every drawn object (sources and null frames excluded; lenses at their clear aperture) and every recorded mount.',
    },
    boxOverlaps: overlaps,
    ...(overlaps.length
      ? {
          boxOverlapsNote:
            'Boxes of two solids or mounts, each aligned with its own part, intersect by more than 1 µm. Parts of one group (a placed part and its mount, a fibre bundle) are not compared. Expected for cemented or nested parts outside a group; otherwise the parts may collide, which the engine can reject or report as unresolved rays.',
        }
      : {}),
  };
}

/** CSV table of every object and mount in global coordinates (mm), for CAD:
 * origin (lens objects: front vertex; mounts: front face centre), the local z
 * and x axes as unit vectors, and the main dimensions. */
export function placementTable(design, geometry, description) {
  const rows = new Map(geometry.map(g => [g.object, g]));
  const groupOf = new Map();
  for (const part of design.nscComponents ?? [])
    for (const id of part.objects) if (!groupOf.has(id)) groupOf.set(id, part.name);
  const quote = v => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const num = v => String(+v.toPrecision(10));
  const scale = {MM: 1, CM: 10, M: 1000, IN: 25.4, INCH: 25.4}[String(design.units).toUpperCase()] ?? 1;
  const lines = [
    [
      'kind',
      'id',
      'name',
      'type',
      'material',
      'group',
      'x',
      'y',
      'z',
      'z_axis_x',
      'z_axis_y',
      'z_axis_z',
      'x_axis_x',
      'x_axis_y',
      'x_axis_z',
      'dimensions_mm',
    ].join(','),
  ];
  const frame = (origin, axes) => [...origin, ...axes[2], ...axes[0]].map(num);
  for (const o of description.objects) {
    const row = rows.get(o.id);
    if (!row) continue;
    const dims = o.parameters
      .filter(p => p.units === 'design length units')
      .map(p => `${p.name}=${num(p.value * scale)}`)
      .join('; ');
    lines.push(
      [
        'object',
        o.id,
        o.name ?? '',
        o.type,
        o.material ?? '',
        groupOf.get(o.id) ?? '',
        ...frame(row.origin, axesOf(row.rotation)),
        dims,
      ]
        .map(quote)
        .join(','),
    );
  }
  for (const m of mountsOf(design)) {
    const row = rows.get(m.frame);
    if (!row) continue;
    const axes = axesOf(row.rotation),
      front = toWorld(row.origin, axes, [0, 0, m.mount.offset]);
    lines.push(
      [
        'mount',
        m.frame,
        `mount of ${m.name}`,
        'MOUNT',
        '',
        m.name,
        ...frame(front, axes),
        `outer diameter=${num(m.mount.outerDiameter)}; bore=${num(m.mount.bore)}; length=${num(m.mount.length)}`,
      ]
        .map(quote)
        .join(','),
    );
  }
  return lines.join('\n') + '\n';
}
