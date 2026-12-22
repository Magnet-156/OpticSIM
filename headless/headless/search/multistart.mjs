// Multi-start: the same local search from several seeded starting points (a
// Latin-hypercube sample of the variable bounds), all judged against one
// baseline. Also the deterministic generator (prng) that seeds it.
import {performance} from 'node:perf_hooks';
import {constraintViolations} from '../geometry.mjs';
import {fail, keys, readVariable} from './objective.mjs';
import {
  FATAL,
  context,
  solvedBuilder,
  engineFailureReport,
  isEngineFailure,
  rethrowEngineFailure,
  throughputFloor,
  measure,
  compact,
  stripWaves,
  better,
} from './measure.mjs';
import {optimizeSingle, searchDefaults} from './optimize.mjs';
import {verifySpec, compareVerified} from './verify.mjs';

/** Deterministic 32-bit generator (mulberry32). */
export function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Multi-start: how far an infeasible start keeps of its distance to the given
// design per attempt, and how many attempts it gets.
const START_PULL = 0.7,
  START_ATTEMPTS = 12;

/** Run the same local search from several starting points.
 * Start 0 is the given design; the others are a Latin-hypercube sample of the
 * variable bounds (seeded, so reproducible), resampled until the geometry
 * constraints hold. Every start is judged against the original baseline's
 * feasibility floors and gets an equal share of maxEvaluations, less the one
 * evaluation of that baseline, so the total never exceeds it. A sampled
 * start that begins below those floors (it loses rays the given design
 * keeps) is not dropped: it is pulled towards the given design, 30% of the
 * remaining distance per attempt, until it is feasible; each failed attempt
 * costs one evaluation of that start's share. A start whose first evaluation
 * the engine could not make (time limit, crash, internal error) is not moved:
 * it is listed with the engine's code and counted in engineFailures. Starts
 * run concurrently:
 * sequential evaluations spread over the Python worker pool, and because
 * every start is independent the result does not depend on scheduling. The
 * best feasible result over all starts is returned. */
