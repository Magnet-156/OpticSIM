// Glass nd/Vd perturbations: exact AGF entries checked against independent
// evaluations of the perturbed dispersion formula.
import test from 'node:test';
import assert from 'node:assert/strict';
import {Workbench} from '../headless/api.mjs';
import {createDesign, patchDesign} from '../headless/design.mjs';
import {parseAgf} from '../lib/optics/files.ts';
import {NBK7, sellmeier} from './helpers/reference-optics.mjs';
import {achromatPair} from './helpers/designs.mjs';

const [F, D, C] = [0.4861327, 0.5875618, 0.6562725];
const WAVES = [F, D, C, 0.45, 0.55, 0.7, 1.0, 1.5];
const near = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b}`);
const abbe = n => (n(D) - 1) / (n(F) - n(C));

/** Independent solution of n'^2 = alpha + s n^2 for the requested nd and Vd (bisection on s). */
function squaredTransform(n, dn, dv) {
  const nd2 = n(D) + dn,
    target = abbe(n) + dv;
  const vdOf = s => {
    const alpha = nd2 * nd2 - s * n(D) ** 2;
    return (nd2 - 1) / (Math.sqrt(alpha + s * n(F) ** 2) - Math.sqrt(alpha + s * n(C) ** 2));
  };
  let lo = 0.5,
    hi = 2; // Vd decreases as s grows
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (vdOf(mid) > target) lo = mid;
    else hi = mid;
  }
  const s = (lo + hi) / 2,
    alpha = nd2 * nd2 - s * n(D) ** 2;
  return w => Math.sqrt(alpha + s * n(w) ** 2);
}

async function indices(wb, design, name) {
  const r = await wb.execute({operation: 'material', design, name, wavelengths: WAVES});
  return w => r.indices.find(row => row.wavelength === w).n;
}

test('catalogue N-BK7: perturbed indices equal the independently solved perturbed Sellmeier curve', async () => {
  const wb = new Workbench();
  try {
    const nominal = w => sellmeier(NBK7, w);
    for (const [dn, dv] of [
      [0.0005, 0],
      [0, -0.8],
      [-0.001, 0.5],
      [0.0003, 0.3],
    ]) {
      const r = await wb.execute({
        operation: 'glass',
        design: createDesign({preset: 'singlet'}),
        name: 'N-BK7',
        deltaIndex: dn,
        deltaAbbe: dv,
      });
      assert.equal(r.base.source, 'OPTILAND N-BK7');
      assert.ok(r.base.conversionError < 1e-15);
      const engine = await indices(wb, r.design, r.glass.name),
        expected = squaredTransform(nominal, dn, dv);
      for (const w of WAVES) near(engine(w), expected(w), 2e-12, `n'(${w}) for dn=${dn}, dv=${dv}`);
      near(engine(D), nominal(D) + dn, 1e-13, 'nd');
      near(abbe(engine), abbe(nominal) + dv, 1e-8, 'Vd');
      assert.deepEqual(r.surfaces, ['s1']);
      assert.equal(r.design.surfaces.find(s => s.id === 's1').material, r.glass.name);
      assert.equal(r.glass.formula, 11);
    }
  } finally {
    await wb.close();
  }
});

// Old Schott-formula BK7 (AGF formula 1) and a Conrady glass (AGF formula 5, defined in n).
const AGF = `NM TEST_F1 1 0 1.5168 64.17 0 0\nCD 2.2718929 -1.0108077E-2 1.0592509E-2 2.0816965E-4 -7.6472538E-6 4.9240991E-7\nLD 0.3 2.5\nNM TEST_F5 5 0 1.537 40 0 0\nCD 1.5 0.02 0.0005\nLD 0.4 1.6`;
const formula1 = w => {
  const q = w * w,
    c = [2.2718929, -1.0108077e-2, 1.0592509e-2, 2.0816965e-4, -7.6472538e-6, 4.9240991e-7];
  return Math.sqrt(c[0] + c[1] * q + c[2] / q + c[3] / q ** 2 + c[4] / q ** 3 + c[5] / q ** 4);
};
const formula5 = w => 1.5 + 0.02 / w + 0.0005 / w ** 3.5;

test('imported AGF glasses: formula 1 (in n^2) and formula 5 (in n) are perturbed exactly', async () => {
  const wb = new Workbench();
  try {
    const design = patchDesign({...createDesign({preset: 'singlet'}), glasses: parseAgf(AGF, 'TEST.AGF')}, [
      {target: 'surface', id: 's1', material: 'TEST_F1'},
    ]);
    const r1 = await wb.execute({
      operation: 'glass',
      design,
      name: 'TEST_F1',
      deltaIndex: 0.0007,
      deltaAbbe: -1,
    });
    assert.equal(r1.base.source, 'imported AGF');
    assert.equal(r1.glass.formula, 1);
    const n1 = await indices(wb, r1.design, r1.glass.name),
      e1 = squaredTransform(formula1, 0.0007, -1);
    for (const w of WAVES) near(n1(w), e1(w), 2e-12, `formula 1 n'(${w})`);
    const d5 = patchDesign(design, [{target: 'surface', id: 's1', material: 'TEST_F5'}]);
    const r5 = await wb.execute({
      operation: 'glass',
      design: d5,
      name: 'TEST_F5',
      deltaIndex: -0.002,
      deltaAbbe: 2,
    });
    assert.equal(r5.glass.formula, 5);
    const n5 = await indices(wb, r5.design, r5.glass.name);
    const nd2 = formula5(D) - 0.002,
      t = (nd2 - 1) / ((abbe(formula5) + 2) * (formula5(F) - formula5(C))),
      beta = nd2 - t * formula5(D);
    for (const w of [F, D, C, 0.45, 0.55, 0.7, 1.0, 1.5])
      near(n5(w), beta + t * formula5(w), 1e-13, `formula 5 n'(${w})`);
  } finally {
    await wb.close();
  }
});

