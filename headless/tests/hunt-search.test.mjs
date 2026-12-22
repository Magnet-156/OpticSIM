// Regression tests for the December 2026 bug hunt: optimiser (O1-O5),
// tolerancing (T1, T2) and solves (S1). Each test reproduces one reported
// defect with a fake engine, so no Python is needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createDesign} from '../headless/design.mjs';
import {optimize, sweep, evaluateCandidates} from '../headless/search.mjs';
import {tolerance} from '../headless/tolerance.mjs';
import {prepareSolves, paraxialEfl} from '../headless/solves.mjs';
import {OwbError} from '../headless/errors.mjs';

const surface = (design, id) => design.surfaces.find(s => s.id === id);
const singlet = createDesign({preset: 'singlet'});
const T = d => surface(d, 's2').thickness;
const gap = {target: 'surface', id: 's2', property: 'thickness', min: 20, max: 70, step: 10};

/** Fake sequential engine: rms(design) for every field; optional ray loss and
 * a hook that runs before each answer and may throw. */
function fake(rms, {lost = () => 0, before = () => {}} = {}) {
  const calls = [];
  return {
    calls,
    async request(request) {
      calls.push(request);
      await before(request, calls.length);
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
/** Fake NSC engine: power(design) on detector object 3 for 1 W launched. */
const nscSinglet = createDesign({preset: 'nsc-singlet'});
const detectorZ = d =>
  Number(
    d.objects
      .find(o => o.index === 3)
      .raw.find(line => /^\s*NSOP\s/i.test(line))
      .trim()
      .split(/\s+/)[3],
  );
function fakeNsc(power, {fiber = false} = {}) {
  const calls = [];
  return {
    calls,
    async request(request) {
      calls.push(request);
      const p = power(request.design);
      return {
        metrics: {inputPower: 1, launched: 1000, unresolvedPower: 0},
        detectors: [
          {object: 3, hits: 100, power: p, rmsRadius: 1, ...(fiber ? {fiber: {acceptedPower: p / 2}} : {})},
        ],
      };
    },
  };
}
const TIMEOUT_HINT = 'Use fewer rings or fields, or raise timeoutMs.';
const timeout = () =>
  new OwbError('TIMEOUT', 'Request exceeded 5 ms; the runtime was restarted.', {
    retryable: true,
    hint: TIMEOUT_HINT,
  });
/** The engine's own time-limit error, unchanged. */
const isTimeout = error =>
  error.code === 'TIMEOUT' &&
  error.retryable === true &&
  error.hint === TIMEOUT_HINT &&
  /Request exceeded 5 ms/.test(error.message);
const lowestFeasible = history => Math.min(...history.filter(h => h.valid).map(h => h.value));

// ---------------------------------------------------------------- O1
test('O1: a baseline the engine could not evaluate fails with the engine error, not INFEASIBLE_BASELINE', async () => {
  const bowl = d => 1 + (T(d) - 40) ** 2;
  const firstCallTimesOut = () =>
    fake(bowl, {
      before: (request, n) => {
        if (n === 1) throw timeout();
      },
    });
  for (const algorithm of ['coordinate', 'pattern', 'dls'])
    await assert.rejects(
      optimize(firstCallTimesOut(), {design: singlet, variables: [gap], algorithm, maxEvaluations: 12}),
      isTimeout,
      algorithm,
    );
  await assert.rejects(
    optimize(firstCallTimesOut(), {design: singlet, variables: [gap], starts: 2, maxEvaluations: 12}),
    isTimeout,
    'multi-start baseline',
  );
  await assert.rejects(
    sweep(firstCallTimesOut(), {design: singlet, variable: gap, values: [30, 40, 50]}),
    isTimeout,
    'sweep',
  );
  await assert.rejects(
    evaluateCandidates(firstCallTimesOut(), {design: singlet, variables: [gap], points: [[30], [40]]}),
    isTimeout,
    'evaluate',
  );
  const tolerances = [{target: 'surface', id: 's1', property: 'thickness', delta: 0.1}];
  await assert.rejects(
    tolerance(firstCallTimesOut(), {design: singlet, tolerances, trials: 2}),
    isTimeout,
    'tolerance',
  );
  // With compensators the nominal design is measured again as the baseline of its compensation run.
  await assert.rejects(
    tolerance(
      fake(bowl, {
        before: (request, n) => {
          if (n === 2) throw timeout();
        },
      }),
      {
        design: singlet,
        tolerances,
        trials: 2,
        compensators: [{target: 'surface', id: 's2', property: 'thickness', min: 45, max: 48, step: 0.5}],
        compensation: {algorithm: 'pattern'},
      },
    ),
    isTimeout,
    'tolerance, compensated nominal',
  );
  // A runtime that crashes on the baseline and again on the one retry.
  await assert.rejects(
    optimize(
      fake(bowl, {
        before: (request, n) => {
          if (n <= 2)
            throw new OwbError('ENGINE_CRASHED', 'Optical Python runtime exited', {retryable: true});
        },
      }),
      {design: singlet, variables: [gap], maxEvaluations: 12},
    ),
    e => e.code === 'ENGINE_CRASHED' && e.retryable === true,
  );
  // A baseline that the engine evaluated and rejected is still an infeasible baseline.
  await assert.rejects(
    optimize(
      fake(bowl, {
        before: (request, n) => {
          if (n === 1) throw new OwbError('PHYSICS_REJECTED', 'Total internal reflection at s2');
        },
      }),
      {design: singlet, variables: [gap], maxEvaluations: 12},
    ),
    e => e.code === 'INFEASIBLE_BASELINE' && /Total internal reflection/.test(e.message),
  );
});

test('O1: multi-start lists a start lost to an engine failure with the engine code and counts it', async () => {
  // Every design with a gap above 50 times out: the Latin-hypercube starts
  // there are lost, and so are the candidates other starts send there.
  let failed = 0;
  const engine = fake(d => 1 + (T(d) - 40) ** 2, {
    before: request => {
      if (T(request.design) > 50) {
        failed++;
        throw timeout();
      }
    },
  });
  const report = await optimize(engine, {
    design: singlet,
    variables: [{...gap, step: 1}],
    starts: {count: 4, seed: 7},
    maxEvaluations: 40,
  });
  const lost = report.starts.filter(s => s.error);
  assert.ok(lost.length >= 1, JSON.stringify(report.starts));
  for (const start of lost) {
    assert.ok(start.startValues[0] > 50, JSON.stringify(start));
    assert.equal(start.error.code, 'TIMEOUT', JSON.stringify(start));
    assert.equal(start.engineFailure, true);
  }
  assert.equal(report.engineFailures.count, failed);
  assert.deepEqual(report.engineFailures.codes, {TIMEOUT: failed});
  assert.equal(report.evaluations, engine.calls.length, 'a lost start costs the one evaluation it tried');
  assert.ok(report.evaluations <= 40);
});

// ---------------------------------------------------------------- O2
test('O2: pattern search keeps an improvement measured in a pass that the budget ends', async () => {
  const ids = [
    ['s1', 'radius', 20, 80],
    ['s1', 'thickness', 2, 8],
    ['s1', 'conic', -2, 2],
    ['s2', 'radius', -80, -20],
    ['s2', 'thickness', 35, 60],
    ['s2', 'conic', -2, 2],
  ];
  const variables = ids.map(([id, property, min, max]) => ({target: 'surface', id, property, min, max}));
  const start = ids.map(([id, p]) => surface(singlet, id)[p]);
  // Separable bowl whose optimum lies above every start value: each "+step" probe improves.
  const merit = d =>
    1 +
    ids.reduce((s, [id, p, min, max], i) => s + ((surface(d, id)[p] - start[i]) / (max - min) - 0.3) ** 2, 0);
  for (const maxEvaluations of [4, 6, 10]) {
    const r = await optimize(fake(merit), {design: singlet, variables, algorithm: 'pattern', maxEvaluations});
    assert.equal(r.reason, 'evaluation-budget');
    assert.equal(r.best.value, lowestFeasible(r.history), `budget ${maxEvaluations}`);
    assert.equal(r.improved, true, `budget ${maxEvaluations}`);
    assert.equal(merit(r.bestDesign), r.best.value, 'bestDesign is the reported best point');
  }
  // The time limit ends a pass the same way (each evaluation takes 20 ms).
  const slow = fake(merit, {before: () => new Promise(resolve => setTimeout(resolve, 20))});
  const timed = await optimize(slow, {
    design: singlet,
    variables,
    algorithm: 'pattern',
    maxEvaluations: 200,
    maxTimeMs: 50,
  });
  assert.equal(timed.reason, 'time-budget');
  assert.equal(timed.best.value, lowestFeasible(timed.history));
  if (timed.history.length > 1) assert.equal(timed.improved, true);
});

// ---------------------------------------------------------------- O3
test('O3: the reported objective says that hexapolar throughput is a ray count', async () => {
  const input = {design: singlet, variables: [gap], maxEvaluations: 4};
  const hexapolar = await optimize(
    fake(d => 1 + (T(d) - 40) ** 2),
    input,
  );
  for (const pattern of [/ray count/, /outer ring/, /pupil edge/, /pupilSampling "gaussian"/, /pupil area/])
    assert.match(hexapolar.objective.throughputNote, pattern);
  const gaussian = await optimize(
    fake(d => 1 + (T(d) - 40) ** 2),
    {...input, options: {pupilSampling: 'gaussian'}},
  );
  assert.doesNotMatch(gaussian.objective.throughputNote ?? '', /ray count/);
  const swept = await sweep(
    fake(d => 1 + (T(d) - 40) ** 2),
    {design: singlet, variable: gap, values: [40]},
  );
  assert.match(swept.objective.throughputNote, /ray count/);
  const toleranced = await tolerance(
    fake(d => 1 + (T(d) - 40) ** 2),
    {
      design: singlet,
      tolerances: [{target: 'surface', id: 's1', property: 'thickness', delta: 0.1}],
      trials: 0,
    },
  );
  assert.match(toleranced.objective.throughputNote, /ray count/);
});

// ---------------------------------------------------------------- O4
test('O4: a minimised power metric has no default throughput floor', async () => {
  const z0 = detectorZ(nscSinglet);
  const variable = {target: 'object', id: 3, property: 'position.2', min: z0 - 20, max: z0 + 20, step: 5};
  // Stray power on the detector falls as it moves away: 0.5 W at z0, 0.1 W at z0 + 20.
  const power = d => 0.5 - 0.02 * (detectorZ(d) - z0);
  const objective = {metric: 'detectorPower', goal: 'min'};
  const input = {design: nscSinglet, variables: [variable], objective, maxEvaluations: 40};
  const r = await optimize(fakeNsc(power), input);
  assert.equal(r.improved, true);
  assert.ok(Math.abs(r.best.value - 0.1) < 1e-9, `best ${r.best.value}`);
  assert.equal(r.objective.minThroughput, 0);
  assert.match(r.objective.throughputPolicy, /No throughput floor/);
  assert.deepEqual(
    r.history.filter(h => !h.valid),
    [],
  );
  const multi = await optimize(fakeNsc(power), {...input, starts: 2});
  assert.equal(multi.improved, true);
  assert.equal(multi.objective.minThroughput, 0);
  // An explicit floor is still applied.
  const floored = await optimize(fakeNsc(power), {...input, objective: {...objective, minThroughput: 0.3}});
  assert.ok(Math.abs(floored.best.value - 0.3) < 1e-9, `best ${floored.best.value}`);
  assert.equal(floored.objective.minThroughput, 0.3);
  const swept = await sweep(fakeNsc(power, {fiber: true}), {
    design: nscSinglet,
    variable,
    values: [z0 + 5, z0 + 10, z0 + 20],
    objective: {metric: 'fiberPower', goal: 'min'},
  });
  assert.equal(swept.best.parameterValue, z0 + 20);
  assert.deepEqual(
    swept.results.map(row => row.valid),
    [true, true, true],
  );
  const evaluated = await evaluateCandidates(fakeNsc(power), {
    design: nscSinglet,
    variables: [variable],
    points: [[z0 + 5], [z0 + 15]],
    objective,
  });
  assert.equal(evaluated.best.index, 1);
  assert.equal(evaluated.improvedOnBaseline, true);
  // Maximising power keeps the baseline's share as the floor.
  const maximised = await optimize(fakeNsc(power), {...input, objective: {metric: 'detectorPower'}});
  assert.equal(maximised.objective.minThroughput, 0.5);
  assert.ok(Math.abs(maximised.best.value - 0.9) < 1e-9, `best ${maximised.best.value}`);
});

// ---------------------------------------------------------------- O5
test('O5: multi-start stays within maxEvaluations, its own baseline included', async () => {
  // A kink that the step never lands on: every start uses its whole share.
  const kink = () => fake(d => 1 + Math.abs(T(d) - 30.123456789));
  const input = {design: singlet, variables: [{...gap, step: 1}], tolerance: 1e-9};
  for (const [count, maxEvaluations] of [
    [5, 100],
    [4, 9],
    [3, 50],
  ]) {
    const engine = kink();
    const r = await optimize(engine, {...input, starts: {count, seed: 7}, maxEvaluations});
    assert.ok(r.evaluations <= maxEvaluations, `${count} starts: ${r.evaluations} of ${maxEvaluations}`);
    assert.equal(engine.calls.length, r.evaluations);
    assert.ok(r.starts.every(s => s.evaluations <= r.evaluationsPerStart));
  }
  // Two evaluations per start and the shared baseline do not fit in 2 x count.
  await assert.rejects(
    optimize(kink(), {...input, starts: 4, maxEvaluations: 8}),
    e => e.code === 'INVALID_SEARCH' && /from 9 to/.test(e.message),
  );
});

test('O5: a curvature variable that ends on a bound can be resumed', async () => {
  const curvature = d => (surface(d, 's1').radius ? 1 / surface(d, 's1').radius : 0);
  for (const max of [0.03, 0.0301, 0.0302, 0.0303, 0.031, 0.0317, 0.033, 0.041, 0.047, 0.049]) {
    const engine = fake(d => 1 + (curvature(d) - 1) ** 2); // optimum beyond the upper bound
    const r = await optimize(engine, {
      design: singlet,
      variables: [{target: 'surface', id: 's1', property: 'curvature', min: -0.03, max}],
      maxEvaluations: 60,
    });
    assert.equal(r.best.values[0], max);
    const resumed = await optimize(engine, {
      design: r.bestDesign,
      variables: r.resume.variables,
      maxEvaluations: 5,
    });
    assert.equal(resumed.baseline.values[0], max, `bound ${max}: the start value is the bound`);
    assert.equal(resumed.baseline.value, r.best.value);
    assert.ok(
      engine.calls.every(call => curvature(call.design) <= max * (1 + 4 * Number.EPSILON)),
      `bound ${max}`,
    );
  }
  // A start that is really outside its bounds is still refused.
  await assert.rejects(
    optimize(fake(curvature), {
      design: singlet,
      variables: [{target: 'surface', id: 's1', property: 'curvature', min: -0.03, max: 0.02 - 1e-12}],
    }),
    e => e.code === 'INVALID_SEARCH' && /outside its bounds/.test(e.message),
  );
});

test('O5: multi-start reports the throughput floor it applied', async () => {
  // The given design loses 10 of 100 rays; the winning start begins where only 5 are lost.
  const engine = fake(d => 1 + Math.abs(T(d) - 25) / 10, {
    lost: d => (T(d) >= 40 ? 10 : T(d) < 28 ? 5 : 0),
  });
  const r = await optimize(engine, {
    design: singlet,
    variables: [{...gap, step: 1}],
    starts: {count: 5, seed: 7},
    maxEvaluations: 300,
  });
  assert.equal(r.baseline.throughput, 0.9);
  assert.ok(r.best.throughput > 0.9, `best throughput ${r.best.throughput}`);
  assert.notEqual(r.bestStart, 0);
  assert.equal(r.objective.minThroughput, 0.9);
});

test('O5: sweep chooses best among the swept values and reports the baseline apart', async () => {
  const t0 = T(singlet);
  // Best at the unswept start value.
  const engine = fake(d => 1 + Math.abs(T(d) - t0));
  const variable = {target: 'surface', id: 's2', property: 'thickness', min: 20, max: 70};
  const s = await sweep(engine, {design: singlet, variable, values: [30, 40, 50]});
  assert.equal(s.best.parameterValue, 50);
  assert.equal(T(s.bestDesign), 50);
  assert.equal(s.baseline.parameterValue, t0);
  assert.equal(s.baseline.value, 1);
  assert.equal(s.improvedOnBaseline, false);
  // The start value wins when it is one of the swept values, without a second evaluation.
  const including = await sweep(engine, {design: singlet, variable, values: [30, t0, 50]});
  assert.equal(including.best.parameterValue, t0);
  assert.equal(including.evaluations, 3);
  const better = await sweep(
    fake(d => 1 + Math.abs(T(d) - 40)),
    {design: singlet, variable, values: [30, 40, 50]},
  );
  assert.equal(better.best.parameterValue, 40);
  assert.equal(better.improvedOnBaseline, true);
});

test('O5: a failing sweep value listed twice is one engine failure', async () => {
  const engine = fake(d => 1 + (T(d) - 40) ** 2, {
    before: request => {
      if (T(request.design) === 30) throw timeout();
    },
  });
  const s = await sweep(engine, {design: singlet, variable: gap, values: [30, 30, 40, 50]});
  assert.equal(s.evaluations, 4);
  assert.deepEqual(
    s.results.map(row => row.engineFailure === true),
    [true, true, false, false],
  );
  assert.equal(s.engineFailures.count, 1);
  assert.deepEqual(s.engineFailures.codes, {TIMEOUT: 1});
});

// ---------------------------------------------------------------- T1
test('T1: rss and linearWorstCase name the tolerances they leave out and call the figure a lower bound', async () => {
  const t1 = d => surface(d, 's1').thickness - 5,
    r1 = d => surface(d, 's1').radius - 50;
  // The thickness tolerance costs 0.02; a radius error beyond 0.5 loses rays.
  const engine = fake(d => 1 + 0.2 * Math.abs(t1(d)) + 10 * Math.abs(r1(d)), {
    lost: d => (Math.abs(r1(d)) > 0.5 ? 10 : 0),
  });
  const thickness = {target: 'surface', id: 's1', property: 'thickness', delta: 0.1},
    radius = {target: 'surface', id: 's1', property: 'radius', delta: 1};
  const r = await tolerance(engine, {design: singlet, trials: 0, tolerances: [thickness, radius]});
  assert.ok(Math.abs(r.rss.change - 0.02) < 1e-12);
  for (const estimate of [r.rss, r.linearWorstCase]) {
    assert.deepEqual(estimate.excluded, [radius]);
    assert.match(estimate.note, /lower bound/);
  }
  assert.ok(
    (r.warnings ?? []).some(w => /1 of 2 tolerances/.test(w) && /lower bound/.test(w)),
    JSON.stringify(r.warnings),
  );
  // Nothing is left out when every perturbation is feasible.
  const complete = await tolerance(engine, {design: singlet, trials: 0, tolerances: [thickness]});
  assert.equal(complete.rss.excluded, undefined);
  assert.equal(complete.linearWorstCase.excluded, undefined);
  assert.doesNotMatch(complete.rss.note, /lower bound/);
  assert.equal(complete.warnings, undefined);
});

// ---------------------------------------------------------------- T2
test('T2: with compensators a perturbed design that breaks a geometry constraint is labelled as that', async () => {
  const t1 = d => surface(d, 's1').thickness - 5,
    t2 = d => T(d) - T(singlet);
  const input = {
    design: singlet,
    // Half the trials thin the lens to 4.9, below the 4.95 limit.
    tolerances: [{target: 'surface', id: 's1', property: 'thickness', delta: 0.1, distribution: 'endpoint'}],
    constraints: {minCenterThickness: 4.95},
    trials: 16,
    seed: 3,
  };
  const engine = () => fake(d => 0.01 + Math.abs(t1(d) + t2(d)));
  const plain = await tolerance(engine(), input);
  const compensated = await tolerance(engine(), {
    ...input,
    compensators: [{target: 'surface', id: 's2', property: 'thickness', min: 45, max: 48, step: 0.5}],
    compensation: {algorithm: 'pattern'},
  });
  assert.ok(plain.monteCarlo.failed > 0 && plain.monteCarlo.failed < 16);
  for (const report of [plain, compensated]) {
    assert.deepEqual(report.monteCarlo.failures, {'geometry: minCenterThickness': plain.monteCarlo.failed});
    assert.equal(report.sensitivity[0].minus.constraintViolations[0].constraint, 'minCenterThickness');
    assert.equal(report.sensitivity[0].plus.valid, true);
  }
  assert.match(
    compensated.sensitivity[0].minus.reason,
    /infeasible before compensation: Geometry constraint/,
  );
});

// ---------------------------------------------------------------- S1
test('S1: solves are applied in surface order whatever their order in the list', async () => {
  const index = material => (['', 'AIR'].includes(String(material ?? '').toUpperCase()) ? 1 : 1.5168);
  const engine = {request: async () => ({indices: [{n: 1.5168}]})};
  // Paraxial marginal ray height at the image for unit height at the first surface.
  const heightAtImage = d => {
    let y = 1,
      nu = 0,
      before = 1;
    for (const s of d.surfaces.slice(1, -1)) {
      const n = index(s.material);
      nu -= y * (n - before) * (s.radius ? 1 / s.radius : 0);
      y += (s.thickness * nu) / n;
      before = n;
    }
    return y;
  };
  const efl = {type: 'efl', surface: 's1', value: 80},
    focus = {type: 'focus', surface: 's2'};
  const solved = [];
  for (const solves of [
    [efl, focus],
    [focus, efl],
  ]) {
    const solver = await prepareSolves(engine, singlet, solves);
    const out = solver.apply(singlet);
    assert.ok(Math.abs(paraxialEfl(out, index) - 80) < 1e-9);
    assert.ok(Math.abs(heightAtImage(out)) < 1e-12, `${solves[0].type} first: ${heightAtImage(out)}`);
    assert.deepEqual(
      solver.solves.map(s => s.type),
      ['efl', 'focus'],
      'reported in the order applied',
    );
    solved.push(out);
  }
  assert.deepEqual(solved[1], solved[0]);
  // On one surface the curvature solve comes before the focus solve.
  const same = await prepareSolves(engine, singlet, [
    {type: 'focus', surface: 's2'},
    {type: 'efl', surface: 's2', value: 80},
  ]);
  assert.ok(Math.abs(heightAtImage(same.apply(singlet))) < 1e-12);
});
