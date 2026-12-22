// Bounded local optimisation from one starting design: the input checks, the
// evaluation budget and cache, the coordinate and pattern (Hooke-Jeeves)
// searches and the report. Damped least squares is in dls.mjs and multi-start
// in multistart.mjs.
import {performance} from 'node:perf_hooks';
import {finite, nsc, fail, keys, sequentialMetric, readVariable} from './objective.mjs';
import {
  FATAL,
  context,
  solvedBuilder,
  solveReport,
  engineFailureReport,
  rethrowEngineFailure,
  throughputFloor,
  measure,
  measureMany,
  build,
  compact,
  stripWaves,
  better,
  reportObjective,
} from './measure.mjs';
// dls.mjs and multistart.mjs import this module back (Stop, optimizeSingle,
// searchDefaults). The three may use each other's exports inside functions
// only, never while a module is loading.
import {dampedLeastSquares} from './dls.mjs';
import {multiStart} from './multistart.mjs';
import {verifySpec, compareVerified} from './verify.mjs';

export class Stop {
  constructor(reason) {
    this.reason = reason;
  }
}

/** Bounded local search with a fixed ray-sampling seed. Two algorithms:
 * - coordinate (default): +/- step along each variable, halving steps when a
 *   sweep finds no improvement (the original v0.1 behaviour, unchanged);
 * - pattern: Hooke-Jeeves exploratory moves plus pattern (acceleration) moves,
 *   which follows coupled valleys such as lens bending with fewer evaluations.
 * Neither establishes a global optimum.
 */
export async function optimize(engine, input) {
  if (input && typeof input === 'object' && input.starts !== undefined) return multiStart(engine, input);
  return optimizeSingle(engine, input);
}

/** DLS works on Gaussian-pupil residuals unless hexapolar is chosen explicitly. */
export function searchDefaults(input) {
  return input?.algorithm === 'dls' &&
    input.design &&
    !nsc(input.design) &&
    input.options?.pupilSampling === undefined
    ? {...input, options: {...(input.options ?? {}), pupilSampling: 'gaussian'}}
    : input;
}

/** internal.floors fixes the feasibility floors (multi-start and tolerancing
 * judge every run against the original baseline). */
