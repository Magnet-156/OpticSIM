// Damped least squares (Levenberg-Marquardt) on ray residuals.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createDesign, patchDesign} from '../headless/design.mjs';
import {optimize} from '../headless/search.mjs';
import {Engine} from '../headless/engine.mjs';
import {Workbench} from '../headless/api.mjs';
import {achromatPair} from './helpers/designs.mjs';

const surface = (design, id) => design.surfaces.find(s => s.id === id);
const a = d => (surface(d, 's1').radius - 50) / 10,
  b = d => (surface(d, 's2').thickness - 45) / 5;
const variables = (tmax = 60) => [
  {target: 'surface', id: 's1', property: 'radius', min: 20, max: 80},
  {target: 'surface', id: 's2', property: 'thickness', min: 35, max: tmax},
];

/** Fake sequential engine whose fields return residual vectors fn(design, field). */
function residualEngine(fn, lost = () => 0) {
  const calls = [];
  return {
    calls,
    async request(request) {
      calls.push(structuredClone(request));
      return {
        fields: request.options.fields.map(field => {
          const r = fn(request.design, field),
            n = lost(request.design);
          return {
            field,
            metrics: {
              rms: Math.sqrt(r.reduce((s, v) => s + v * v, 0)),
              launched: 100,
              lost: n,
              ...(request.options.residuals ? {residuals: r, lostRays: n ? [0] : []} : {}),
            },
            spots: [{wavelength: 0.55, weight: 1, launched: 100, lost: n}],
          };
        }),
      };
    },
  };
}
const linear = d => [a(d) - 0.3 * b(d), 2 * (b(d) - 0.5), 0.1];

test('linear residuals: DLS reaches the analytic least-squares solution in a few evaluations', async () => {
  const engine = residualEngine(linear);
  const r = await optimize(engine, {
    design: createDesign({preset: 'singlet'}),
    variables: variables(),
    algorithm: 'dls',
    maxEvaluations: 40,
    tolerance: 1e-9,
  });
  assert.equal(r.algorithm, 'dls');
  assert.ok(
    Math.abs(r.best.values[0] - 51.5) < 1e-6 && Math.abs(r.best.values[1] - 47.5) < 1e-6,
    JSON.stringify(r.best.values),
  );
  assert.ok(Math.abs(r.best.value - 0.1) < 1e-9);
  assert.ok(r.evaluations <= 20, `${r.evaluations} evaluations`);
  assert.ok(['step-tolerance', 'damping-limit'].includes(r.reason), r.reason);
  assert.ok(engine.calls.every(c => c.options.residuals === true && c.options.pupilSampling === 'gaussian'));
  assert.ok(r.history.slice(1).every(row => ['jacobian', 'trial'].includes(row.role)));
  assert.ok(r.iterations.length >= 1 && r.iterations.every(it => it.gainRatio > 0));
  assert.ok(
    !('residuals' in r.best) && !('residuals' in r.history[1]),
    'residual vectors stay out of reports',
  );
});

test('bounds: the solution lands on an active bound with the free variable re-optimised', async () => {
  // Thickness capped at 46.7 mm (b <= 0.34): the radius re-optimises to a = 0.3 b.
  const r = await optimize(residualEngine(linear), {
    design: createDesign({preset: 'singlet'}),
    variables: variables(46.7),
    algorithm: 'dls',
    maxEvaluations: 40,
    tolerance: 1e-9,
  });
  assert.equal(r.best.values[1], 46.7);
  assert.ok(Math.abs(r.best.values[0] - (50 + 10 * 0.3 * 0.34)) < 1e-6, JSON.stringify(r.best.values));
});

