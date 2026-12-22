import {designMode, unitScale} from '../lib/optics/model.ts';
import {patchDesign} from './design.mjs';
import {OwbError} from './errors.mjs';

/** Paraxial solves applied to every candidate design of a search, as in a
 * lens-design program's solve column:
 *   {type: 'efl', surface, value}      curvature of `surface` set so that the
 *                                      system focal length equals value;
 *   {type: 'fNumber', surface, value}  the same with value = f-number x EPD;
 *   {type: 'focus', surface, offset}   thickness of `surface` set so that the
 *                                      paraxial marginal ray crosses the axis
 *                                      at the next surface (+ offset).
 * Solves are applied in surface order whatever their order in the list, and
 * on one surface the curvature solve before the focus solve: a focus solve
 * needs every curvature up to its own surface.
 * Each is solved in closed form with a y-nu trace at the primary wavelength,
 * using refractive indices from the engine. Solve values are lengths in the
 * design's units, like the prescription they act on. The engine's own
 * paraxial EFL (always mm) is checked against every efl/fNumber target, so a
 * model mismatch rejects the candidate instead of passing silently. */
const fail = message => {
  throw new OwbError('INVALID_SEARCH', message);
};
const finite = value => typeof value === 'number' && Number.isFinite(value);
const isAir = m => ['', 'AIR'].includes(String(m ?? '').toUpperCase());
const isMirror = m => String(m ?? '').toUpperCase() === 'MIRROR';

/** Paraxial curvature. Aspheric terms of order 4 and higher do not change it;
 * linear/quadratic aspheric terms are refused, as the engine refuses them. */
function paraxialCurvature(s) {
  const c = s.radius ? 1 / s.radius : 0;
  if ((s.type === 'EVENASPH' && s.params?.[0]) || (s.type === 'ODDASPHE' && (s.params?.[0] || s.params?.[1])))
    fail(
      `Surface ${s.id} has a linear or quadratic aspheric term; the engine does not trace these, so it cannot carry a paraxial solve either.`,
    );
  // Toroidal and biconic surfaces: the y section (the radius); the x section is
  // not part of the solves (0.17.0). The toroidal y^2 term is refused by validation.
  // Irregular surfaces (0.18.0): the base curvature; decentre, tilt and the
  // irregular terms are not part of the paraxial solves.
  if (['STANDARD', 'COORDBRK', 'EVENASPH', 'ODDASPHE', 'TOROIDAL', 'BICONICX', 'IRREGULA'].includes(s.type))
    return c;
  fail(`Surface ${s.id} (${s.type}) is not supported by paraxial solves.`);
}

/** Paraxial power of surface s between reduced indices nBefore and nAfter. An
 * ideal lens (PARAXIAL, in air by validation) has power 1/f; after an odd
 * number of mirrors its sign convention is not modelled and it is refused. */
function power(s, nBefore, nAfter) {
  if (s.type !== 'PARAXIAL') return (nAfter - nBefore) * paraxialCurvature(s);
  if (!(nBefore > 0 && nAfter > 0))
    fail(`Ideal lens ${s.id} follows an odd number of mirrors; paraxial solves do not model that case.`);
  return 1 / s.params[0];
}

/** Signed medium indices after each surface (negative between mirrors). */
function media(design, index) {
  const out = [];
  let sign = 1,
    n = index(design.surfaces[0].material);
  out.push(n);
  for (let i = 1; i < design.surfaces.length; i++) {
    const s = design.surfaces[i];
    if (s.type === 'COORDBRK') {
      if ((s.params ?? []).slice(0, 5).some(v => v))
        fail(`Coordinate break ${s.id} decentres or tilts the axis; paraxial solves need a centred system.`);
      out.push(n);
      continue;
    }
    if (isMirror(s.material)) {
      sign = -sign;
      n = -n;
      out.push(n);
      continue;
    }
    n = sign * index(s.material);
    out.push(n);
  }
  return out;
}

