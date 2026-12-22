import test from 'node:test';
import assert from 'node:assert/strict';
import {createDesign, patchDesign} from '../headless/design.mjs';
import {optimize, sweep, evaluateCandidates, verifyDesign} from '../headless/search.mjs';
import {constraintViolations, sequentialGeometry, surfaceSag} from '../headless/geometry.mjs';
import {Workbench} from '../headless/api.mjs';
import {achromatPair} from './helpers/designs.mjs';

const surface = (design, id) => design.surfaces.find(s => s.id === id);
/** Fake sequential engine: fn(design, field, rings) -> {rms, lost?, launched?}. */
function seqEngine(fn) {
  const calls = [];
  return {
    calls,
    async request(request) {
      calls.push(structuredClone(request));
      if (request.action !== 'merit') throw new Error('unexpected action ' + request.action);
      return {
        fields: request.options.fields.map(field => {
          const r = fn(request.design, field, request.options.rings);
          const launched = r.launched ?? 100,
            lost = r.lost ?? 0;
          return {
            field,
            metrics: {rms: r.rms, launched, lost},
            spots: [{wavelength: 0.55, weight: 1, launched, lost}],
          };
        }),
      };
    },
  };
}

test('multi-field objectives combine field RMS by weighted quadratic mean, mean or max', async () => {
  const design = createDesign({preset: 'singlet'}); // two fields
  const engine = seqEngine((d, field) => ({rms: field === 0 ? 3 : 4}));
  const variable = {target: 'surface', id: 's2', property: 'thickness', min: 40, max: 50};
  const results = {};
  for (const combine of ['rms', 'mean', 'max']) {
    const r = await evaluateCandidates(engine, {
      design,
      variables: [variable],
      points: [[45]],
      objective: {fields: 'all', combine, fieldWeights: [1, 3]},
    });
    results[combine] = r.baseline.value;
    assert.deepEqual(
      r.baseline.fields.map(f => f.rms),
      [3, 4],
    );
  }
  assert.equal(results.rms, Math.sqrt((9 + 3 * 16) / 4));
  assert.equal(results.mean, (3 + 12) / 4);
  assert.equal(results.max, 4);
  const single = await evaluateCandidates(engine, {design, variables: [variable], points: [[45]]});
  assert.equal(single.baseline.value, 3);
  assert.match(single.objective.coverageWarning, /field\(s\) 0 of 2/);
  await assert.rejects(
    evaluateCandidates(engine, {design, variables: [variable], points: [[45]], objective: {fields: [0, 5]}}),
    e => e.code === 'INVALID_SEARCH',
  );
  await assert.rejects(
    evaluateCandidates(engine, {
      design,
      variables: [variable],
      points: [[45]],
      objective: {fields: 'all'},
      options: {field: 1},
    }),
    /not both/,
  );
});

test('losing rays in any objective field is infeasible by default', async () => {
  const design = createDesign({preset: 'singlet'}),
    initial = surface(design, 's2').thickness;
  // Off-axis field clips at every other position while the on-axis spot improves.
  const engine = seqEngine((d, field) => {
    const moved = surface(d, 's2').thickness !== initial;
    return {rms: moved ? 1 : 2, lost: moved && field === 1 ? 10 : 0};
  });
  const result = await optimize(engine, {
    design,
    variables: [{target: 'surface', id: 's2', property: 'thickness', min: 40, max: 50}],
    objective: {fields: 'all'},
    maxEvaluations: 6,
  });
  assert.equal(result.improved, false);
  assert.ok(result.history.slice(1).every(row => !row.valid && /Throughput|retention/.test(row.reason)));
});

test('geometry constraints reject candidates before tracing and validate the baseline', async () => {
  const design = createDesign({preset: 'singlet'});
  const engine = seqEngine(d => ({rms: Math.abs(surface(d, 's1').thickness - 1)}));
  const variable = {target: 'surface', id: 's1', property: 'thickness', min: 0.5, max: 8, step: 2};
  const result = await optimize(engine, {
    design,
    variables: [variable],
    constraints: {minCenterThickness: 3, minEdgeThickness: 1},
    maxEvaluations: 20,
  });
  const traced = engine.calls.map(c => surface(c.design, 's1').thickness);
  assert.ok(
    traced.every(t => t >= 3),
    `traced thicknesses ${traced}`,
  );
  // Edge thickness = t - 2 sag(12.5 mm) binds first: t >= 1 + 2(50 - sqrt(2500 - 156.25)).
  const limit = 1 + 2 * (50 - Math.sqrt(2500 - 12.5 ** 2));
  assert.ok(result.history.some(row => row.constraintViolations?.[0]?.constraint === 'minEdgeThickness'));
  assert.ok(traced.every(t => t >= limit - 1e-12));
  assert.ok(surface(result.bestDesign, 's1').thickness >= limit);
  await assert.rejects(
    optimize(engine, {design, variables: [variable], constraints: {minCenterThickness: 6}}),
    e => e.code === 'INFEASIBLE_BASELINE' && /centre/.test(e.message),
  );
  await assert.rejects(
    optimize(engine, {design, variables: [variable], constraints: {minWidth: 1}}),
    e => e.code === 'INVALID_SEARCH',
  );
});

