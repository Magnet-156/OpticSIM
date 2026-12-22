import {designMode} from '../lib/optics/model.ts';
import {OwbError} from './errors.mjs';

/** Glass index (nd) and Abbe-number (Vd) perturbations as exact AGF entries.
 *
 * Every AGF dispersion formula is linear in its coefficients, in n^2
 * (formulas 1, 2, 4, 6-13) or in n (3, 5). The perturbed glass is
 *     n'^2 = alpha + s n^2        or        n' = beta + t n
 * which stays an exact AGF formula: the additive constant enters the
 * formula's constant term (formulas 2 and 6 move to 11, where it is a
 * Sellmeier term with a zero pole) and every amplitude is scaled. alpha and s
 * (or beta and t) are solved so that nd and Vd = (nd - 1)/(nF - nC) change by
 * exactly the requested amounts at the F, d, C lines (486.1327, 587.5618,
 * 656.2725 nm). No fitting is involved; the shape of the dispersion curve is
 * otherwise kept. tolerance.mjs audits every generated glass with the engine.
 */
export const FDC = [0.4861327, 0.5875618, 0.6562725];
const N_FORMULAS = new Set([3, 5]);
// Coefficients that multiply a wavelength term (scaled); c[0] is the constant.
const AMPLITUDES = {
  1: [1, 2, 3, 4, 5],
  3: [1, 2, 3, 4, 5],
  4: [1, 3],
  5: [1, 2],
  7: [1, 3],
  8: [1, 3],
  9: [1, 3],
  10: [1, 2, 3, 4, 5, 6, 7],
  12: [1, 2, 3, 4, 5, 6, 7],
  13: [1, 2, 3, 4, 5, 6, 7, 8],
};
const fail = message => {
  throw new OwbError('INVALID_SEARCH', message);
};

/** Transform parameters for nd' = nd + deltaIndex, Vd' = Vd + deltaAbbe. */
export function solvePerturbation({F: nF, d: nd, C: nC}, deltaIndex, deltaAbbe, formula) {
  const vd = (nd - 1) / (nF - nC),
    nd2 = nd + deltaIndex,
    vd2 = vd + deltaAbbe;
  if (!(nd2 > 1) || !(vd2 > 0)) fail('The perturbed glass would have nd <= 1 or Vd <= 0.');
  const spread = (nd2 - 1) / vd2; // required nF' - nC'
  if (N_FORMULAS.has(formula)) {
    const t = spread / (nF - nC);
    return {kind: 'n', beta: nd2 - t * nd, t, nd: nd2, vd: vd2};
  }
  if (deltaAbbe === 0 && deltaIndex === 0) return {kind: 'n2', alpha: 0, s: 1, nd: nd2, vd: vd2};
  // nF' - nC' = s (nF^2 - nC^2) / (nF' + nC'): fixed point in s (contracts fast).
  let s = 1;
  for (let i = 0; i < 200; i++) {
    const alpha = nd2 * nd2 - s * nd * nd;
    const next =
      (spread * (Math.sqrt(alpha + s * nF * nF) + Math.sqrt(alpha + s * nC * nC))) / (nF * nF - nC * nC);
    if (Math.abs(next - s) <= 1e-16 * Math.abs(s)) {
      s = next;
      break;
    }
    s = next;
  }
  const alpha = nd2 * nd2 - s * nd * nd;
  if (![alpha, s].every(Number.isFinite) || s <= 0) fail('Glass perturbation did not converge.');
  return {kind: 'n2', alpha, s, nd: nd2, vd: vd2};
}

function transformCoefficients(formula, c, p) {
  const out = [...c];
  if (p.kind === 'n') {
    out[0] = p.beta + p.t * c[0];
    for (const i of AMPLITUDES[formula]) out[i] = p.t * c[i];
    return {formula, coefficients: out};
  }
  const {alpha, s} = p;
  if (formula === 2 || formula === 6 || formula === 11) {
    // n^2 = 1 + sum K q/(q - L): n'^2 = 1 + (alpha + s - 1) + sum (sK) q/(q - L).
    const pairs = [];
    for (let j = 0; j + 1 < c.length && j < (formula === 2 ? 6 : formula === 6 ? 8 : 10); j += 2)
      pairs.push([s * c[j], c[j + 1]]);
    const constant = alpha + s - 1;
    // A zero-pole term is a constant: add to an existing one, else use a free term.
    const existing = pairs.findIndex(([k, pole]) => pole === 0 && k !== 0),
      free = pairs.findIndex(([k]) => k === 0);
    if (existing >= 0) pairs[existing][0] += constant;
    else if (free >= 0) pairs[free] = [constant, 0];
    else if (pairs.length < 5) pairs.push([constant, 0]);
    else
      fail('An AGF formula-11 glass with five active terms has no free term for the perturbation constant.');
    while (pairs.length < 5) pairs.push([0, 0]);
    return {formula: 11, coefficients: pairs.flat()};
  }
  if (formula === 4) out[0] = alpha + s * (1 + c[0]) - 1;
  else out[0] = alpha + s * c[0];
  if (!AMPLITUDES[formula]) fail(`Unsupported AGF dispersion formula ${formula}.`);
  for (const i of AMPLITUDES[formula]) out[i] = s * c[i];
  return {formula, coefficients: out};
}