/** Trace (y, nu) from just after surface `from` through the rest of the system. */
function traceFrom(design, n, from, y, nu, until = design.surfaces.length - 1) {
  for (let i = from; i < until; i++) {
    const t = design.surfaces[i].thickness;
    if (!finite(t)) fail(`Surface ${design.surfaces[i].id} has a non-numeric thickness.`);
    y += (t * nu) / n[i];
    const s = design.surfaces[i + 1];
    if (i + 1 < until) nu -= y * power(s, n[i], n[i + 1]);
  }
  return {y, nu};
}

/** Paraxial focal length (image space, primary wavelength) from a y-nu trace. */
export function paraxialEfl(design, index) {
  const n = media(design, index);
  // Collimated input ray of unit height at surface 1.
  const last = design.surfaces.length - 1;
  let y = 1,
    nu = 0;
  for (let i = 1; i < last; i++) {
    nu -= y * power(design.surfaces[i], n[i - 1], n[i]);
    if (i + 1 < last) y += (design.surfaces[i].thickness * nu) / n[i];
  }
  // f' = -n' y_1 / (n' u'), with n' the (signed) image-space index.
  return -n[last - 1] / nu;
}

function normalize(design, solves) {
  if (solves === undefined) return [];
  if (designMode(design) !== 'SEQ') fail('Solves apply to sequential designs.');
  if (!Array.isArray(solves) || !solves.length || solves.length > 8) fail('solves must list 1-8 solves.');
  const last = design.surfaces.length - 1,
    seen = new Set();
  if (solves.filter(s => s?.type === 'efl' || s?.type === 'fNumber').length > 1)
    fail('Use at most one efl or fNumber solve: both set the same focal length.');
  return solves.map(solve => {
    if (!solve || typeof solve !== 'object' || Array.isArray(solve)) fail('Each solve must be an object.');
    const allowed = solve.type === 'focus' ? ['type', 'surface', 'offset'] : ['type', 'surface', 'value'];
    for (const key of Object.keys(solve))
      if (!allowed.includes(key))
        fail(`Unknown ${solve.type} solve property ${key}. Allowed: ${allowed.join(', ')}.`);
    if (!['efl', 'fNumber', 'focus'].includes(solve.type)) fail('solve.type must be efl, fNumber or focus.');
    const index = design.surfaces.findIndex(s => s.id === solve.surface);
    if (index < 1 || index >= last)
      fail(`solve.surface must be an intermediate surface ID (got ${solve.surface}).`);
    const s = design.surfaces[index];
    if (s.type === 'COORDBRK') fail(`Surface ${s.id} is a coordinate break and cannot carry a solve.`);
    const key = `${solve.surface}:${solve.type === 'focus' ? 'thickness' : 'curvature'}`;
    if (seen.has(key)) fail(`Two solves act on ${key}.`);
    seen.add(key);
    if (solve.type === 'focus') {
      if (solve.offset !== undefined && !finite(solve.offset))
        fail('focus solve offset must be a finite length in design units.');
      return {type: 'focus', surface: solve.surface, offset: solve.offset ?? 0};
    }
    if (s.type === 'PARAXIAL')
      fail(
        `${solve.type} solves set a curvature; ideal lens ${s.id} has none. Set its focalLength or make it a variable.`,
      );
    if (!finite(solve.value) || solve.value === 0) fail(`${solve.type} solve needs a finite nonzero value.`);
    if (solve.type === 'fNumber') {
      if (design.aperture.type !== 'EPD' || !(design.aperture.value > 0))
        fail('An fNumber solve needs an entrance-pupil-diameter (EPD) aperture.');
      if (solve.value < 0) fail('fNumber must be positive; use an efl solve for a negative focal length.');
      return {
        type: 'efl',
        surface: solve.surface,
        value: solve.value * design.aperture.value,
        from: {type: 'fNumber', value: solve.value},
      };
    }
    return {type: 'efl', surface: solve.surface, value: solve.value};
  });
}

/** Variables may not change what a solve sets. */
export function solvedProperties(solves) {
  return solves.flatMap(s =>
    s.type === 'focus'
      ? [[s.surface, 'thickness']]
      : [
          [s.surface, 'radius'],
          [s.surface, 'curvature'],
        ],
  );
}

