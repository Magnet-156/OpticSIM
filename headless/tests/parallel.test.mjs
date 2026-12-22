// Parallel Python workers must not change any result: every batched path is
// compared bit for bit between one worker and several.
import test from 'node:test';
import assert from 'node:assert/strict';
import {Workbench} from '../headless/api.mjs';
import {Engine} from '../headless/engine.mjs';
import {createDesign, patchDesign} from '../headless/design.mjs';
import {achromatPair} from './helpers/designs.mjs';

/** Drop wall-clock fields; everything else must match exactly. */
function physics(value) {
  if (Array.isArray(value)) return value.map(physics);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !['timing', 'elapsedMs', 'engineMs', 'ms'].includes(key))
        .map(([key, v]) => [key, physics(v)]),
    );
  return value;
}
async function withWorkbenches(counts, fn) {
  const benches = counts.map(pythonWorkers => new Workbench({pythonWorkers}));
  try {
    return await fn(...benches);
  } finally {
    await Promise.all(benches.map(wb => wb.close()));
  }
}
const achromatVariables = [
  {target: 'surface', id: 's6', property: 'thickness', min: 35, max: 50, step: 2},
  {target: 'surface', id: 's3', property: 'thickness', min: 1, max: 12, step: 1},
  {target: 'surface', id: 's2', property: 'radius', min: 30, max: 70, step: 4},
  {target: 'surface', id: 's5', property: 'radius', min: -70, max: -30, step: 4},
];
const achromatSpec = {
  objective: {fields: 'all'},
  options: {rings: 6, pupilSampling: 'gaussian', arms: 12},
  constraints: {minCenterThickness: 1, minEdgeThickness: 1, minEdgeAirGap: 0.5},
};

test('evaluate and sweep: identical results with 1 and 4 workers, including robust aiming and invalid candidates', async () => {
  await withWorkbenches([1, 4], async (one, four) => {
    const points = [];
    for (const t of [38, 41, 44, 47]) for (const gap of [1.2, 3, 8]) points.push([t, gap]);
    const evaluate = {
      operation: 'evaluate',
      design: achromatPair(),
      variables: achromatVariables.slice(0, 2),
      points,
      ...achromatSpec,
      constraints: {...achromatSpec.constraints, minAirGap: 2},
    };
    const [a, b] = [await one.execute(evaluate), await four.execute(evaluate)];
    assert.deepEqual(physics(b), physics(a));
    assert.ok(
      a.results.some(r => r.constraintViolations?.[0]?.constraint === 'minAirGap'),
      'a 1.2 mm air gap violates minAirGap',
    );
    assert.ok(a.results.filter(r => r.valid).length >= 8);
    const robust = patchDesign(createDesign({preset: 'singlet'}), [{target: 'system', aiming: 'robust'}]);
    const sweep = {
      operation: 'sweep',
      design: robust,
      variable: {target: 'surface', id: 's1', property: 'radius', min: 30, max: 80},
      values: [35, 40, 45, 50, 55, 60, 45, 70],
      objective: {fields: 'all'},
      options: {rings: 6},
    };
    const [c, d] = [await one.execute(sweep), await four.execute(sweep)];
    assert.deepEqual(physics(d), physics(c));
    assert.equal(c.evaluations, 7); // baseline (radius 50) + six new unique values
    assert.equal(four.status().python.workers.running, 4);
  });
});

test('coordinate and DLS optimisation: identical evaluation histories with 1 and 4 workers', async () => {
  await withWorkbenches([1, 4], async (one, four) => {
    for (const algorithm of ['coordinate', 'dls']) {
      const request = {
        operation: 'optimize',
        design: achromatPair(),
        variables: achromatVariables,
        ...achromatSpec,
        algorithm,
        maxEvaluations: 60,
      };
      const [a, b] = [await one.execute(request), await four.execute(request)];
      assert.deepEqual(physics(b.history), physics(a.history), algorithm);
      assert.deepEqual(b.best.values, a.best.values);
      assert.equal(b.best.value, a.best.value);
      assert.equal(b.reason, a.reason);
      if (algorithm === 'dls') assert.deepEqual(physics(b.iterations), physics(a.iterations));
    }
    // The documented single-field example is unchanged by batching.
    const singlet = patchDesign(createDesign({preset: 'singlet'}), [
      {target: 'surface', id: 's2', thickness: 40},
    ]);
    const example = await four.execute({
      operation: 'optimize',
      design: singlet,
      variables: [{target: 'surface', id: 's2', property: 'thickness', min: 35, max: 60, step: 4}],
      options: {rings: 8, seed: 42},
      maxEvaluations: 35,
    });
    assert.equal(example.evaluations, 31);
    assert.equal(example.best.value, 0.02877567695610366);
  });
});

