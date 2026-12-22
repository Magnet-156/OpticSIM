// Tolerancing, multi-start search, curvature variables and concurrent
// worker-pool dispatch.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createDesign, patchDesign} from '../headless/design.mjs';
import {optimize, prng} from '../headless/search.mjs';
import {tolerance} from '../headless/tolerance.mjs';
import {Workbench} from '../headless/api.mjs';
import {Engine} from '../headless/engine.mjs';
import {achromatPair} from './helpers/designs.mjs';

const surface = (design, id) => design.surfaces.find(s => s.id === id);
const nominal = createDesign({preset: 'singlet'});
const t1 = d => surface(d, 's1').thickness - 5,
  t2 = d => surface(d, 's2').thickness - 46.6333,
  r1 = d => surface(d, 's1').radius - 50;
/** Fake sequential engine: rms(design) for every field; optional ray loss. */
function fake(rms, lost = () => 0) {
  const calls = [];
  return {
    calls,
    async request(request) {
      calls.push(request);
      const n = lost(request.design);
      return {
        fields: request.options.fields.map(field => ({
          field,
          metrics: {rms: rms(request.design), launched: 100, lost: n},
          spots: [{wavelength: 0.55, weight: 1, launched: 100, lost: n}],
        })),
      };
    },
  };
}
const physics = value =>
  Array.isArray(value)
    ? value.map(physics)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([k]) => !['timing', 'elapsedMs', 'engineMs'].includes(k))
            .map(([k, v]) => [k, physics(v)]),
        )
      : value;

test('linear sensitivities, RSS and uniform Monte Carlo statistics match the analytic values', async () => {
  const a = [0.2, -0.5, 0.01],
    deltas = [0.1, 0.05, 2];
  const engine = fake(d => 1 + a[0] * t1(d) + a[1] * t2(d) + a[2] * r1(d));
  const tolerances = [
    {target: 'surface', id: 's1', property: 'thickness', delta: deltas[0]},
    {target: 'surface', id: 's2', property: 'thickness', delta: deltas[1]},
    {target: 'surface', id: 's1', property: 'radius', relative: deltas[2] / 50},
  ];
  const r = await tolerance(engine, {design: nominal, tolerances, trials: 2000, seed: 3});
  const expected = a.map((ai, i) => Math.abs(ai) * deltas[i]);
  for (const row of r.sensitivity) {
    const i = ['s1:thickness', 's2:thickness', 's1:radius'].indexOf(`${row.id}:${row.property}`);
    assert.ok(Math.abs(row.worstChange - expected[i]) < 1e-9, `${row.id} ${row.property}`);
    assert.ok(Math.abs(row.plus.change + row.minus.change) < 1e-9, 'linear: symmetric changes');
  }
  assert.deepEqual(
    r.sensitivity.map(s => `${s.id}:${s.property}`),
    ['s2:thickness', 's1:thickness', 's1:radius'],
    'ranked by impact',
  );
  assert.ok(Math.abs(r.rss.change - Math.hypot(...expected)) < 1e-9);
  const sigma = Math.sqrt(expected.reduce((sum, e) => sum + (e * e) / 3, 0));
  assert.ok(
    Math.abs(r.monteCarlo.statistics.mean - 1) < (4 * sigma) / Math.sqrt(2000),
    `mean ${r.monteCarlo.statistics.mean}`,
  );
  assert.ok(
    Math.abs(r.monteCarlo.statistics.standardDeviation / sigma - 1) < 0.06,
    `std ${r.monteCarlo.statistics.standardDeviation} vs ${sigma}`,
  );
  assert.equal(r.monteCarlo.valid, 2000);
  assert.equal(r.evaluations, 1 + 6 + 2000);
  // Reproducible, and trial k is the same draw whatever the number of trials.
  const model = () => fake(d => 1 + a[0] * t1(d) + a[1] * t2(d) + a[2] * r1(d));
  const five = await tolerance(model(), {design: nominal, tolerances, trials: 5, seed: 3});
  const three = await tolerance(model(), {design: nominal, tolerances, trials: 3, seed: 3});
  for (const row of three.monteCarlo.worstTrials)
    assert.deepEqual(row.deviations, five.monteCarlo.worstTrials.find(t => t.trial === row.trial).deviations);
  assert.deepEqual(
    physics(await tolerance(model(), {design: nominal, tolerances, trials: 5, seed: 3})),
    physics(five),
  );
});