test('field weights enter the residuals as sqrt(normalised weight)', async () => {
  // Field 0 wants a = 1, field 1 wants a = -1; weights 1 and 3 give a = -0.5.
  const engine = residualEngine((d, field) => [field === 0 ? a(d) - 1 : a(d) + 1]);
  const r = await optimize(engine, {
    design: createDesign({preset: 'singlet'}),
    variables: [variables()[0]],
    objective: {fields: 'all', fieldWeights: [1, 3]},
    algorithm: 'dls',
    maxEvaluations: 30,
    tolerance: 1e-9,
  });
  // Converged to the objective resolution (improvementTolerance 1e-12): the
  // objective to ~1e-14, the variable to ~sqrt of that.
  assert.ok(Math.abs(r.best.value - Math.sqrt((1 * 1.5 ** 2 + 3 * 0.5 ** 2) / 4)) < 1e-12);
  assert.ok(Math.abs(r.best.values[0] - 45) < 1e-4, JSON.stringify(r.best.values));
});

test('nonlinear valley: DLS beats pattern search at the same budget', async () => {
  // Rosenbrock valley with its minimum (a, b) = (0.977, 0.977^2) off every search grid.
  const rosenbrock = d => [10 * (b(d) - a(d) ** 2), 0.977 - a(d)];
  const design = patchDesign(createDesign({preset: 'singlet'}), [
    {target: 'surface', id: 's1', radius: 38},
    {target: 'surface', id: 's2', thickness: 50},
  ]);
  const vars = [
    {target: 'surface', id: 's1', property: 'radius', min: 20, max: 80, step: 8},
    {target: 'surface', id: 's2', property: 'thickness', min: 35, max: 60, step: 4},
  ];
  const dls = await optimize(residualEngine(rosenbrock), {
    design,
    variables: vars,
    algorithm: 'dls',
    maxEvaluations: 100,
    tolerance: 1e-9,
  });
  const pattern = await optimize(residualEngine(rosenbrock), {
    design,
    variables: vars,
    algorithm: 'pattern',
    maxEvaluations: 100,
    tolerance: 1e-9,
  });
  assert.ok(dls.evaluations < 100, `converged before the budget: ${dls.evaluations}`);
  assert.ok(dls.best.value < 1e-6, `dls ${dls.best.value}`);
  assert.ok(
    dls.best.value < pattern.best.value / 100,
    `dls ${dls.best.value} vs pattern ${pattern.best.value}`,
  );
  assert.ok(
    Math.abs(dls.best.values[0] - 59.77) < 1e-3 &&
      Math.abs(dls.best.values[1] - (45 + 5 * 0.977 ** 2)) < 1e-3,
    JSON.stringify(dls.best.values),
  );
});

test('feasibility and geometry rules apply to every Jacobian probe and trial step', async () => {
  // Rays are lost for thickness > 48 although the unconstrained optimum is at 50.
  const target = d => [2 * (b(d) - 1), a(d)];
  const engine = residualEngine(target, d => (surface(d, 's2').thickness > 48 ? 5 : 0));
  const r = await optimize(engine, {
    design: createDesign({preset: 'singlet'}),
    variables: variables(),
    algorithm: 'dls',
    maxEvaluations: 60,
  });
  assert.ok(r.best.values[1] <= 48 && r.best.values[1] > 47.9, JSON.stringify(r.best.values));
  assert.ok(r.history.filter(h => !h.valid).every(h => /Throughput|retention/.test(h.reason)));
  assert.equal(r.best.throughput, 1);
  // Edge thickness bounds the first lens: t_edge = t - 2 sag(12.5 mm) >= 1.
  const thin = residualEngine(d => [surface(d, 's1').thickness - 1]);
  const c = await optimize(thin, {
    design: createDesign({preset: 'singlet'}),
    variables: [{target: 'surface', id: 's1', property: 'thickness', min: 0.5, max: 8}],
    constraints: {minEdgeThickness: 1},
    algorithm: 'dls',
    maxEvaluations: 60,
  });
  const limit = 1 + 2 * (50 - Math.sqrt(2500 - 12.5 ** 2));
  assert.ok(
    c.best.values[0] >= limit - 1e-12 && c.best.values[0] < limit + 0.05,
    JSON.stringify(c.best.values),
  );
  assert.ok(
    thin.calls.every(call => surface(call.design, 's1').thickness >= limit - 1e-12),
    'violating candidates are never traced',
  );
});

