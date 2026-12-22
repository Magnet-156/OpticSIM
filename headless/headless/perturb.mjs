import {designMode} from '../lib/optics/model.ts';
import {OwbError} from './errors.mjs';

/** Element decentre and tilt for sequential designs, on a copy.
 *
 * An element is a contiguous range of real surfaces [from..to]. Coordinate
 * breaks are inserted around it (frame algebra of bridge.build_design):
 *
 *   CB1   order 0: decentre (dx, dy), then tilt rx(tx) ry(ty) rz(tz); thickness 0
 *         -> the element pivots about its front vertex
 *   from..to      unchanged, except the last surface's thickness becomes 0
 *   CB2a  no transform; thickness -L (L = summed thickness from..to-1)
 *         -> back to the pivot along the tilted axis
 *   CB2b  order 1 with negated values: the exact inverse transform;
 *         thickness L + T (T = original thickness after the element)
 *         -> original axis restored; the next surface is where it was
 *
 * Real surfaces never get a negative thickness (the inherited validator
 * rejects virtual propagation); only coordinate breaks do. The gap after the
 * element lives in CB2b, so it is measured along the system axis: a
 * compensator on that gap moves the next surface along the original axis.
 */
export const COMPONENTS = ['decenter.x', 'decenter.y', 'tilt.x', 'tilt.y', 'tilt.z'];
const TAG = 'owb-element-perturbation';
const fail = message => {
  throw new OwbError('INVALID_EDIT', message);
};

export function elementRange(design, from, to) {
  if (designMode(design) !== 'SEQ')
    fail(
      'Element decentre/tilt applies to sequential designs; move or tilt NSC objects with their position.',
    );
  if (typeof from !== 'string' || typeof to !== 'string') fail('An element needs from and to surface IDs.');
  const a = design.surfaces.findIndex(s => s.id === from),
    b = design.surfaces.findIndex(s => s.id === to);
  if (a < 0 || b < 0) fail(`Unknown element surface ${a < 0 ? from : to}.`);
  if (a < 1 || b > design.surfaces.length - 2 || a > b)
    fail('An element is a range of intermediate surfaces from..to in order (not the object or image).');
  if (design.surfaces.slice(a, b + 1).some(s => s.type === 'COORDBRK'))
    fail('An element range cannot contain a coordinate break.');
  return [a, b];
}

/** Insert one decentre/tilt around [from..to]. offsets: {dx, dy, tx, ty, tz}
 * (design units and degrees). Returns a new design; the input is unchanged. */
export function perturbElement(design, {from, to}, {dx = 0, dy = 0, tx = 0, ty = 0, tz = 0} = {}) {
  const values = [dx, dy, tx, ty, tz];
  if (values.some(v => typeof v !== 'number' || !Number.isFinite(v)))
    fail('Decentre and tilt values must be finite numbers.');
  if ([tx, ty, tz].some(v => Math.abs(v) >= 90)) fail('Element tilts must be smaller than 90 degrees.');
  const copy = structuredClone(design);
  const [a, b] = elementRange(copy, from, to);
  const surfaces = copy.surfaces;
  const L = surfaces.slice(a, b).reduce((sum, s) => sum + s.thickness, 0),
    T = surfaces[b].thickness;
  const key = `${from}..${to}`;
  if (surfaces.some(s => s.id === `${key}~cb1`))
    fail(`Element ${key} already carries a decentre/tilt; change that one instead.`);
  const template = surfaces[b];
  const cb = (id, params, thickness, note) => ({
    ...structuredClone(template),
    id,
    type: 'COORDBRK',
    comment: `${TAG} ${key} ${note}`,
    radius: 0,
    conic: 0,
    thickness,
    material: 'AIR',
    semiDiameter: 0,
    params: [...params, 0, 0],
    stop: false,
    aperture: {type: 'none', min: 0, max: 0, x: 0, y: 0},
    raw: [],
  });
  surfaces[b] = {...surfaces[b], thickness: 0};
  surfaces.splice(
    b + 1,
    0,
    cb(`${key}~cb2a`, [0, 0, 0, 0, 0, 0], -L, 'return to pivot'),
    cb(`${key}~cb2b`, [...values.map(v => (v === 0 ? 0 : -v)), 1], L + T, 'restore axis'),
  );
  surfaces.splice(a, 0, cb(`${key}~cb1`, [dx, dy, tx, ty, tz, 0], 0, 'decentre/tilt'));
  return copy;
}

/** Geometry-equivalent design without inserted element perturbations (tilt
 * and decentre do not change centre or edge thicknesses; clearances of a
 * tilted element to its neighbours are not evaluated). */