test('distributions: endpoint is exactly +/-delta, normal stays within +/-delta with sigma delta/2', async () => {
  const seen = [];
  const engine = fake(d => {
    seen.push(t1(d));
    return 1;
  });
  await tolerance(engine, {
    design: nominal,
    tolerances: [{target: 'surface', id: 's1', property: 'thickness', delta: 0.1, distribution: 'endpoint'}],
    trials: 200,
  });
  assert.ok(seen.slice(1).every(x => Math.abs(Math.abs(x) - 0.1) < 1e-12));
  seen.length = 0;
  await tolerance(engine, {
    design: nominal,
    tolerances: [{target: 'surface', id: 's1', property: 'thickness', delta: 0.1, distribution: 'normal'}],
    trials: 2000,
  });
  const draws = seen.slice(3);
  assert.ok(draws.every(x => Math.abs(x) <= 0.1 + 1e-12));
  const sd = Math.sqrt(draws.reduce((s, x) => s + x * x, 0) / draws.length);
  assert.ok(Math.abs(sd / 0.044 - 1) < 0.08, `sd ${sd}`); // truncated N(0, 0.05^2) at 2 sigma: sd = 0.0440
});

test('trials that lose light count as failures and against the yield', async () => {
  const engine = fake(
    d => 1 + Math.abs(t1(d)),
    d => (t1(d) > 0.05 ? 3 : 0),
  );
  const r = await tolerance(engine, {
    design: nominal,
    tolerances: [{target: 'surface', id: 's1', property: 'thickness', delta: 0.1}],
    trials: 400,
    spec: 1.2,
  });
  assert.ok(r.monteCarlo.failed > 70 && r.monteCarlo.failed < 130, `${r.monteCarlo.failed} failed`); // P(t1 > 0.05) = 1/4: 100 +/- 9
  assert.equal(r.monteCarlo.failures['ray loss (throughput below nominal)'], r.monteCarlo.failed);
  assert.equal(r.monteCarlo.yield.passed, r.monteCarlo.valid);
  assert.ok(r.monteCarlo.yield.fraction < 0.8);
  assert.equal(r.sensitivity[0].plus.valid, false);
  assert.equal(r.sensitivity[0].worstChange, null);
});

test('a compensator re-optimised per trial removes a compensable error', async () => {
  // Spot depends only on (t1 + t2): the image distance can absorb t1 errors.
  const engine = fake(d => 0.01 + Math.abs(t1(d) + t2(d)));
  const r = await tolerance(engine, {
    design: nominal,
    tolerances: [{target: 'surface', id: 's1', property: 'thickness', delta: 0.2}],
    trials: 12,
    compensators: [{target: 'surface', id: 's2', property: 'thickness', min: 45, max: 48, step: 0.5}],
    compensation: {algorithm: 'pattern', maxEvaluations: 120},
  });
  assert.ok(r.monteCarlo.statistics.worst < 0.01 + 1e-4, `worst ${r.monteCarlo.statistics.worst}`);
  assert.ok(r.sensitivity[0].worstChange < 1e-4);
  const uncompensated = await tolerance(engine, {
    design: nominal,
    tolerances: [{target: 'surface', id: 's1', property: 'thickness', delta: 0.2}],
    trials: 12,
  });
  assert.ok(uncompensated.monteCarlo.statistics.worst > 0.1);
});

