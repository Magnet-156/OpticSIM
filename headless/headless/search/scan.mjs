// Evaluating a fixed list of candidates without a search: a sweep of one
// variable, and explicit candidates given as variable points or edit lists.
import {performance} from 'node:perf_hooks';
import {patchDesign} from '../design.mjs';
import {finite, fail, keys, readVariable, designAt} from './objective.mjs';
import {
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

/** Evaluate a finite list without mutating the input prescription. */
export async function sweep(engine, input) {
  keys(
    input,
    ['design', 'variable', 'values', 'options', 'objective', 'constraints', 'solves'],
    'sweep input',
  );
  const {design, values} = input;
  const {variable, value: initialValue} = readVariable(design, input.variable);
  if (
    !Array.isArray(values) ||
    !values.length ||
    values.length > 500 ||
    values.some(v => !finite(v) || v < variable.min || v > variable.max)
  )
    fail('Specify 1–500 finite sweep values inside the variable bounds.');
  const ctx = context(engine, design, input);
  const {objective, options} = ctx;
  const at = await solvedBuilder(ctx, design, input.solves, [variable]);
  const baseline = await measure(ctx, at([initialValue]), objective.minThroughput ?? 0);
  rethrowEngineFailure(baseline);
  // An infeasible baseline is useful diagnostic information in a sweep. A user
  // must set minThroughput to select a winner when no baseline can set a floor.
  const floor = throughputFloor(objective, baseline);
  if (baseline.detector !== null && baseline.detector !== undefined) objective.detector = baseline.detector;
  const waveFloors = objective.minThroughput === undefined && baseline.valid ? baseline.waveThroughput : [];
  // best is chosen among the swept values only. The start value is reported
  // as the baseline and takes part only when it is one of the swept values
  // (its measurement is then reused).
  let best = null,
    bestValue = null;
  const cache = new Map([[initialValue, baseline]]),
    results = [];
  const unique = [...new Set(values)].filter(value => !cache.has(value));
  const fresh = await measureMany(
    unique.map(value => ({ctx, ...build(() => at([value])), floor: floor ?? 0, waveFloors})),
  );
  unique.forEach((value, k) => cache.set(value, fresh[k]));
  const evaluations = 1 + unique.length;
  for (const value of values) {
    const measured = cache.get(value);
    results.push({parameterValue: value, ...compact(measured)});
    if (floor !== null && better(measured, best, objective.goal, 1e-12)) {
      best = measured;
      bestValue = value;
    }
  }
  return {
    method:
      'Finite parameter sweep with a fixed ray-sampling seed. best is the best feasible swept value; the start value is reported as the baseline and takes part only when it is swept.',
    variable,
    options,
    objective: baseline.valid
      ? reportObjective(objective, baseline, design, best, options, floor)
      : {...objective, minThroughput: floor},
    ...(ctx.constraints ? {constraints: ctx.constraints} : {}),
    ...solveReport(ctx),
    baseline: {parameterValue: initialValue, ...stripWaves(baseline)},
    results,
    evaluations,
    // One row per evaluation: a value listed twice was evaluated once.
    ...engineFailureReport(fresh),
    best: best ? {parameterValue: bestValue, ...stripWaves(best)} : null,
    bestDesign: best ? at([bestValue]) : null,
    improvedOnBaseline: best ? better(best, baseline, objective.goal, 1e-12) : false,
    ...(floor === null
      ? {
          warning:
            'Baseline is infeasible. Results are diagnostic only; set an explicit objective.minThroughput to select a candidate.',
        }
      : {}),
  };
}

/** Evaluate explicit candidates in one request: variable points or edit lists. */
export async function evaluateCandidates(engine, input) {
  keys(
    input,
    ['design', 'variables', 'points', 'candidates', 'options', 'objective', 'constraints', 'solves'],
    'evaluate input',
  );
  const {design} = input;
  const byPoints = input.points !== undefined,
    byEdits = input.candidates !== undefined;
  if (byPoints === byEdits) fail('Provide either variables+points or candidates (lists of edits).');
  let variables = [],
    designs;
  if (byPoints) {
    if (!Array.isArray(input.variables) || !input.variables.length || input.variables.length > 20)
      fail('Specify 1–20 variables for points.');
    // Unbounded points: +/-1e300 keeps the bound span (and default step) finite.
    variables = input.variables.map(
      v =>
        readVariable(design, {
          ...v,
          ...(v.min === undefined ? {min: -1e300} : {}),
          ...(v.max === undefined ? {max: 1e300} : {}),
        }).variable,
    );
    if (!Array.isArray(input.points) || !input.points.length || input.points.length > 500)
      fail('Specify 1–500 points.');
    for (const point of input.points)
      if (
        !Array.isArray(point) ||
        point.length !== variables.length ||
        point.some((v, i) => !finite(v) || v < variables[i].min || v > variables[i].max)
      )
        fail('Each point needs one finite in-bounds value per variable.');
    designs = input.points.map(point => () => designAt(design, variables, point));
  } else {
    if (input.variables !== undefined) fail('variables apply to points only.');
    if (!Array.isArray(input.candidates) || !input.candidates.length || input.candidates.length > 500)
      fail('Specify 1–500 candidates.');
    for (const candidate of input.candidates) keys(candidate, ['edits', 'label'], 'candidate');
    designs = input.candidates.map(candidate => () => patchDesign(design, candidate.edits));
  }
  const ctx = context(engine, design, input);
  const {objective} = ctx;
  const solve = await solvedBuilder(ctx, design, input.solves, variables);
  if (ctx.solver) designs = designs.map(make => () => ctx.solver.apply(make()));
  const started = performance.now();
  const baseline = await measure(
    ctx,
    solve(variables.map(v => readVariable(design, v).value)),
    objective.minThroughput ?? 0,
  );
  rethrowEngineFailure(baseline);
  const floor = throughputFloor(objective, baseline);
  if (baseline.detector !== null && baseline.detector !== undefined) objective.detector = baseline.detector;
  const waveFloors = objective.minThroughput === undefined && baseline.valid ? baseline.waveThroughput : [];
  const results = [];
  let best = null,
    bestIndex = null;
  const measuredAll = await measureMany(
    designs.map(make => ({ctx, ...build(make), floor: floor ?? 0, waveFloors})),
  );
  for (let index = 0; index < designs.length; index++) {
    const measured = measuredAll[index];
    results.push({
      index,
      ...(byPoints
        ? {values: input.points[index]}
        : {...(input.candidates[index].label ? {label: input.candidates[index].label} : {})}),
      ...compact(measured),
    });
    // The best feasible candidate, whether or not it beats the baseline (see improvedOnBaseline).
    if (floor !== null && better(measured, best, objective.goal, 1e-12)) {
      best = measured;
      bestIndex = index;
    }
  }
  const ranking = results
    .filter(r => r.valid)
    .sort((a, b) => (objective.goal === 'min' ? a.value - b.value : b.value - a.value))
    .map(r => r.index);
  return {
    method:
      'Explicit candidate evaluation with fixed sampling; feasibility uses the baseline throughput unless minThroughput is given.',
    objective: baseline.valid
      ? reportObjective(objective, baseline, design, best, ctx.options, floor)
      : {...objective, minThroughput: floor},
    options: ctx.options,
    ...(ctx.constraints ? {constraints: ctx.constraints} : {}),
    ...solveReport(ctx),
    ...(byPoints ? {variables} : {}),
    baseline: stripWaves(baseline),
    results,
    ranking,
    ...engineFailureReport(results),
    best: best ? {index: bestIndex, ...stripWaves(best)} : null,
    bestDesign: best ? designs[bestIndex]() : null,
    improvedOnBaseline: best ? better(best, baseline, objective.goal, 1e-12) : false,
    evaluations: designs.length + 1,
    timing: {totalMs: performance.now() - started},
    ...(floor === null
      ? {
          warning:
            'Baseline is infeasible. Results are diagnostic only; set an explicit objective.minThroughput to select a candidate.',
        }
      : {}),
  };
}