test('sag and edge thickness follow the conic and even-asphere definitions', () => {
  assert.ok(
    Math.abs(
      surfaceSag({type: 'STANDARD', radius: 50, conic: 0, params: []}, 5) - (50 - Math.sqrt(2500 - 25)),
    ) < 1e-14,
  );
  assert.ok(
    Math.abs(surfaceSag({type: 'STANDARD', radius: 50, conic: -1, params: []}, 5) - 25 / 100) < 1e-15,
  );
  assert.equal(
    surfaceSag({type: 'EVENASPH', radius: 0, conic: 0, params: [0.01, 0.001]}, 2),
    0.01 * 4 + 0.001 * 16,
  );
  assert.ok(Number.isNaN(surfaceSag({type: 'STANDARD', radius: 5, conic: 0, params: []}, 6)));
  const geometry = sequentialGeometry(createDesign({preset: 'singlet'}));
  const sag = 50 - Math.sqrt(2500 - 12.5 ** 2);
  assert.ok(Math.abs(geometry.elements[0].edge - (5 - 2 * sag)) < 1e-12);
  assert.ok(Math.abs(geometry.totalTrack - (5 + 46.6333)) < 1e-12);
  // The doublet preset's first element cannot exist at its declared 12.5 mm semi-diameter.
  const doublet = constraintViolations(createDesign({preset: 'doublet'}), {minEdgeThickness: 0});
  assert.equal(doublet[0].where, 'N-BK7 s1->s2 edge');
  assert.ok(doublet[0].actual < -3);
});

function valley(d) {
  const u = (surface(d, 's1').radius - 50) / 10,
    v = (surface(d, 's2').thickness - 45) / 5;
  return {rms: 1e-3 + 100 * (u - v) ** 2 + (u + v - 1) ** 2};
}
const valleyVariables = [
  {target: 'surface', id: 's1', property: 'radius', min: 20, max: 80, step: 8},
  {target: 'surface', id: 's2', property: 'thickness', min: 35, max: 60, step: 4},
];

test('pattern search follows a coupled valley better than coordinate search at the same budget', async () => {
  const design = patchDesign(createDesign({preset: 'singlet'}), [
    {target: 'surface', id: 's1', radius: 35},
    {target: 'surface', id: 's2', thickness: 38},
  ]);
  const coordinate = await optimize(seqEngine(valley), {
    design,
    variables: valleyVariables,
    maxEvaluations: 80,
  });
  const pattern = await optimize(seqEngine(valley), {
    design,
    variables: valleyVariables,
    maxEvaluations: 80,
    algorithm: 'pattern',
  });
  assert.equal(pattern.algorithm, 'pattern');
  assert.ok(pattern.evaluations <= 80 && coordinate.evaluations <= 80);
  assert.ok(
    pattern.best.value < coordinate.best.value,
    `pattern ${pattern.best.value} vs coordinate ${coordinate.best.value}`,
  );
  for (const r of [pattern, coordinate])
    assert.ok(
      r.history.every(row =>
        row.values.every((v, i) => v >= valleyVariables[i].min && v <= valleyVariables[i].max),
      ),
    );
});