test('the optical engine uses the perturbed glass: singlet focal length follows the thick-lens formula with nd + dn', async () => {
  const wb = new Workbench();
  try {
    const dn = 0.001;
    const r = await wb.execute({
      operation: 'glass',
      design: createDesign({preset: 'singlet'}),
      name: 'N-BK7',
      deltaIndex: dn,
    });
    const n = sellmeier(NBK7, D) + dn,
      [R1, R2, t] = [50, -50, 5];
    const f = 1 / ((n - 1) * (1 / R1 - 1 / R2 + ((n - 1) * t) / (n * R1 * R2)));
    const trace = await wb.execute({operation: 'trace', design: r.design, options: {rings: 4}});
    near(trace.metrics.efl, f, 1e-9 * f, 'EFL');
  } finally {
    await wb.close();
  }
});

test('glass perturbation input checks', async () => {
  const wb = new Workbench();
  try {
    const design = createDesign({preset: 'singlet'});
    for (const spec of [
      {name: 'N-BK7'},
      {name: 'NO_SUCH_GLASS', deltaIndex: 0.001},
      {name: 'N-BK7', deltaIndex: 0.001, surfaces: ['s2']},
      {name: 'N-BK7', deltaIndex: -0.6},
    ]) {
      await assert.rejects(
        wb.execute({operation: 'glass', design, ...spec}),
        e => ['INVALID_SEARCH', 'PHYSICS_REJECTED'].includes(e.code),
        JSON.stringify(spec),
      );
    }
    await assert.rejects(
      wb.execute({operation: 'glass', design: createDesign(), name: 'N-BK7', deltaIndex: 0.001}),
      /sequential/,
    );
  } finally {
    await wb.close();
  }
});

test('glass tolerances: audited corners, per-glass and per-surface groups, reproducible across workers', async () => {
  const one = new Workbench({pythonWorkers: 1}),
    four = new Workbench({pythonWorkers: 4});
  try {
    const spec = {
      operation: 'tolerance',
      design: achromatPair(),
      objective: {fields: 'all'},
      options: {rings: 5, pupilSampling: 'gaussian', arms: 12},
      trials: 6,
      seed: 9,
      tolerances: [
        {target: 'glass', name: 'N-BK7', property: 'index', delta: 0.0005},
        {target: 'glass', name: 'N-BK7', property: 'abbe', delta: 0.5, distribution: 'normal'},
        {target: 'glass', name: 'N-SF5', property: 'index', delta: 0.0005, surfaces: ['s1']},
        {target: 'glass', name: 'N-SF5', property: 'index', delta: 0.0005, surfaces: ['s5']},
      ],
      compensators: [{target: 'surface', id: 's6', property: 'thickness', min: 40, max: 48}],
      compensation: {maxEvaluations: 8},
    };
    const [a, b] = [await one.execute(spec), await four.execute(spec)];
    const strip = v =>
      JSON.parse(
        JSON.stringify(v, (k, x) => (['timing', 'elapsedMs', 'engineMs'].includes(k) ? undefined : x)),
      );
    assert.deepEqual(strip(b), strip(a));
    assert.equal(a.glassAudit.length, 3);
    const bk7 = a.glassAudit.find(g => g.glass === 'N-BK7');
    assert.deepEqual(bk7.surfaces, ['s2', 's4']);
    assert.equal(bk7.corners.length, 4);
    assert.ok(bk7.corners.every(c => c.ok && c.maxTransformResidual < 1e-12));
    const index = a.sensitivity.find(
      s => s.target === 'glass' && s.name === 'N-BK7' && s.property === 'index',
    );
    assert.ok(index.worstChange > 0 && index.plus.valid && index.minus.valid);
    assert.match(a.assumptions, /perturbed AGF entries/);
    await assert.rejects(
      one.execute({
        ...spec,
        tolerances: [
          {target: 'glass', name: 'N-SF5', property: 'index', delta: 0.001},
          {target: 'glass', name: 'N-SF5', property: 'abbe', delta: 0.5, surfaces: ['s1']},
        ],
      }),
      /share surfaces/,
    );
    await assert.rejects(
      one.execute({
        ...spec,
        tolerances: [{target: 'glass', name: 'N-BK7', property: 'dispersion', delta: 0.001}],
      }),
      e => e.code === 'INVALID_SEARCH',
    );
  } finally {
    await one.close();
    await four.close();
  }
});