export async function multiStart(engine, input) {
  keys(
    input,
    [
      'design',
      'variables',
      'objective',
      'options',
      'constraints',
      'maxEvaluations',
      'tolerance',
      'improvementTolerance',
      'objectiveTolerance',
      'algorithm',
      'maxTimeMs',
      'verify',
      'damping',
      'fdStep',
      'starts',
      'solves',
    ],
    'optimize input',
  );
  const spec = typeof input.starts === 'number' ? {count: input.starts} : input.starts;
  keys(spec, ['count', 'seed'], 'starts');
  const count = spec.count,
    seed = spec.seed ?? 1;
  if (!Number.isSafeInteger(count) || count < 2 || count > 32)
    fail('starts.count must be an integer from 2 to 32.');
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff)
    fail('starts.seed must be an unsigned 32-bit integer.');
  const total = input.maxEvaluations ?? 50 * count;
  if (!Number.isSafeInteger(total) || total < 2 * count + 1 || total > 32000)
    fail(
      `With ${count} starts, maxEvaluations (the total budget: the shared baseline and at least 2 evaluations per start) must be an integer from ${2 * count + 1} to 32000.`,
    );
  // The baseline measured here is one evaluation of the budget; the starts share the rest.
  const perStart = Math.min(1000, Math.floor((total - 1) / count));
  const {design} = input;
  if (!Array.isArray(input.variables) || !input.variables.length || input.variables.length > 20)
    fail('Specify 1–20 variables.');
  const variables = input.variables.map(v => readVariable(design, v).variable);
  const effective = searchDefaults(input);
  const ctx = context(engine, design, effective);
  const make = await solvedBuilder(ctx, design, input.solves, variables);
  const verification = verifySpec(input.verify);
  const started = performance.now();
  const baseline = await measure(
    ctx,
    make(variables.map(v => readVariable(design, v).value)),
    ctx.objective.minThroughput ?? 0,
  );
  rethrowEngineFailure(baseline);
  if (!baseline.valid)
    fail(`The baseline is infeasible: ${baseline.reason}`, 'INFEASIBLE_BASELINE', {
      hint: 'Multi-start judges every start against the baseline throughput; fix the baseline or set objective.minThroughput.',
      details: compact(baseline),
    });
  const floors = {
    throughput: throughputFloor(ctx.objective, baseline),
    waves: ctx.objective.minThroughput === undefined ? baseline.waveThroughput : [],
  };
  const random = prng(seed),
    n = variables.length,
    strata = count - 1;
  const permutations = variables.map(() => {
    const order = [...Array(strata).keys()];
    for (let k = strata - 1; k > 0; k--) {
      const j = Math.floor(random() * (k + 1));
      [order[k], order[j]] = [order[j], order[k]];
    }
    return order;
  });
  const at = u => variables.map((v, i) => v.min + u[i] * (v.max - v.min));
  const feasible = values => {
    try {
      return !ctx.constraints || !constraintViolations(make(values), ctx.constraints).length;
    } catch {
      return false;
    }
  };
  const points = [
    {index: 0, values: variables.map(v => readVariable(design, v).value), source: 'given design'},
  ];
  for (let k = 0; k < strata; k++) {
    let values = at(variables.map((_, i) => (permutations[i][k] + random()) / strata)),
      source = 'latin hypercube';
    for (let attempt = 0; attempt < 50 && !feasible(values); attempt++) {
      values = at(variables.map(() => random()));
      source = 'uniform resample (Latin-hypercube point violated constraints)';
    }
    points.push({
      index: k + 1,
      values,
      source,
      ...(feasible(values) ? {} : {skipped: 'No constraint-feasible start found in 50 samples.'}),
    });
  }
  const origin = points[0].values;
  const runs = await Promise.all(
    points.map(async point => {
      if (point.skipped) return {point};
      const {starts, verify, ...rest} = input;
      let used = 0; // evaluations spent on attempts that began infeasible
      for (let attempt = 0; ; attempt++) {
        const pull = START_PULL ** attempt,
          values = attempt ? point.values.map((v, i) => origin[i] + pull * (v - origin[i])) : point.values;
        const moved = attempt
          ? {
              ...point,
              values,
              attempts: attempt,
              source: `${point.source}, moved ${Math.round(100 * (1 - pull))}% of the way towards the given design after ${attempt} infeasible start${attempt === 1 ? '' : 's'}`,
            }
          : point;
        const last = attempt >= START_ATTEMPTS || perStart - used - 1 < 2;
        if (attempt && !last && !feasible(values)) continue; // geometry constraints: no evaluation needed
        try {
          return {
            point: moved,
            used,
            report: await optimizeSingle(
              engine,
              {...rest, design: make(values), maxEvaluations: perStart - used},
              {floors},
            ),
          };
        } catch (error) {
          if (FATAL.has(error?.code)) throw error;
          // Only a start that the engine evaluated and found infeasible is moved.
          if (error?.code === 'INFEASIBLE_BASELINE' && !last) {
            used++;
            continue;
          }
          // A start the engine could not evaluate is lost; it cost the one evaluation it tried.
          const lost = isEngineFailure(error);
          return {
            point: moved,
            used: used + (error?.code === 'INFEASIBLE_BASELINE' || lost ? 1 : 0),
            error: {code: error?.code ?? 'REQUEST_FAILED', message: error?.message ?? String(error)},
            ...(lost ? {engineFailure: error} : {}),
          };
        }
      }
    }),
  );
  const goal = ctx.objective.goal,
    improvementTolerance = input.improvementTolerance ?? 1e-12;
  let winner = null;
  for (const run of runs)
    if (run.report?.best?.valid && (!winner || better(run.report.best, winner.report.best, goal, 0)))
      winner = run;
  // No result although the given design (start 0) is feasible: when the engine
  // lost starts, its own error is the cause to report.
  const lostStart = runs.find(r => r.engineFailure);
  if (!winner && lostStart) throw lostStart.engineFailure;
  if (!winner)
    fail('No start produced a feasible result.', 'INFEASIBLE_BASELINE', {
      details: runs.map(r => ({
        start: r.point.index,
        ...(r.error ? {error: r.error} : {}),
        ...(r.point.skipped ? {skipped: r.point.skipped} : {}),
      })),
    });
  const best = winner.report;
  const report = {
    method: `Multi-start (${count} starts: the given design plus a seeded Latin-hypercube sample of the bounds) of ${best.method} Every start is judged against the original baseline's feasibility floors.`,
    algorithm: best.algorithm,
    objective: best.objective,
    options: best.options,
    variables,
    ...(best.constraints ? {constraints: best.constraints} : {}),
    starts: runs.map(r => ({
      start: r.point.index,
      source: r.point.source,
      startValues: r.point.values,
      ...(r.point.attempts ? {attempts: r.point.attempts} : {}),
      ...(r.report
        ? {
            value: r.report.best.value,
            values: r.report.best.values,
            evaluations: r.report.evaluations,
            reason: r.report.reason,
            ...(r.report.iterations ? {iterations: r.report.iterations.length} : {}),
          }
        : {}),
      ...(r.error ? {error: r.error} : {}),
      ...(r.engineFailure ? {engineFailure: true} : {}),
      ...(r.point.skipped ? {skipped: r.point.skipped} : {}),
    })),
    bestStart: winner.point.index,
    seed,
    baseline: {values: points[0].values, ...stripWaves(baseline)},
    best: best.best,
    bestDesign: best.bestDesign,
    improved: better(best.best, baseline, goal, improvementTolerance),
    evaluations: runs.reduce((sum, r) => sum + (r.report?.evaluations ?? 0) + (r.used ?? 0), 1),
    maxEvaluations: total,
    evaluationsPerStart: perStart,
    reason: 'multi-start',
    history: best.history,
    // Candidates of every start, and the starts lost at their first evaluation.
    ...engineFailureReport(
      runs.flatMap(r =>
        r.engineFailure ? [{engineFailure: true, code: r.error.code}] : (r.report?.history ?? []),
      ),
    ),
    final: best.final,
    resume: best.resume,
    ...(best.iterations ? {iterations: best.iterations} : {}),
    timing: {totalMs: performance.now() - started},
  };
  // Verified against the baseline the search measured (solves applied).
  if (verification)
    report.verification = await compareVerified(
      engine,
      {
        design: make(points[0].values),
        bestDesign: best.bestDesign,
        objective: input.objective,
        options: effective.options,
        constraints: input.constraints,
        improvementTolerance,
        goal,
      },
      verification,
    );
  return report;
}