test('objective tolerance and time budgets stop searches with explicit reasons; reports can resume', async () => {
  const design = patchDesign(createDesign({preset: 'singlet'}), [
    {target: 'surface', id: 's1', radius: 35},
    {target: 'surface', id: 's2', thickness: 38},
  ]);
  const stalled = await optimize(seqEngine(valley), {
    design,
    variables: valleyVariables,
    maxEvaluations: 500,
    objectiveTolerance: 0.2,
  });
  assert.equal(stalled.reason, 'objective-tolerance');
  const slow = seqEngine(valley),
    request = slow.request;
  slow.request = async r => {
    await new Promise(resolve => setTimeout(resolve, 15));
    return request(r);
  };
  const timed = await optimize(slow, {
    design,
    variables: valleyVariables,
    maxEvaluations: 500,
    maxTimeMs: 100,
  });
  assert.equal(timed.reason, 'time-budget');
  assert.ok(timed.evaluations < 20);
  const first = await optimize(seqEngine(valley), {design, variables: valleyVariables, maxEvaluations: 15});
  const resumed = await optimize(seqEngine(valley), {
    design: first.bestDesign,
    variables: first.resume.variables,
    maxEvaluations: 60,
  });
  assert.equal(resumed.baseline.value, first.best.value);
  assert.ok(resumed.best.value <= first.best.value);
  assert.deepEqual(
    resumed.variables.map(v => v.step),
    first.final.steps.map((s, i) =>
      Math.min(
        valleyVariables[i].max - valleyVariables[i].min,
        Math.max(s, (valleyVariables[i].max - valleyVariables[i].min) * 2e-5),
      ),
    ),
  );
});

test('evaluate ranks explicit points and edit candidates under one feasibility policy', async () => {
  const design = createDesign({preset: 'singlet'});
  const engine = seqEngine(d => ({
    rms: Math.abs(surface(d, 's2').thickness - 47),
    lost: surface(d, 's2').thickness > 55 ? 50 : 0,
  }));
  const byPoints = await evaluateCandidates(engine, {
    design,
    variables: [{target: 'surface', id: 's2', property: 'thickness', min: 30, max: 70}],
    points: [[40], [47], [60]],
  });
  assert.deepEqual(byPoints.ranking, [1, 0]);
  assert.equal(byPoints.results[2].valid, false);
  assert.equal(byPoints.best.index, 1);
  assert.equal(surface(byPoints.bestDesign, 's2').thickness, 47);
  const byEdits = await evaluateCandidates(engine, {
    design,
    candidates: [
      {label: 'near', edits: [{target: 'surface', id: 's2', thickness: 46}]},
      {label: 'bad', edits: [{target: 'surface', id: 'nope', thickness: 46}]},
    ],
  });
  assert.equal(byEdits.results[0].label, 'near');
  assert.equal(byEdits.best.index, 0);
  assert.equal(byEdits.improvedOnBaseline, false); // baseline 46.63 is closer to 47 than 46
  const worse = await evaluateCandidates(engine, {
    design,
    variables: [{target: 'surface', id: 's2', property: 'thickness', min: 30, max: 70}],
    points: [[30], [35]],
  });
  assert.equal(worse.best.index, 1, 'best candidate is reported even when the baseline is better');
  assert.equal(worse.improvedOnBaseline, false);
  assert.equal(byEdits.results[1].valid, false);
  assert.match(byEdits.results[1].reason, /No surface/);
  await assert.rejects(
    evaluateCandidates(engine, {design, candidates: [], points: [[1]]}),
    e => e.code === 'INVALID_SEARCH',
  );
});

test('verification re-measures at denser sampling and confirms or rejects an improvement', async () => {
  const design = createDesign({preset: 'singlet'});
  // RMS converges as rings increase; the optimum is the same at all samplings.
  const engine = seqEngine((d, field, rings) => ({
    rms: Math.abs(surface(d, 's2').thickness - 47) + 0.01 + 0.08 / rings,
  }));
  const verified = await verifyDesign(engine, {design, options: {rings: 8}});
  assert.deepEqual(
    verified.levels.map(l => l.rings),
    [8, 16, 32],
  );
  assert.equal(verified.allFields.fields.length, 2);
  const result = await optimize(engine, {
    design,
    variables: [{target: 'surface', id: 's2', property: 'thickness', min: 40, max: 50}],
    maxEvaluations: 25,
    verify: true,
  });
  assert.equal(result.verification.improvementConfirmed, true);
  // A gain that exists only at coarse sampling is not confirmed.
  const coarse = seqEngine((d, field, rings) => ({
    rms:
      rings <= 8
        ? Math.abs(surface(d, 's2').thickness - 47) + 1
        : Math.abs(surface(d, 's2').thickness - 40) + 1,
  }));
  const misleading = await optimize(coarse, {
    design: patchDesign(design, [{target: 'surface', id: 's2', thickness: 41}]),
    variables: [{target: 'surface', id: 's2', property: 'thickness', min: 40, max: 50}],
    maxEvaluations: 25,
    verify: true,
  });
  assert.equal(misleading.improved, true);
  assert.equal(misleading.verification.improvementConfirmed, false);
});