export function withoutElementPerturbations(design) {
  if (!design.surfaces.some(s => s.type === 'COORDBRK' && s.comment?.startsWith(TAG))) return design;
  const copy = structuredClone(design),
    out = [];
  for (let i = 0; i < copy.surfaces.length; i++) {
    const s = copy.surfaces[i];
    if (s.type === 'COORDBRK' && s.comment?.startsWith(TAG)) {
      if (s.id.endsWith('~cb2b')) {
        const last = out.findLast(row => row.type !== 'COORDBRK');
        const back = copy.surfaces[i - 1];
        last.thickness = s.thickness + (back?.id.endsWith('~cb2a') ? back.thickness : 0);
      }
      continue;
    }
    out.push(s);
  }
  copy.surfaces = out;
  return copy;
}

/** Map a compensator on the gap after a perturbed element to that element's
 * CB2b thickness (the same gap, measured along the system axis). Returns the
 * mapped variables and the offsets (L) to subtract from reported values. */
export function mapCompensators(design, variables) {
  const offsets = variables.map(() => 0);
  const mapped = variables.map((v, i) => {
    if (v.target !== 'surface' || v.property !== 'thickness') return v;
    const index = design.surfaces.findIndex(s => s.id === v.id);
    const next = design.surfaces[index + 1],
      restore = design.surfaces[index + 2];
    if (!next?.id?.endsWith('~cb2a') || !restore?.id?.endsWith('~cb2b') || !next.comment?.startsWith(TAG))
      return v;
    offsets[i] = -next.thickness; // L
    return {
      ...v,
      id: restore.id,
      min: v.min + offsets[i],
      max: v.max + offsets[i],
      ...(v.step !== undefined ? {step: v.step} : {}),
    };
  });
  return {variables: mapped, offsets};
}

/** 0.18.0: surface irregularity, wedge (tilt), TIR and decentre of one
 * sequential surface, through the Irregular surface (IRREGULA) type (IRREGULA):
 * params = [decentre x, decentre y, tilt about x, tilt about y (degrees),
 * Zs, Za, Zc (design units), theta (degrees)]. A STANDARD surface becomes
 * IRREGULA on the copy; other types are refused. */
export const SURFACE_COMPONENTS = [
  'irregularity',
  'wedge.x',
  'wedge.y',
  'tir.x',
  'tir.y',
  'decenter.x',
  'decenter.y',
];
const LENGTH_SCALE = {MM: 1, CM: 10, M: 1000, IN: 25.4, INCH: 25.4};
/** Index of a surface that can carry irregularity, wedge or decentre. */
export function irregularSurface(design, id, {allowIrregular = false} = {}) {
  if (designMode(design) !== 'SEQ')
    fail('Surface irregularity, wedge and decentre apply to sequential designs.');
  const i = design.surfaces.findIndex(s => s.id === id);
  if (i < 0) fail(`Unknown surface ${id}.`);
  const s = design.surfaces[i];
  if (i === 0 || i === design.surfaces.length - 1)
    fail('Irregularity, wedge and decentre apply to intermediate surfaces, not the object or image.');
  if (!(s.type === 'STANDARD' || (allowIrregular && s.type === 'IRREGULA')))
    fail(
      `Surface ${id} is ${s.type}: irregularity, wedge and decentre apply to STANDARD surfaces (the copy becomes IRREGULA, the Irregular surface (IRREGULA))${allowIrregular ? ' or IRREGULA surfaces' : ''}; the terms of other types would not add to their own shape.`,
    );
  if (!(s.semiDiameter > 0))
    fail(
      `Surface ${id} has no semi-diameter: irregularity terms and TIR are normalised to it. Set a fixed semi-diameter first.`,
    );
  return i;
}
/** Zs = Za = lambda W / 4 for W fringes (half spherical, half astigmatism) at
 * the test wavelength (µm), in design units: the sag change at the edge on
 * the astigmatic axis is lambda W / 2. */
export function fringeTerm(fringes, wavelength, units) {
  return (fringes * wavelength * 1e-3) / LENGTH_SCALE[String(units).toUpperCase()] / 4;
}
/** Tilt (degrees) from a total indicator runout across the full clear diameter. */
export const tirTilt = (tir, semiDiameter) => (Math.atan(tir / (2 * semiDiameter)) * 180) / Math.PI;
/** Set the given IRREGULA parameters of surface id on a copy: {dx, dy, tx, ty, zs, za, zc, angle}. */
export function deviateSurface(design, id, values, options = {}) {
  const copy = structuredClone(design);
  const s = copy.surfaces[irregularSurface(copy, id, options)];
  const slots = ['dx', 'dy', 'tx', 'ty', 'zs', 'za', 'zc', 'angle'];
  for (const [k, v] of Object.entries(values))
    if (!slots.includes(k) || typeof v !== 'number' || !Number.isFinite(v))
      fail(`Surface deviation ${k} must be a finite number.`);
  if (['tx', 'ty'].some(k => Math.abs(values[k] ?? 0) >= 90))
    fail('Surface tilts must be smaller than 90 degrees.');
  s.type = 'IRREGULA';
  s.params = [...(s.params ?? []), ...Array(8).fill(0)].slice(0, 8);
  slots.forEach((k, j) => {
    if (values[k] !== undefined) s.params[j] = values[k];
  });
  return copy;
}