test('verification levels are batched with identical results', async () => {
  await withWorkbenches([1, 3], async (one, three) => {
    const request = {
      operation: 'verify',
      design: achromatPair(),
      objective: {fields: 'all'},
      options: {rings: 6},
    };
    const [a, b] = [await one.execute(request), await three.execute(request)];
    assert.deepEqual(physics(b), physics(a));
    assert.ok(a.quadratureReference.hexapolarBias > 0);
  });
});

const merit = (design, rings = 6) => ({action: 'merit', design, options: {rings, fields: [0, 1, 2]}});

test('requestBatch spreads work, isolates failing items and keeps input order', async () => {
  const engine = new Engine({pythonWorkers: 3});
  try {
    const good = achromatPair(),
      bad = patchDesign(good, [{target: 'surface', id: 's2', material: 'NO_SUCH_GLASS'}]);
    const payloads = [
      good,
      bad,
      ...[40, 41, 42, 43, 44].map(t => patchDesign(good, [{target: 'surface', id: 's6', thickness: t}])),
    ].map(d => merit(d));
    const replies = await engine.requestBatch(payloads);
    assert.equal(replies.length, payloads.length);
    assert.equal(replies[1].ok, false);
    assert.equal(replies[1].error.code, 'PHYSICS_REJECTED');
    assert.ok(replies.filter((_, i) => i !== 1).every(r => r.ok));
    const workers = new Set(replies.filter(r => r.ok).map(r => r.result.timing.worker));
    assert.ok(workers.size > 1, `workers used: ${[...workers]}`);
    const serial = await engine.request(payloads[4]);
    assert.deepEqual(replies[4].result.fields, serial.fields);
    // Non-merit requests in a batch run one by one on the primary runtime.
    const mixed = await engine.requestBatch([
      {action: 'trace', design: createDesign(), options: {rays: 500, seed: 1}},
      merit(good),
    ]);
    assert.ok(mixed.every(r => r.ok));
    await assert.rejects(engine.requestBatch('not an array'), e => e.code === 'INVALID_REQUEST');
  } finally {
    await engine.close();
  }
});

test('a crashed worker fails only its in-flight item; timeouts restart only the affected workers', async () => {
  const engine = new Engine({pythonWorkers: 3, backend: 'reference'});
  try {
    await engine.warmup({workers: true, compiled: false});
    const heavy = Array.from({length: 9}, (_, k) =>
      merit(patchDesign(achromatPair(), [{target: 'surface', id: 's6', thickness: 40 + k}]), 60),
    );
    setTimeout(() => engine.runtimes[2].child?.kill('SIGKILL'), 150);
    const replies = await engine.requestBatch(heavy);
    const failed = replies.filter(r => !r.ok);
    assert.equal(failed.length, 1, JSON.stringify(failed.map(f => f.error.message)));
    assert.equal(failed[0].error.code, 'ENGINE_CRASHED');
    assert.equal(failed[0].error.retryable, true);
    assert.ok(
      (await engine.requestBatch(heavy.slice(0, 4))).every(r => r.ok),
      'the crashed worker restarts on demand',
    );
    const timed = await engine.requestBatch(heavy.slice(0, 6), {timeoutMs: 5});
    assert.ok(timed.some(r => !r.ok && r.error.code === 'TIMEOUT'));
    assert.ok((await engine.requestBatch(heavy.slice(0, 3))).every(r => r.ok));
    assert.ok(engine.status().counters.restarts >= 2);
  } finally {
    await engine.close();
  }
});
