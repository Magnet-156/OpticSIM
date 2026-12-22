import test from 'node:test';
import assert from 'node:assert/strict';
import {createDesign} from '../headless/design.mjs';
import {optimize, sweep, summarizeResult} from '../headless/search.mjs';

const sequential = () => createDesign({preset: 'singlet'});
const variable = {target: 'surface', id: 's2', property: 'thickness', min: 20, max: 70, step: 10};
const thickness = design => design.surfaces.find(surface => surface.id === 's2').thickness;
const trace = (rms, lost = 0) => ({
  metrics: {rms, launched: 100, lost},
  spots: [{wavelength: 0.5875618, launched: 100, lost}],
  elapsedMs: 1,
});
// Sequential searches request per-field spot metrics ('merit'); answer them
// with the same synthetic trace for every requested field.
function fakeEngine(fn = design => trace((thickness(design) - 40) ** 2)) {
  const calls = [];
  return {
    calls,
    async request(request) {
      calls.push(structuredClone(request));
      const result = fn(request.design, request.options);
      if (request.action !== 'merit') return result;
      return {
        fields: request.options.fields.map(field => ({
          field,
          metrics: result.metrics,
          spots: result.spots ?? [],
        })),
      };
    },
  };
}

test('bounded search improves the objective without mutating the design or changing the seed', async () => {
  const engine = fakeEngine(),
    design = sequential(),
    before = structuredClone(design);
  const result = await optimize(engine, {
    design,
    variables: [variable],
    options: {seed: 123},
    maxEvaluations: 35,
  });
  assert(result.improved);
  assert(result.best.value < result.baseline.value);
  assert(Math.abs(thickness(result.bestDesign) - 40) < 0.01);
  assert.deepEqual(design, before);
  assert(result.evaluations <= 35);
  assert.equal(result.evaluations, engine.calls.length);
  // Sequential pupil sampling is deterministic: every candidate uses identical rings/fields; the seed is recorded.
  assert.equal(result.options.seed, 123);
  assert(
    engine.calls.every(
      call =>
        call.action === 'merit' && call.options.rings === 8 && JSON.stringify(call.options.fields) === '[0]',
    ),
  );
  assert(engine.calls.every(call => thickness(call.design) >= 20 && thickness(call.design) <= 70));
});

test('a smaller spot obtained by clipping rays is infeasible by default', async () => {
  const design = sequential(),
    initial = thickness(design);
  const engine = fakeEngine(d => (thickness(d) === initial ? trace(10) : trace(0.01, 80)));
  const result = await optimize(engine, {design, variables: [variable], maxEvaluations: 7});
  assert.equal(result.improved, false);
  assert.equal(result.best.value, 10);
  assert(result.history.slice(1).every(row => !row.valid && /Throughput/.test(row.reason)));
});

test('explicit throughput permits a declared trade-off', async () => {
  const design = sequential(),
    initial = thickness(design);
  const engine = fakeEngine(d => (thickness(d) === initial ? trace(10) : trace(0.01, 20)));
  const result = await optimize(engine, {
    design,
    variables: [variable],
    objective: {minThroughput: 0.75},
    maxEvaluations: 5,
  });
  assert.equal(result.improved, true);
  assert.equal(result.best.value, 0.01);
});

test('losing one wavelength is rejected even when aggregate ray retention is unchanged', async () => {
  const design = sequential(),
    initial = thickness(design);
  const engine = fakeEngine(d => ({
    metrics: {rms: thickness(d) === initial ? 10 : 1, launched: 200, lost: 50},
    spots: [
      {wavelength: 0.5, launched: 100, lost: thickness(d) === initial ? 0 : 50},
      {wavelength: 0.6, launched: 100, lost: thickness(d) === initial ? 50 : 0},
    ],
  }));
  const result = await optimize(engine, {design, variables: [variable], maxEvaluations: 5});
  assert.equal(result.improved, false);
  assert(result.history.slice(1).every(row => /wavelength/.test(row.reason)));
});

test('invalid, no-hit, NaN and thrown candidate traces cannot win', async () => {
  const design = sequential(),
    initial = thickness(design);
  for (const bad of [
    () => trace(0, 100),
    () => trace(NaN),
    () => {
      throw new Error('Invalid geometry');
    },
  ]) {
    const engine = fakeEngine(d => (thickness(d) === initial ? trace(10) : bad()));
    const result = await optimize(engine, {design, variables: [variable], maxEvaluations: 5});
    assert.equal(result.improved, false);
    assert(result.history.slice(1).every(row => !row.valid));
  }
});