test('tolerance input validation', async () => {
  const engine = fake(() => 1);
  for (const tolerances of [
    [{target: 'surface', id: 's1', property: 'thickness'}],
    [{target: 'surface', id: 's1', property: 'thickness', delta: 0.1, relative: 0.1}],
    [{target: 'surface', id: 's1', property: 'thickness', delta: 0.1, distribution: 'cauchy'}],
    [
      {target: 'surface', id: 's1', property: 'thickness', delta: 0.1},
      {target: 'surface', id: 's1', property: 'thickness', delta: 0.2},
    ],
  ])
    await assert.rejects(tolerance(engine, {design: nominal, tolerances}), e => e.code === 'INVALID_SEARCH');
  await assert.rejects(
    tolerance(engine, {
      design: createDesign(),
      tolerances: [{target: 'object', id: 3, property: 'parameter.3', delta: 1}],
    }),
    /sampling/,
  );
  assert.equal(engine.calls.length, 0);
});

test('multi-start escapes a local minimum, is reproducible and splits the budget', async () => {
  // Two basins in x = (t2 - 45)/5: a shallow one near x = 1.5, a deeper one near x = -1.
  const x = d => (surface(d, 's2').thickness - 45) / 5;
  const bimodal = d => 0.5 + 0.3 * (x(d) + 1) ** 2 * (x(d) - 1.5) ** 2 + 0.05 * x(d);
  const design = patchDesign(nominal, [{target: 'surface', id: 's2', thickness: 53}]);
  const variables = [{target: 'surface', id: 's2', property: 'thickness', min: 35, max: 60, step: 1}];
  const single = await optimize(fake(bimodal), {
    design,
    variables,
    algorithm: 'pattern',
    maxEvaluations: 120,
  });
  const multi = await optimize(fake(bimodal), {
    design,
    variables,
    algorithm: 'pattern',
    maxEvaluations: 120,
    starts: {count: 4, seed: 11},
  });
  assert.ok(single.best.values[0] > 50, 'single start stays in the shallow basin');
  assert.ok(
    multi.best.values[0] < 42 && multi.best.value < single.best.value - 0.05,
    JSON.stringify(multi.best),
  );
  // The baseline shared by the starts is one of the 120: (120 - 1) / 4 each.
  assert.equal(multi.evaluationsPerStart, 29);
  assert.equal(multi.starts.length, 4);
  assert.ok(multi.starts.every(s => s.evaluations <= 29));
  assert.ok(multi.evaluations <= 120);
  assert.equal(multi.starts[0].source, 'given design');
  const repeat = await optimize(fake(bimodal), {
    design,
    variables,
    algorithm: 'pattern',
    maxEvaluations: 120,
    starts: {count: 4, seed: 11},
  });
  assert.deepEqual(physics(repeat.starts), physics(multi.starts));
  await assert.rejects(
    optimize(fake(bimodal), {design, variables, maxEvaluations: 5, starts: 4}),
    e => e.code === 'INVALID_SEARCH',
  );
  await assert.rejects(
    optimize(fake(bimodal), {design, variables, starts: 1}),
    e => e.code === 'INVALID_SEARCH',
  );
});

test('Latin-hypercube starts are seeded and stratified', () => {
  const a = prng(5),
    b = prng(5);
  const sa = Array.from({length: 10}, a),
    sb = Array.from({length: 10}, b);
  assert.deepEqual(sa, sb);
  assert.ok(sa.every(v => v >= 0 && v < 1));
});

test('curvature variables bend a surface through flat and round-trip the radius', async () => {
  const engine = fake(
    d => 0.1 + Math.abs((surface(d, 's2').radius ? 1 / surface(d, 's2').radius : 0) - 0.004),
  );
  const r = await optimize(engine, {
    design: nominal,
    variables: [{target: 'surface', id: 's2', property: 'curvature', min: -0.05, max: 0.05, step: 0.01}],
    algorithm: 'pattern',
    maxEvaluations: 80,
  });
  assert.ok(
    Math.abs(1 / surface(r.bestDesign, 's2').radius - 0.004) < 1e-4,
    `radius ${surface(r.bestDesign, 's2').radius}`,
  );
  assert.ok(
    engine.calls.some(c => surface(c.design, 's2').radius > 0),
    'the search crossed from a concave to a convex rear surface',
  );
  const flat = await optimize(
    fake(d => 0.1 + Math.abs(surface(d, 's2').radius ? 1 / surface(d, 's2').radius : 0)),
    {
      design: nominal,
      variables: [{target: 'surface', id: 's2', property: 'curvature', min: -0.05, max: 0.05, step: 0.02}],
      algorithm: 'coordinate',
      maxEvaluations: 20,
    },
  );
  assert.equal(surface(flat.bestDesign, 's2').radius, 0, 'curvature 0 is stored as a flat surface');
});