export async function optimizeSingle(engine, input, internal = {}) {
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
      'solves',
    ],
    'optimize input',
  );
  const {design} = input;
  if (!Array.isArray(input.variables) || !input.variables.length || input.variables.length > 20)
    fail('Specify 1–20 variables.');
  const prepared = input.variables.map(v => readVariable(design, v));
  const variables = prepared.map(p => p.variable);
  if (new Set(variables.map(v => `${v.target}:${v.id}:${v.property}`)).size !== variables.length)
    fail('Optimization variables must be unique.');
  const maxEvaluations = input.maxEvaluations ?? 50;
  if (!Number.isSafeInteger(maxEvaluations) || maxEvaluations < 2 || maxEvaluations > 1000)
    fail('maxEvaluations must be an integer from 2 to 1000, including the baseline trace.');
  const tolerance = input.tolerance ?? 1e-5;
  if (!finite(tolerance) || tolerance <= 0 || tolerance >= 1)
    fail('tolerance must be a fraction between 0 and 1 of each variable range.');
  const improvementTolerance = input.improvementTolerance ?? 1e-12;
  if (!finite(improvementTolerance) || improvementTolerance < 0)
    fail('improvementTolerance must be finite and nonnegative.');
  const objectiveTolerance = input.objectiveTolerance;
  if (
    objectiveTolerance !== undefined &&
    (!finite(objectiveTolerance) || objectiveTolerance <= 0 || objectiveTolerance >= 1)
  )
    fail('objectiveTolerance must be a relative improvement between 0 and 1.');
  const algorithm = input.algorithm ?? 'coordinate';
  if (!['coordinate', 'pattern', 'dls'].includes(algorithm))
    fail('algorithm must be coordinate, pattern or dls.');
  const maxTimeMs = input.maxTimeMs;
  if (maxTimeMs !== undefined && (!Number.isSafeInteger(maxTimeMs) || maxTimeMs < 1))
    fail('maxTimeMs must be a positive integer.');
  if (algorithm !== 'dls')
    for (const key of ['damping', 'fdStep'])
      if (input[key] !== undefined) fail(`${key} applies to algorithm "dls" only.`);
  const damping = input.damping ?? 1e-3,
    fdStep = input.fdStep ?? 1e-5;
  if (!finite(damping) || damping <= 0 || damping > 1e6)
    fail('damping must be a positive initial Levenberg-Marquardt parameter (at most 1e6).');
  if (!finite(fdStep) || fdStep <= 0 || fdStep > 1e-2)
    fail('fdStep must be a finite-difference step between 0 and 0.01 of each variable range.');
  const verification = verifySpec(input.verify);
  // Damped least squares works on Gaussian-pupil ray residuals unless the
  // caller explicitly chooses the hexapolar sampling.
  const searchInput = searchDefaults(input);
  const ctx = context(engine, design, searchInput);
  const {objective, options} = ctx;
  const at = await solvedBuilder(ctx, design, input.solves, variables);
  if (algorithm === 'dls') {
    if (!ctx.sequential || !['rms', 'wavefront'].includes(objective.metric))
      fail(
        'algorithm "dls" minimises sequential ray residuals; use pattern or coordinate search for NSC detector objectives.',
      );
    if (objective.combine !== 'rms' || objective.goal !== 'min')
      fail(
        'algorithm "dls" requires objective.combine "rms" and goal "min": the objective must be a root-sum-square of ray residuals.',
      );
    ctx.residuals = true;
  }
  const started = performance.now();
  const originalValues = prepared.map(p => p.value),
    steps = prepared.map(p => p.step),
    initialSteps = [...steps];
  const fixed = internal.floors;
  const baseline = await measure(
    ctx,
    at(originalValues),
    fixed ? fixed.throughput : (objective.minThroughput ?? 0),
    fixed ? fixed.waves : [],
  );
  rethrowEngineFailure(baseline);
  if (!baseline.valid)
    fail(`The baseline is infeasible: ${baseline.reason}`, 'INFEASIBLE_BASELINE', {
      hint: 'Fix the baseline, relax the constraint, or explore with sweep/evaluate first.',
      details: compact(baseline),
    });
  if (!sequentialMetric(objective.metric)) objective.detector = baseline.detector;
  const floor = fixed ? fixed.throughput : throughputFloor(objective, baseline);
  const waveFloors = fixed
    ? fixed.waves
    : objective.minThroughput === undefined
      ? baseline.waveThroughput
      : [];
  const history = [{evaluation: 1, values: originalValues, ...compact(baseline)}];
  const cache = new Map([[JSON.stringify(originalValues), baseline]]);
  let bestValues = [...originalValues],
    best = baseline,
    evaluations = 1,
    reason = 'evaluation-budget';
  const clamp = (values, i, value) => {
    const out = [...values];
    out[i] = Math.max(variables[i].min, Math.min(variables[i].max, value));
    return out;
  };
  const evaluateValues = async (values, role) => {
    const key = JSON.stringify(values);
    if (cache.has(key)) return cache.get(key);
    if (evaluations >= maxEvaluations) throw new Stop('evaluation-budget');
    if (maxTimeMs !== undefined && performance.now() - started >= maxTimeMs) throw new Stop('time-budget');
    let measured;
    try {
      measured = await measure(ctx, at(values), floor, waveFloors);
    } catch (error) {
      if (FATAL.has(error?.code)) throw error;
      measured = {valid: false, value: null, throughput: null, reason: error.message ?? String(error)};
    }
    evaluations++;
    cache.set(key, measured);
    history.push({
      evaluation: evaluations,
      values: [...values],
      ...(role ? {role} : {}),
      ...compact(measured),
    });
    return measured;
  };
  // Evaluate a list of independent points as one batch. Points already
  // measured come from the cache; the budget admits the first uncached points
  // in list order (exactly what one-by-one evaluation would do) and `stop`
  // reports why the rest were not evaluated. History keeps list order.
  const evaluateMany = async (list, role) => {
    const results = new Array(list.length).fill(null),
      fresh = [],
      first = new Map();
    let stop = null;
    for (let j = 0; j < list.length; j++) {
      const key = JSON.stringify(list[j]);
      if (cache.has(key)) {
        results[j] = cache.get(key);
        continue;
      }
      if (first.has(key)) continue;
      if (evaluations + fresh.length >= maxEvaluations) {
        stop = 'evaluation-budget';
        break;
      }
      first.set(key, j);
      fresh.push(j);
    }
    if (fresh.length && maxTimeMs !== undefined && performance.now() - started >= maxTimeMs) {
      stop = 'time-budget';
      fresh.length = 0;
    }
    const measured = await measureMany(
      fresh.map(j => ({ctx, ...build(() => at(list[j])), floor, waveFloors})),
    );
    fresh.forEach((j, k) => {
      evaluations++;
      cache.set(JSON.stringify(list[j]), measured[k]);
      history.push({
        evaluation: evaluations,
        values: [...list[j]],
        ...(role ? {role} : {}),
        ...compact(measured[k]),
      });
      results[j] = measured[k];
    });
    for (let j = 0; j < list.length; j++)
      if (!results[j] && cache.has(JSON.stringify(list[j]))) results[j] = cache.get(JSON.stringify(list[j]));
    return {results, stop};
  };
  const accept = (candidate, values) => {
    if (better(candidate, best, objective.goal, improvementTolerance)) {
      best = candidate;
      bestValues = values;
      return true;
    }
    return false;
  };
  const iterations = [];
  let lm = null;
  const stalled = previous =>
    objectiveTolerance !== undefined &&
    Math.abs(previous - best.value) <= objectiveTolerance * Math.max(Math.abs(previous), Number.MIN_VALUE);
  const converged = () => steps.every((step, i) => step <= (variables[i].max - variables[i].min) * tolerance);
  try {
    if (algorithm === 'coordinate') {
      while (evaluations < maxEvaluations) {
        if (converged()) {
          reason = 'step-tolerance';
          break;
        }
        const sweepStart = best.value;
        let improved = false;
        for (let i = 0; i < variables.length; i++) {
          // Both directions start from the same centre, so they are measured
          // together and then accepted in the original order.
          const center = [...bestValues];
          const candidates = [-1, 1]
            .map(direction => clamp(center, i, center[i] + direction * steps[i]))
            .filter(values => values[i] !== center[i]);
          const {results, stop} = await evaluateMany(candidates);
          candidates.forEach((values, j) => {
            if (results[j] && accept(results[j], values)) improved = true;
          });
          if (stop) throw new Stop(stop);
        }
        if (!improved) for (let i = 0; i < steps.length; i++) steps[i] /= 2;
        else if (stalled(sweepStart)) {
          reason = 'objective-tolerance';
          break;
        }
      }
    } else if (algorithm === 'dls') {
      lm = {iterations, damping};
      await dampedLeastSquares({
        variables,
        fdStep,
        tolerance,
        improvementTolerance,
        evaluateValues,
        evaluateMany,
        accept,
        stalled,
        lm,
        current: () => [bestValues, best],
      });
    } else {
      // Hooke-Jeeves. explore() moves one coordinate at a time from `start`.
      // When the evaluation budget or the time limit ends a pass, the best
      // point that pass has reached is accepted (if it is feasible and
      // improves on the best so far) before the search stops.
      const explore = async (start, startResult) => {
        let point = [...start],
          value = startResult;
        try {
          for (let i = 0; i < variables.length; i++) {
            for (const direction of [1, -1]) {
              const values = clamp(point, i, point[i] + direction * steps[i]);
              if (values[i] === point[i]) continue;
              const candidate = await evaluateValues(values);
              if (better(candidate, value, objective.goal, improvementTolerance)) {
                point = values;
                value = candidate;
                break;
              }
            }
          }
        } catch (error) {
          if (error instanceof Stop) accept(value, point);
          throw error;
        }
        return [point, value];
      };
      for (;;) {
        if (converged()) {
          reason = 'step-tolerance';
          break;
        }
        const origin = [...bestValues],
          originValue = best.value;
        const [moved, movedResult] = await explore(origin, best);
        if (!accept(movedResult, moved)) {
          for (let i = 0; i < steps.length; i++) steps[i] /= 2;
          continue;
        }
        if (stalled(originValue)) {
          reason = 'objective-tolerance';
          break;
        }
        // Pattern moves: keep stepping along the last improving displacement.
        let previous = origin,
          anchor = moved,
          stop = false;
        for (;;) {
          const pattern = anchor.map((v, i) =>
            Math.max(variables[i].min, Math.min(variables[i].max, v + (v - previous[i]))),
          );
          if (pattern.every((v, i) => v === anchor[i])) break;
          const before = best.value;
          const [next, nextResult] = await explore(pattern, await evaluateValues(pattern));
          if (!accept(nextResult, next)) break;
          previous = anchor;
          anchor = next;
          if (stalled(before)) {
            reason = 'objective-tolerance';
            stop = true;
            break;
          }
        }
        if (stop) break;
      }
    }
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    reason = error.reason;
  }
  const totalMs = performance.now() - started;
  const bestDesign = at(bestValues);
  const report = {
    method:
      algorithm === 'dls'
        ? 'Bounded damped least squares (Levenberg-Marquardt) on weighted ray residuals with a forward-difference Jacobian; every probe and trial obeys the feasibility rules; no global-optimum guarantee.'
        : algorithm === 'pattern'
          ? 'Bounded Hooke-Jeeves pattern search with a fixed ray-sampling seed; no global-optimum guarantee.'
          : 'Bounded coordinate search with a fixed ray-sampling seed; no global-optimum guarantee.',
    algorithm,
    objective: reportObjective(objective, baseline, design, best, options, floor),
    options,
    variables,
    ...(ctx.constraints ? {constraints: ctx.constraints} : {}),
    ...solveReport(ctx),
    baseline: {values: originalValues, ...stripWaves(baseline)},
    best: {values: bestValues, ...stripWaves(best)},
    bestDesign,
    improved: better(best, baseline, objective.goal, improvementTolerance),
    evaluations,
    maxEvaluations,
    reason,
    history,
    ...engineFailureReport(history),
    ...(lm
      ? {
          iterations: lm.iterations,
          final: {values: bestValues, damping: lm.damping},
          resume: {
            variables,
            damping: lm.damping,
            note: 'Continue from bestDesign with these variables and damping to resume the search.',
          },
        }
      : {
          final: {values: bestValues, steps: [...steps], initialSteps},
          resume: {
            variables: variables.map((v, i) => ({
              ...v,
              step: Math.min(v.max - v.min, Math.max(steps[i], (v.max - v.min) * tolerance * 2)),
            })),
            note: 'Continue from bestDesign with these variables (current step sizes) to resume the search.',
          },
        }),
    timing: {totalMs, msPerEvaluation: totalMs / evaluations},
  };
  // The baseline that is verified is the one the search measured: the given
  // values with the solves applied, not the raw input design.
  if (verification)
    report.verification = await compareVerified(
      engine,
      {
        design: at(originalValues),
        bestDesign,
        objective: input.objective,
        options: searchInput.options,
        constraints: input.constraints,
        improvementTolerance,
        goal: objective.goal,
      },
      verification,
    );
  return report;
}
