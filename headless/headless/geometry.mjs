import {designMode} from '../lib/optics/model.ts';
import {fail} from './errors.mjs';
import {withoutElementPerturbations} from './perturb.mjs';

/** Sequential lens geometry in design units, for manufacturability checks.
 *
 * Sag follows the adapter's surface definitions (bridge.build_design):
 *   z(r) = c r^2 / (1 + sqrt(1 - (1+k) c^2 r^2)) + sum_j A_j r^p_j
 * with p_j = 2(j+1) for EVENASPH and p_j = j+1 for ODDASPHE (design units).
 * Edge values are evaluated at the larger semi-diameter of the two bounding
 * surfaces (the image surface is treated as a plane at the lens edge height).
 * Toroidal and biconic surfaces: surfaceSagXY; their edge value is the
 * smallest around the rim. A paraxial (ideal lens) surface is a plane.
 * Systems with mirrors or coordinate breaks are folded or decentred; their
 * axial bookkeeping is not handled here and is rejected explicitly.
 */
export function surfaceSag(surface, r) {
  const c = surface.radius ? 1 / surface.radius : 0,
    k = surface.conic ?? 0;
  const root = 1 - (1 + k) * c * c * r * r;
  if (root < 0) return NaN;
  let z = (c * r * r) / (1 + Math.sqrt(root));
  const params = surface.params ?? [];
  if (surface.type === 'EVENASPH')
    params.forEach((a, j) => {
      z += a * r ** (2 * (j + 1));
    });
  else if (surface.type === 'ODDASPHE')
    params.forEach((a, j) => {
      z += a * r ** (j + 1);
    });
  else if (surface.type === 'PARAXIAL') return 0;
  else if (['TOROIDAL', 'BICONICX', 'IRREGULA'].includes(surface.type)) return surfaceSagXY(surface, 0, r);
  else if (surface.type !== 'STANDARD') return NaN;
  return z;
}

/** Sag at (x, y) in design units. TOROIDAL: the YZ curve (radius,
 * conic, terms a_j y^(2j) in params[j], j >= 1) rotated about an axis parallel
 * to y at the radius of rotation params[0] (0 = a cylinder). BICONICX:
 * (cx x^2 + cy y^2) / (1 + sqrt(1 - (1+kx) cx^2 x^2 - (1+ky) cy^2 y^2)) with the
 * x radius params[0] (0 = flat) and x conic params[1]. Other types are
 * rotationally symmetric: surfaceSag at r = hypot(x, y). */
export function surfaceSagXY(surface, x, y) {
  if (surface.type === 'IRREGULA') return irregularSagXY(surface, x, y);
  const params = surface.params ?? [],
    cy = surface.radius ? 1 / surface.radius : 0,
    ky = surface.conic ?? 0;
  if (surface.type === 'BICONICX') {
    const cx = params[0] ? 1 / params[0] : 0,
      kx = params[1] ?? 0;
    const root = 1 - (1 + kx) * cx * cx * x * x - (1 + ky) * cy * cy * y * y;
    return root < 0 ? NaN : (cx * x * x + cy * y * y) / (1 + Math.sqrt(root));
  }
  if (surface.type === 'TOROIDAL') {
    const root = 1 - (1 + ky) * cy * cy * y * y;
    if (root < 0) return NaN;
    let zy = (cy * y * y) / (1 + Math.sqrt(root));
    for (let j = 1; j < params.length; j++) zy += params[j] * y ** (2 * j);
    const R = params[0];
    if (!R) return zy;
    const inner = (R - zy) ** 2 - x * x;
    return inner < 0 ? NaN : R - Math.sign(R) * Math.sqrt(inner);
  }
  return surfaceSag(surface, Math.hypot(x, y));
}

/** 0.18.0 IRREGULA (Irregular): in its own frame, standard sag + Zs rho^4
 * + Za rho'y^2 + Zc rho^2 rho'y (rho = (x, y) / semiDiameter, rho'y = rho_y
 * cos(theta) - rho_x sin(theta)); the frame is decentred by (params[0],
 * params[1]), then tilted about x by params[2] and about y by params[3]
 * (degrees) around the vertex. Returned: the z of the surface along the line
 * through (x, y) parallel to the nominal axis (Newton iteration). */