function solveEfl(design, n, solve, k) {
  // The ray after surface k is linear in (y_k, nu_k'); nu_k' is linear in c_k.
  const last = design.surfaces.length - 1;
  let y = 1,
    nu = 0;
  for (let i = 1; i < k; i++) {
    nu -= y * power(design.surfaces[i], n[i - 1], n[i]);
    y += (design.surfaces[i].thickness * nu) / n[i];
  }
  const after = (y0, nu0) => traceFrom(design, n, k, y0, nu0, last).nu;
  const A = after(1, 0),
    B = after(0, 1),
    delta = n[k] - n[k - 1];
  // Final nu = A y + B (nu - y delta c); the focal length f' = -n' y_1 / nu_final.
  const target = -n[last - 1] / solve.value;
  if (!(Math.abs(B * y * delta) > 1e-300))
    fail(
      `Surface ${design.surfaces[k].id} cannot set the focal length (no paraxial leverage: zero ray height or index step).`,
    );
  const c = (A * y + B * nu - target) / (B * y * delta);
  const s = design.surfaces[k];
  if (!finite(c)) fail(`The efl solve on ${s.id} has no finite solution.`);
  return patchDesign(design, [{target: 'surface', id: s.id, radius: c === 0 ? 0 : 1 / c}]);
}

function solveFocus(design, n, solve, k) {
  // Marginal ray from the axial object point (collimated for an object at infinity).
  const object = design.surfaces[0].thickness,
    infinite = object === 'Infinity' || !finite(object);
  let y = infinite ? 1 : object,
    nu = infinite ? 0 : n[0];
  for (let i = 1; i <= k; i++) {
    nu -= y * power(design.surfaces[i], n[i - 1], n[i]);
    if (i < k) y += (design.surfaces[i].thickness * nu) / n[i];
  }
  if (!(Math.abs(nu) > 1e-300))
    fail(
      `The focus solve on ${design.surfaces[k].id} has no solution: the marginal ray is parallel to the axis there (afocal).`,
    );
  const thickness = (-y * n[k]) / nu + solve.offset;
  if (!finite(thickness)) fail(`The focus solve on ${design.surfaces[k].id} has no finite solution.`);
  return patchDesign(design, [{target: 'surface', id: design.surfaces[k].id, thickness}]);
}

/** Prepare solves for a search: indices are fetched once from the engine. */
export async function prepareSolves(engine, design, input) {
  const position = solve => design.surfaces.findIndex(s => s.id === solve.surface);
  const solves = normalize(design, input).sort(
    (a, b) => position(a) - position(b) || (a.type === 'focus') - (b.type === 'focus'),
  );
  if (!solves.length) return null;
  const wavelength = design.wavelengths[design.primary]?.value;
  if (!finite(wavelength)) fail('The design has no primary wavelength.');
  const table = new Map([
    ['', 1],
    ['AIR', 1],
  ]);
  const names = [
    ...new Set(
      design.surfaces.map(s => String(s.material ?? '').toUpperCase()).filter(m => !isAir(m) && !isMirror(m)),
    ),
  ];
  for (const name of names)
    table.set(
      name,
      (await engine.request({action: 'material', design, name, wavelengths: [wavelength]})).indices[0].n,
    );
  const index = material => {
    const key = String(material ?? '').toUpperCase();
    if (!table.has(key))
      fail(
        `No paraxial index for ${material}: a candidate introduced a material the solves were not prepared for.`,
      );
    return table.get(key);
  };
  const apply = candidate => {
    let d = candidate;
    for (const solve of solves) {
      const k = d.surfaces.findIndex(s => s.id === solve.surface);
      if (k < 1) fail(`Solve surface ${solve.surface} is missing from the candidate design.`);
      const n = media(d, index);
      d = solve.type === 'focus' ? solveFocus(d, n, solve, k) : solveEfl(d, n, solve, k);
    }
    return d;
  };
  // targets: the focal lengths the engine must reproduce, in mm (engine units).
  return {
    solves,
    wavelength,
    indices: Object.fromEntries(table),
    apply,
    targets: solves.filter(s => s.type === 'efl').map(s => s.value * unitScale[design.units]),
  };
}