test('real multi-field optimisation of an achromat pair, verified at higher sampling', async () => {
  const wb = new Workbench();
  try {
    const design = achromatPair();
    const report = await wb.execute({
      operation: 'optimize',
      design,
      algorithm: 'pattern',
      variables: [
        {target: 'surface', id: 's6', property: 'thickness', min: 35, max: 50, step: 2},
        {target: 'surface', id: 's3', property: 'thickness', min: 2, max: 10, step: 1},
      ],
      objective: {fields: 'all'},
      constraints: {minEdgeAirGap: 0.5, minEdgeThickness: 1},
      options: {rings: 6},
      maxEvaluations: 40,
      verify: {rings: [6, 12]},
    });
    assert.equal(report.objective.fields.length, 3);
    assert.ok(
      report.best.value < report.baseline.value * 0.8,
      JSON.stringify([report.baseline.value, report.best.value]),
    );
    assert.ok(report.best.fields.every(f => f.throughput === 1));
    assert.equal(report.verification.improvementConfirmed, true);
    assert.equal(report.verification.best.allFields.fields.length, 3);
    assert.ok(
      report.verification.best.quadratureReference.hexapolarBias > 0,
      'hexapolar RMS converges from above',
    );
    assert.deepEqual(constraintViolations(report.bestDesign, report.constraints), []);
  } finally {
    await wb.close();
  }
});

test('real NSC detector search reuses audited placement updates and verifies seeds and grid resolution', async () => {
  const wb = new Workbench();
  try {
    const design = patchDesign(createDesign(), [
      {target: 'object', id: 1, parameters: {6: 3, 7: 3}},
      {target: 'object', id: 3, parameters: {1: 2, 2: 2, 3: 256, 4: 256}},
    ]);
    const report = await wb.execute({
      operation: 'optimize',
      design,
      variables: [{target: 'object', id: 3, property: 'position.2', min: 55, max: 75, step: 4}],
      objective: {metric: 'detectorRms'},
      options: {rays: 20000, seed: 5},
      maxEvaluations: 16,
      verify: {seeds: 3, rayMultiplier: 2},
    });
    assert.ok(report.best.value < report.baseline.value);
    assert.ok(
      report.history.slice(1).every(row => row.preparation === 'translation-patch'),
      JSON.stringify(report.history.map(r => r.preparation)),
    );
    assert.deepEqual(report.objective.resolution.pixelPitch, [4 / 256, 4 / 256]);
    assert.ok(Number.isFinite(report.best.detector.rmsInPixels));
    const best = report.verification.best;
    assert.equal(best.samples.length, 3);
    assert.deepEqual(
      best.samples.map(s => s.seed),
      [5, 6, 7],
    );
    assert.equal(best.options.rays, 40000);
    assert.deepEqual(best.detectorResolution.doubled, [512, 512]);
    assert.ok(Number.isFinite(best.detectorResolution.relativeChange));
    assert.equal(typeof report.verification.improvementConfirmed, 'boolean');
    const counters = wb.status().counters.preparations;
    assert.ok(counters.translationPatch >= report.evaluations - 1, JSON.stringify(counters));
  } finally {
    await wb.close();
  }
});

test('sequential searches can use Gaussian pupil sampling end to end', async () => {
  const wb = new Workbench();
  try {
    const report = await wb.execute({
      operation: 'optimize',
      design: achromatPair(),
      variables: [{target: 'surface', id: 's6', property: 'thickness', min: 35, max: 50, step: 2}],
      objective: {fields: 'all'},
      options: {rings: 6, pupilSampling: 'gaussian', arms: 12},
      maxEvaluations: 25,
      verify: {rings: [6, 10]},
    });
    assert.match(report.objective.measurement, /Gaussian-quadrature/);
    assert.ok(report.best.value < report.baseline.value);
    assert.ok(
      report.verification.best.relativeChange < 1e-9,
      `quadrature converged: ${report.verification.best.relativeChange}`,
    );
    assert.equal(report.verification.best.quadratureReference, undefined);
    await assert.rejects(
      wb.execute({
        operation: 'optimize',
        design: achromatPair(),
        variables: [{target: 'surface', id: 's6', property: 'thickness', min: 35, max: 50}],
        options: {pupilSampling: 'fancy'},
      }),
      e => e.code === 'INVALID_OPTIONS',
    );
  } finally {
    await wb.close();
  }
});