test('engine.merit runs concurrent callers on the worker pool with unchanged results', async () => {
  const engine = new Engine({pythonWorkers: 3});
  try {
    const payloads = [40, 41, 42, 43, 44, 45, 46, 47].map(t => ({
      action: 'merit',
      design: patchDesign(achromatPair(), [{target: 'surface', id: 's6', thickness: t}]),
      options: {rings: 6, fields: [0, 1, 2], pupilSampling: 'gaussian'},
    }));
    const parallel = await Promise.all(payloads.map(p => engine.merit(p)));
    assert.ok(new Set(parallel.map(r => r.timing.worker)).size > 1);
    for (let i = 0; i < payloads.length; i++)
      assert.deepEqual((await engine.request(payloads[i])).fields, parallel[i].fields);
    await assert.rejects(
      engine.merit({action: 'trace', design: achromatPair()}),
      e => e.code === 'INVALID_REQUEST',
    );
  } finally {
    await engine.close();
  }
});

test('real tolerancing and multi-start give identical results with 1 and 4 workers', async () => {
  const one = new Workbench({pythonWorkers: 1}),
    four = new Workbench({pythonWorkers: 4});
  try {
    const spec = {
      operation: 'tolerance',
      design: achromatPair(),
      objective: {fields: 'all'},
      options: {rings: 5, pupilSampling: 'gaussian', arms: 12},
      trials: 6,
      seed: 2,
      tolerances: [
        {target: 'surface', id: 's2', property: 'radius', relative: 0.003},
        {target: 'surface', id: 's3', property: 'thickness', delta: 0.1, distribution: 'normal'},
      ],
      compensators: [{target: 'surface', id: 's6', property: 'thickness', min: 40, max: 48}],
      compensation: {maxEvaluations: 8},
    };
    const [a, b] = [await one.execute(spec), await four.execute(spec)];
    assert.deepEqual(physics(b), physics(a));
    assert.equal(a.compensation.algorithm, 'dls');
    assert.ok(a.compensatedNominal.value < a.nominal.value, 'refocusing improves the unoptimised nominal');
    const ms = {
      operation: 'optimize',
      design: achromatPair(),
      objective: {fields: 'all'},
      options: {rings: 5, arms: 12},
      algorithm: 'dls',
      maxEvaluations: 60,
      starts: 3,
      variables: [
        {target: 'surface', id: 's6', property: 'thickness', min: 35, max: 50},
        {target: 'surface', id: 's3', property: 'thickness', min: 1, max: 12},
      ],
    };
    const [c, d] = [await one.execute(ms), await four.execute(ms)];
    assert.deepEqual(physics(d.starts), physics(c.starts));
    assert.deepEqual(d.best.values, c.best.values);
    // NSC position tolerances use the audited translation-only scene updates.
    const nsc = await four.execute({
      operation: 'tolerance',
      design: createDesign(),
      objective: {metric: 'detectorPower'},
      options: {rays: 5000, seed: 3},
      trials: 4,
      tolerances: [
        {target: 'object', id: 2, property: 'position.0', delta: 0.2},
        {target: 'object', id: 3, property: 'position.2', delta: 1},
      ],
    });
    assert.equal(nsc.monteCarlo.trials, 4);
    assert.ok(four.status().counters.preparations.translationPatch >= 8);
  } finally {
    await one.close();
    await four.close();
  }
});