function irregularSagXY(surface, x, y) {
  const p = [...(surface.params ?? []), ...Array(8).fill(0)];
  const c = surface.radius ? 1 / surface.radius : 0,
    k = surface.conic ?? 0,
    rmax = surface.semiDiameter;
  const t = (p[7] * Math.PI) / 180;
  const local = (u, v) => {
    const r2 = u * u + v * v;
    const root = 1 - (1 + k) * c * c * r2;
    if (root < 0) return NaN;
    const px = u / rmax,
      py = v / rmax,
      rho2 = px * px + py * py,
      w = py * Math.cos(t) - px * Math.sin(t);
    return (c * r2) / (1 + Math.sqrt(root)) + p[4] * rho2 * rho2 + p[5] * w * w + p[6] * rho2 * w;
  };
  if (!p[2] && !p[3]) return local(x - p[0], y - p[1]);
  const [a, b] = [(p[2] * Math.PI) / 180, (p[3] * Math.PI) / 180];
  // R = Rx(a) Ry(b); local point = R^T (P - T).
  const [ca, sa, cb, sb] = [Math.cos(a), Math.sin(a), Math.cos(b), Math.sin(b)];
  const R = [
    [cb, 0, sb],
    [sa * sb, ca, -sa * cb],
    [-ca * sb, sa, ca * cb],
  ];
  const toLocal = z => {
    const d = [x - p[0], y - p[1], z];
    return [0, 1, 2].map(j => R[0][j] * d[0] + R[1][j] * d[1] + R[2][j] * d[2]);
  };
  const g = z => {
    const q = toLocal(z);
    return q[2] - local(q[0], q[1]);
  };
  let z = 0;
  for (let i = 0; i < 50; i++) {
    const h = 1e-7 * Math.max(1, Math.abs(rmax));
    const gz = g(z),
      slope = (g(z + h) - g(z - h)) / (2 * h);
    if (!Number.isFinite(gz) || !Number.isFinite(slope) || slope === 0) return NaN;
    const step = gz / slope;
    z -= step;
    if (Math.abs(step) < 1e-13 * Math.max(1, Math.abs(z))) break;
  }
  return z;
}

const ANAMORPHIC = new Set(['TOROIDAL', 'BICONICX', 'IRREGULA']);
/** Edge distance between two surfaces at radius h: the smallest around the rim
 * when either is not rotationally symmetric (both are symmetric about the x
 * and y axes, so a quarter turn is enough). */
function edgeGap(t, a, b, h, toImage) {
  const gap = (x, y) => t + (toImage ? 0 : surfaceSagXY(b, x, y)) - surfaceSagXY(a, x, y);
  if (!ANAMORPHIC.has(a.type) && !(ANAMORPHIC.has(b.type) && !toImage))
    return t + (toImage ? 0 : surfaceSag(b, h)) - surfaceSag(a, h);
  let min = Infinity;
  // An irregular surface has no mirror symmetry: the whole rim (0.18.0).
  const last = [a.type, b.type].includes('IRREGULA') ? 359 : 90;
  for (let k = 0; k <= last; k++) {
    const g = gap(h * Math.cos((k * Math.PI) / 180), h * Math.sin((k * Math.PI) / 180));
    if (!Number.isFinite(g)) return NaN;
    min = Math.min(min, g);
  }
  return min;
}

const isAir = material => ['', 'AIR'].includes(String(material ?? '').toUpperCase());