test('up-front validation prevents traces for invalid bounds, duplicate variables and excessive budget', async () => {
  const engine = fakeEngine(),
    design = sequential();
  for (const input of [
    {variables: [{...variable, min: 50, max: 40}]},
    {variables: [{...variable, min: 1, max: 2}]},
    {variables: [variable, variable]},
    {variables: [variable], maxEvaluations: 1001},
    {variables: [variable], tolerance: 0},
    {variables: [variable], options: {seed: 1.5}},
  ])
    await assert.rejects(optimize(engine, {design, ...input}));
  assert.equal(engine.calls.length, 0);
});

test('evaluation budget includes the baseline and is never exceeded', async () => {
  const engine = fakeEngine();
  const result = await optimize(engine, {design: sequential(), variables: [variable], maxEvaluations: 2});
  assert.equal(result.evaluations, 2);
  assert.equal(engine.calls.length, 2);
  assert.equal(result.reason, 'evaluation-budget');
});

test('sweep reports candidate failures, deduplicates repeated values and selects the best valid design', async () => {
  const engine = fakeEngine(d => {
    if (thickness(d) === 30) throw new Error('Intersecting surfaces');
    return trace((thickness(d) - 40) ** 2);
  });
  const result = await sweep(engine, {design: sequential(), variable, values: [30, 40, 50, 40]});
  assert.equal(result.results.length, 4);
  assert.equal(result.results[0].valid, false);
  assert.equal(result.best.parameterValue, 40);
  assert.equal(thickness(result.bestDesign), 40);
  assert.equal(engine.calls.length, 4); // baseline plus three unique values
});

test('infeasible baseline sweep is diagnostic until an explicit throughput floor is supplied', async () => {
  const design = sequential(),
    initial = thickness(design);
  const engine = fakeEngine(d => (thickness(d) === initial ? trace(0, 100) : trace(1)));
  const diagnostic = await sweep(engine, {design, variable, values: [40]});
  assert.equal(diagnostic.best, null);
  assert.equal(diagnostic.results[0].valid, true);
  assert.match(diagnostic.warning, /diagnostic/);
  const selected = await sweep(engine, {design, variable, values: [40], objective: {minThroughput: 0.9}});
  assert.equal(selected.best.parameterValue, 40);
});

test('NSC detector objectives require hits and power, and preserve capture', async () => {
  const design = createDesign({preset: 'nsc-singlet'});
  const v = {target: 'object', id: 3, property: 'position.2', min: 40, max: 90, step: 10};
  const z = d =>
    Number(
      d.objects
        .find(o => o.index === 3)
        .raw.find(line => /^\s*NSOP\s/i.test(line))
        .trim()
        .split(/\s+/)[3],
    );
  const initial = z(design);
  const engine = fakeEngine(d => ({
    metrics: {inputPower: 1, launched: 100},
    detectors: [
      {
        object: 3,
        hits: z(d) === initial ? 90 : 2,
        power: z(d) === initial ? 0.9 : 0.02,
        rmsRadius: z(d) === initial ? 1 : 0,
      },
    ],
  }));
  const result = await optimize(engine, {design, variables: [v], maxEvaluations: 5});
  assert.equal(result.improved, false);
  assert.equal(result.objective.metric, 'detectorRms');
  assert.equal(result.objective.detector, 3);
  assert.equal(result.objective.minThroughput, 0.9);
});

test('detector resolution and source ray counts cannot be search variables', async () => {
  const engine = fakeEngine(),
    design = createDesign({preset: 'nsc-singlet'});
  await assert.rejects(
    optimize(engine, {
      design,
      variables: [{target: 'object', id: 3, property: 'parameter.3', min: 1, max: 1024}],
    }),
    /sampling/,
  );
  await assert.rejects(
    optimize(engine, {
      design,
      variables: [{target: 'object', id: 1, property: 'parameter.2', min: 1, max: 100000}],
    }),
    /ray count/,
  );
  assert.equal(engine.calls.length, 0);
});

test('summary omits large arrays but retains validity metrics', () => {
  const result = {
    metrics: {rms: 1},
    paths: new Array(100),
    detectors: [{object: 3, hits: 100, power: 1, rmsRadius: 0.1, grid: new Array(100)}],
  };
  const summary = summarizeResult(result);
  assert(!Object.hasOwn(summary, 'paths'));
  assert(!Object.hasOwn(summary.detectors[0], 'grid'));
  assert.equal(summary.detectors[0].hits, 100);
  assert.equal(summarizeResult(result, {detail: 'full'}), result);
});