test('DLS input validation', async () => {
  const engine = residualEngine(linear),
    design = createDesign({preset: 'singlet'});
  for (const input of [
    {variables: variables(), algorithm: 'dls', objective: {fields: 'all', combine: 'max'}},
    {variables: variables(), algorithm: 'dls', objective: {goal: 'max'}},
    {variables: variables(), algorithm: 'pattern', damping: 1},
    {variables: variables(), algorithm: 'dls', fdStep: 0.5},
    {variables: variables(), algorithm: 'dls', damping: -1},
  ])
    await assert.rejects(
      optimize(engine, {design, ...input}),
      e => e.code === 'INVALID_SEARCH',
      JSON.stringify(input),
    );
  await assert.rejects(
    optimize(engine, {
      design: createDesign(),
      variables: [{target: 'object', id: 3, property: 'position.2', min: 50, max: 80}],
      algorithm: 'dls',
    }),
    e => e.code === 'INVALID_SEARCH' && /NSC|detector/.test(e.message),
  );
  assert.equal(engine.calls.length, 0);
  const hex = await optimize(engine, {
    design,
    variables: variables(),
    algorithm: 'dls',
    options: {pupilSampling: 'hexapolar'},
    maxEvaluations: 8,
  });
  assert.ok(
    engine.calls.every(c => c.options.pupilSampling === undefined),
    'explicit hexapolar sampling is respected',
  );
  assert.equal(hex.options.pupilSampling, 'hexapolar');
});

test('real engine: residual norm equals the objective and DLS outperforms pattern search on the achromat', async () => {
  const engine = new Engine();
  try {
    const result = await engine.request({
      action: 'merit',
      design: achromatPair(),
      options: {rings: 6, pupilSampling: 'gaussian', fields: [0, 1, 2], residuals: true},
    });
    for (const row of result.fields)
      assert.ok(Math.abs(Math.hypot(...row.metrics.residuals) / row.metrics.rms - 1) < 1e-12);
  } finally {
    await engine.close();
  }
  const wb = new Workbench();
  try {
    const spec = {
      design: achromatPair(),
      objective: {fields: 'all'},
      options: {rings: 6, arms: 12},
      variables: [
        {target: 'surface', id: 's6', property: 'thickness', min: 35, max: 50, step: 2},
        {target: 'surface', id: 's3', property: 'thickness', min: 1, max: 12, step: 1},
        {target: 'surface', id: 's2', property: 'radius', min: 30, max: 70, step: 4},
        {target: 'surface', id: 's5', property: 'radius', min: -70, max: -30, step: 4},
      ],
      constraints: {minCenterThickness: 1, minEdgeThickness: 1, minEdgeAirGap: 0.5},
      maxEvaluations: 60,
    };
    const dls = await wb.execute({
      operation: 'optimize',
      ...spec,
      algorithm: 'dls',
      verify: {rings: [6, 12]},
    });
    const pattern = await wb.execute({
      operation: 'optimize',
      ...spec,
      options: {...spec.options, pupilSampling: 'gaussian'},
      algorithm: 'pattern',
    });
    assert.equal(dls.options.pupilSampling, 'gaussian');
    assert.ok(dls.best.value < pattern.best.value, `dls ${dls.best.value} vs pattern ${pattern.best.value}`);
    assert.ok(dls.best.fields.every(f => f.throughput === 1));
    assert.equal(dls.verification.improvementConfirmed, true);
    assert.ok(dls.verification.best.relativeChange < 1e-9);
    assert.ok(dls.iterations.length >= 2);
  } finally {
    await wb.close();
  }
});