export function sequentialGeometry(input) {
  // Inserted element decentre/tilt coordinate breaks do not change centre or
  // edge thicknesses; evaluate the equivalent unperturbed layout.
  const design = designMode(input) === 'SEQ' ? withoutElementPerturbations(input) : input;
  if (designMode(design) !== 'SEQ')
    fail(
      'CONSTRAINT_UNSUPPORTED',
      'Lens geometry checks apply to sequential designs. NSC object overlap is checked by the engine audit only where implemented.',
    );
  const surfaces = design.surfaces,
    last = surfaces.length - 1;
  const unsupported = surfaces.find(
    (s, i) => i > 0 && (s.type === 'COORDBRK' || String(s.material).toUpperCase() === 'MIRROR'),
  );
  if (unsupported)
    return {
      supported: false,
      units: design.units,
      reason: `Surface ${unsupported.id} (${unsupported.type === 'COORDBRK' ? 'coordinate break' : 'mirror'}) folds or decentres the axis; centre/edge thickness bookkeeping is only implemented for unfolded refractive systems.`,
    };
  const gaps = [],
    elements = [];
  for (let i = 1; i < last; i++) {
    const a = surfaces[i],
      b = surfaces[i + 1];
    const t = a.thickness;
    if (typeof t !== 'number')
      return {supported: false, units: design.units, reason: `Surface ${a.id} has a non-numeric thickness.`};
    const toImage = i + 1 === last;
    const height = toImage ? a.semiDiameter : Math.max(a.semiDiameter, b.semiDiameter);
    const edge = height > 0 ? edgeGap(t, a, b, height, toImage) : null;
    const row = {
      from: a.id,
      to: b.id,
      material: isAir(a.material) ? 'AIR' : a.material,
      centre: t,
      edge,
      edgeHeight: height > 0 ? height : null,
      toImage,
    };
    (isAir(a.material) ? gaps : elements).push(row);
  }
  const totalTrack = surfaces.slice(1, last).reduce((sum, s) => sum + s.thickness, 0);
  return {
    supported: true,
    units: design.units,
    elements,
    gaps,
    totalTrack,
    convention:
      'Design length units. Edge values use the larger semi-diameter of the bounding surfaces; NaN/null edge means a surface does not reach that height or no semi-diameter is set.',
  };
}

export const GEOMETRY_KEYS = [
  'minCenterThickness',
  'minEdgeThickness',
  'minAirGap',
  'minEdgeAirGap',
  'maxTotalTrack',
];
// Paraxial first-order limits [min, max], checked against the engine's values
// (primary wavelength; efl and bfl in mm, fNumber = |efl| / EPD).
export const FIRST_ORDER_KEYS = ['efl', 'bfl', 'fNumber'];
// NSC layout limits, checked on the engine's object outlines and the mounts:
// maxEnvelope [x, y, z] in mm (null: no limit on that axis), and
// noNewOverlaps: no solid or mount may intersect one it did not intersect in
// the baseline.
export const LAYOUT_KEYS = ['maxEnvelope', 'noNewOverlaps'];
export const CONSTRAINT_KEYS = [...GEOMETRY_KEYS, ...FIRST_ORDER_KEYS, ...LAYOUT_KEYS];

export function normalizeConstraints(design, constraints) {
  if (constraints === undefined) return null;
  if (!constraints || typeof constraints !== 'object' || Array.isArray(constraints))
    fail('INVALID_SEARCH', 'constraints must be an object.');
  for (const key of Object.keys(constraints))
    if (!CONSTRAINT_KEYS.includes(key))
      fail('INVALID_SEARCH', `Unknown constraint ${key}. Supported: ${CONSTRAINT_KEYS.join(', ')}.`);
  for (const [key, value] of Object.entries(constraints)) {
    if (FIRST_ORDER_KEYS.includes(key)) {
      if (
        !Array.isArray(value) ||
        value.length !== 2 ||
        value.some(v => typeof v !== 'number' || !Number.isFinite(v)) ||
        value[0] > value[1]
      )
        fail('INVALID_SEARCH', `${key} must be [min, max]${key === 'fNumber' ? '' : ' in mm'}.`);
      if (designMode(design) !== 'SEQ')
        fail('CONSTRAINT_UNSUPPORTED', 'First-order limits apply to sequential designs.');
      if (key === 'fNumber' && design.aperture.type !== 'EPD')
        fail('CONSTRAINT_UNSUPPORTED', 'fNumber limits need an entrance-pupil-diameter (EPD) aperture.');
      continue;
    }
    if (LAYOUT_KEYS.includes(key)) {
      if (
        key === 'maxEnvelope' &&
        (!Array.isArray(value) ||
          value.length !== 3 ||
          value.some(v => v !== null && !(typeof v === 'number' && Number.isFinite(v) && v > 0)))
      )
        fail(
          'INVALID_SEARCH',
          'maxEnvelope must be [x, y, z] in mm: positive numbers, or null for no limit on that axis.',
        );
      if (key === 'noNewOverlaps' && typeof value !== 'boolean')
        fail('INVALID_SEARCH', 'noNewOverlaps must be a boolean.');
      if (designMode(design) !== 'NSC')
        fail(
          'CONSTRAINT_UNSUPPORTED',
          `${key} applies to non-sequential designs; use the geometry constraints for sequential designs.`,
        );
      continue;
    }
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value < 0 ||
      (key === 'maxTotalTrack' && value <= 0)
    )
      fail(
        'INVALID_SEARCH',
        `${key} must be a finite ${key === 'maxTotalTrack' ? 'positive' : 'nonnegative'} length in design units.`,
      );
  }
  if (Object.keys(constraints).some(key => GEOMETRY_KEYS.includes(key))) {
    const geometry = sequentialGeometry(design);
    if (!geometry.supported) fail('CONSTRAINT_UNSUPPORTED', geometry.reason);
  }
  return {...constraints};
}