/** New AGF glass entry; the base entry is unchanged. */
export function perturbGlassData(base, reference, deltaIndex, deltaAbbe, name) {
  const p = solvePerturbation(reference, deltaIndex, deltaAbbe, base.formula);
  const {formula, coefficients} = transformCoefficients(base.formula, base.coefficients, p);
  if (!coefficients.every(Number.isFinite)) fail('Perturbed dispersion coefficients are not finite.');
  return {
    glass: {
      ...structuredClone(base),
      name,
      catalog: 'OWB-TOLERANCE',
      formula,
      coefficients,
      nd: p.nd,
      vd: p.vd,
      raw: [
        `NM ${name} ${formula} 0 ${p.nd} ${p.vd} 0 0`,
        `CD ${coefficients.join(' ')}`,
        `LD ${base.min} ${base.max}`,
      ],
    },
    transform: p,
  };
}

/** Surfaces whose following medium is the glass (optionally a subset). */
export function glassSurfaces(design, name, ids) {
  if (designMode(design) !== 'SEQ') fail('Glass tolerances apply to sequential designs.');
  const upper = name.toUpperCase();
  const using = design.surfaces.filter(s => String(s.material).toUpperCase() === upper).map(s => s.id);
  if (!using.length) fail(`No surface uses glass ${name}.`);
  if (ids === undefined) return using;
  if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string'))
    fail('surfaces must list surface IDs.');
  for (const id of ids) if (!using.includes(id)) fail(`Surface ${id} does not use glass ${name}.`);
  return [...new Set(ids)];
}

/** Copy of the design in which the listed surfaces use the perturbed glass. */
export function applyGlass(design, surfaces, glass) {
  const copy = structuredClone(design);
  if (copy.glasses.some(g => g.name.toUpperCase() === glass.name.toUpperCase()))
    fail(`Glass ${glass.name} already exists in the design.`);
  copy.glasses.push(glass);
  for (const s of copy.surfaces) if (surfaces.includes(s.id)) s.material = glass.name;
  return copy;
}

/** Check a generated glass with the engine: nd and Vd hit their targets and
 * every design/reference wavelength obeys the transform exactly. */
export async function auditGlass(engine, design, surfaces, data, deltaIndex, deltaAbbe, name) {
  const {glass, transform} = perturbGlassData(data.glass, data.reference, deltaIndex, deltaAbbe, name);
  const perturbed = applyGlass(design, surfaces, glass);
  const waves = data.indices.map(row => row.wavelength);
  const result = await engine.request({
    action: 'material',
    design: perturbed,
    name: glass.name,
    wavelengths: waves,
  });
  const at = w => result.indices.find(row => row.wavelength === w).n;
  const [nF, nd, nC] = FDC.map(at),
    vd = (nd - 1) / (nF - nC);
  const residual = Math.max(
    ...data.indices.map(({wavelength, n}) => {
      const expected =
        transform.kind === 'n'
          ? transform.beta + transform.t * n
          : Math.sqrt(transform.alpha + transform.s * n * n);
      return Math.abs(at(wavelength) - expected);
    }),
  );
  const ok =
    Math.abs(nd - transform.nd) <= 1e-12 &&
    Math.abs(vd - transform.vd) <= 1e-9 * transform.vd &&
    residual <= 1e-12;
  return {
    ok,
    deltaIndex,
    deltaAbbe,
    nd,
    vd,
    targetNd: transform.nd,
    targetVd: transform.vd,
    formula: `${data.glass.formula} -> ${glass.formula}`,
    maxTransformResidual: residual,
    glass,
    design: perturbed,
  };
}

/** Perturb one glass on a copy of the design (all its surfaces, or a subset). */
export async function perturbGlass(engine, design, {name, deltaIndex = 0, deltaAbbe = 0, surfaces}) {
  if (typeof name !== 'string' || !name.trim()) fail('name must be the glass name.');
  for (const [key, value] of [
    ['deltaIndex', deltaIndex],
    ['deltaAbbe', deltaAbbe],
  ])
    if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${key} must be a finite number.`);
  if (deltaIndex === 0 && deltaAbbe === 0) fail('Give a nonzero deltaIndex and/or deltaAbbe.');
  const ids = glassSurfaces(design, name, surfaces);
  const data = await engine.request({action: 'glass_data', design, name});
  const existing = new Set(design.glasses.map(g => g.name.toUpperCase()));
  let k = 1;
  while (existing.has(`${name.toUpperCase()}~TOL${k}`)) k++;
  const audit = await auditGlass(
    engine,
    design,
    ids,
    data,
    deltaIndex,
    deltaAbbe,
    `${name.toUpperCase()}~TOL${k}`,
  );
  if (!audit.ok)
    throw new OwbError('ENGINE_ERROR', `Perturbed glass audit failed for ${name}.`, {details: audit});
  const {design: perturbed, glass, ...report} = audit;
  return {
    design: perturbed,
    glass,
    surfaces: ids,
    base: {
      name: data.glass.name,
      source: data.source,
      conversionError: data.conversionError,
      nd: data.reference.d,
      vd: (data.reference.d - 1) / (data.reference.F - data.reference.C),
    },
    audit: report,
    model: "n'^2 = alpha + s n^2 (or n' = beta + t n), exact AGF entry, nd and Vd at the d, F, C lines",
  };
}