/** First-order limits violated by engine values {efl, bfl, fNumber}. */
export function firstOrderViolations(firstOrder, constraints) {
  if (!constraints) return [];
  const out = [];
  for (const key of FIRST_ORDER_KEYS) {
    if (constraints[key] === undefined) continue;
    const [min, max] = constraints[key],
      actual = firstOrder?.[key];
    if (typeof actual !== 'number' || !Number.isFinite(actual))
      out.push({
        constraint: key,
        limit: constraints[key],
        actual: null,
        message: `${key} is undefined for this system (decentred, afocal, or no EPD aperture).`,
      });
    else if (actual < min || actual > max)
      out.push({
        constraint: key,
        limit: constraints[key],
        actual,
        message: `${key} ${actual} is outside [${min}, ${max}].`,
      });
  }
  return out;
}

/** Violations of the declared geometry constraints; an empty list means feasible. */
export function constraintViolations(design, constraints) {
  if (!constraints || !Object.keys(constraints).some(key => GEOMETRY_KEYS.includes(key))) return [];
  const geometry = sequentialGeometry(design);
  if (!geometry.supported) return [{constraint: 'geometry', message: geometry.reason}];
  const out = [];
  const below = (constraint, limit, actual, where) => {
    if (!Number.isFinite(actual))
      out.push({
        constraint,
        limit,
        actual: null,
        where,
        message: `${where}: the surface does not reach the edge height or has no semi-diameter.`,
      });
    else if (actual < limit)
      out.push({
        constraint,
        limit,
        actual,
        where,
        message: `${where}: ${actual} < ${limit} ${geometry.units}.`,
      });
  };
  for (const e of geometry.elements) {
    if (constraints.minCenterThickness !== undefined)
      below(
        'minCenterThickness',
        constraints.minCenterThickness,
        e.centre,
        `${e.material} ${e.from}->${e.to} centre`,
      );
    if (constraints.minEdgeThickness !== undefined && !e.toImage)
      below(
        'minEdgeThickness',
        constraints.minEdgeThickness,
        e.edge ?? NaN,
        `${e.material} ${e.from}->${e.to} edge`,
      );
  }
  for (const g of geometry.gaps) {
    if (constraints.minAirGap !== undefined)
      below('minAirGap', constraints.minAirGap, g.centre, `air ${g.from}->${g.to} centre`);
    if (constraints.minEdgeAirGap !== undefined)
      below('minEdgeAirGap', constraints.minEdgeAirGap, g.edge ?? NaN, `air ${g.from}->${g.to} edge`);
  }
  if (constraints.maxTotalTrack !== undefined && !(geometry.totalTrack <= constraints.maxTotalTrack))
    out.push({
      constraint: 'maxTotalTrack',
      limit: constraints.maxTotalTrack,
      actual: geometry.totalTrack,
      where: 'first surface to image',
      message: `Total track ${geometry.totalTrack} > ${constraints.maxTotalTrack} ${geometry.units}.`,
    });
  return out;
}
