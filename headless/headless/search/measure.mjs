// Measuring one candidate and judging it: the engine call for a sequential or
// NSC design, the objective value and throughput read from the result, and
// feasibility (throughput floors, geometry, layout and first-order
// constraints, solves). Also the report helpers that every search shares.
import {summarizeResult} from '../summary.mjs';
import {normalizeConstraints, constraintViolations, firstOrderViolations} from '../geometry.mjs';
import {nscEnvelope} from '../envelope.mjs';
import {prepareSolves, solvedProperties} from '../solves.mjs';
import {OwbError} from '../errors.mjs';
import {
  finite,
  clone,
  nsc,
  fail,
  sequentialMetric,
  normalizedObjective,
  searchOptions,
  designAt,
} from './objective.mjs';

// Engine failures that end a search instead of marking one candidate invalid.
export const FATAL = new Set(['ENGINE_CLOSED', 'ENGINE_UNAVAILABLE']);
// Engine failures that say nothing about the design: the candidate was not
// evaluated. It stays out of the search like an invalid candidate, but is
// marked (engineFailure) and counted in the report instead of passing as physics.
const ENGINE_FAILURES = new Set(['TIMEOUT', 'ENGINE_CRASHED', 'ENGINE_ERROR']);

function combine(values, weights, rule) {
  if (values.length === 1) return values[0];
  const total = weights.reduce((a, b) => a + b, 0);
  if (rule === 'max') return Math.max(...values.filter((_, i) => weights[i] > 0));
  if (rule === 'mean') return values.reduce((sum, v, i) => sum + weights[i] * v, 0) / total;
  return Math.sqrt(values.reduce((sum, v, i) => sum + weights[i] * v * v, 0) / total);
}

function sequentialMeasurement(result, objective) {
  const rows = result?.fields;
  if (!Array.isArray(rows) || rows.length !== objective.fields.length)
    fail('The engine did not return the requested fields.', 'ENGINE_ERROR');
  const fields = rows.map((row, i) => {
    const metrics = row.metrics ?? {};
    const launched = metrics.launched,
      lost = metrics.lost;
    if (row.field !== objective.fields[i])
      fail('The engine returned fields in an unexpected order.', 'ENGINE_ERROR');
    if (!finite(launched) || launched <= 0 || !finite(lost) || lost < 0 || lost >= launched)
      fail(`Field ${row.field}: no valid image rays or invalid ray accounting.`, 'PHYSICS_REJECTED');
    const value = objective.metric === 'wavefront' ? metrics.wavefrontRms : metrics.rms;
    if (!finite(value) || value < 0)
      fail(
        `Field ${row.field}: the trace did not return a finite nonnegative ${objective.metric === 'wavefront' ? 'RMS wavefront error' : 'RMS radius'}.`,
        'PHYSICS_REJECTED',
      );
    // Throughput. Hexapolar sampling: the share of the launched rays that
    // reach the image. That is a ray count, not an area: the outer ring lies
    // on the pupil edge, so a clip at the edge removes the whole ring (6N of
    // 1 + 3N(N + 1) rays at N rings, 22 % at 8 rings) whatever area is lost.
    // Gaussian quadrature nodes carry area weights, so for them the engine's
    // area-weighted pupilTransmission is used: the transmitted share of the
    // pupil area. A pupil that loses no ray reports exactly 1 either way.
    const spots = row.spots ?? [],
      weighted = lost > 0 && spots.length > 0 && spots.every(s => finite(s.pupilTransmission));
    const share = s =>
      weighted && s.lost > 0 ? Math.min(1, s.pupilTransmission) : (s.launched - s.lost) / s.launched;
    return {
      field: row.field,
      rms: value,
      ...(objective.metric === 'wavefront' ? {strehl: metrics.strehl} : {}),
      throughput: weighted
        ? spots.reduce((sum, s) => sum + share(s), 0) / spots.length
        : (launched - lost) / launched,
      waves: spots.map(s => ({field: row.field, wavelength: s.wavelength, throughput: share(s)})),
    };
  });
  const value = combine(
    fields.map(f => f.rms),
    objective.fieldWeights,
    objective.combine,
  );
  const paraxial = rows[0].metrics ?? {};
  const firstOrder = {
    efl: finite(paraxial.efl) ? paraxial.efl : null,
    bfl: finite(paraxial.bfl) ? paraxial.bfl : null,
    fNumber: finite(paraxial.fno) ? paraxial.fno : null,
  };
  const measurement = {
    value,
    throughput: Math.min(...fields.map(f => f.throughput)),
    detector: null,
    firstOrder,
    waveThroughput: fields.flatMap(f => f.waves),
    fields: fields.map(({waves, ...f}) => f),
    summary: {
      engine: result.executionEngine ?? null,
      fields: rows.map(({metrics: {residuals, lostRays, ...metrics}, ...row}) => ({...row, metrics})),
      warnings: result.warnings ?? [],
      elapsedMs: result.elapsedMs ?? null,
      lengthUnit: 'mm',
      ...(result.sampling ? {sampling: result.sampling} : {}),
    },
  };
  if (rows.every(row => Array.isArray(row.metrics.residuals))) {
    // Scale each field's residuals by sqrt(normalised field weight): the sum
    // of squares is then value**2 for the weighted quadratic-mean objective.
    const total = objective.fieldWeights.reduce((a, b) => a + b, 0);
    measurement.residuals = rows.flatMap((row, i) => {
      const scale = rows.length === 1 ? 1 : Math.sqrt(objective.fieldWeights[i] / total);
      return row.metrics.residuals.map(v => v * scale);
    });
    measurement.raySignature = rows
      .map(row => `${row.field}:${(row.metrics.lostRays ?? []).join(',')}`)
      .join(';');
  }
  return measurement;
}

function detectorMeasurement(result, objective) {
  const metrics = result.metrics ?? {};
  const detectors = result.detectors ?? [];
  if (!detectors.length) fail('No detector results.', 'PHYSICS_REJECTED');
  const detector =
    objective.detector === undefined
      ? detectors.length === 1
        ? detectors[0]
        : null
      : detectors.find(d => d.object === objective.detector);
  if (!detector) fail('Choose objective.detector explicitly when the system has multiple detectors.');
  if (
    !finite(metrics.inputPower) ||
    metrics.inputPower <= 0 ||
    !finite(detector.hits) ||
    detector.hits <= 0 ||
    !finite(detector.power) ||
    detector.power <= 0
  )
    fail('No positive detected power/hits, or invalid input power.', 'PHYSICS_REJECTED');
  if (objective.metric === 'fiberPower' && !detector.fiber)
    fail(
      `objective.detector ${detector.object} is not a fibre collector; add one with an edit {"target":"fiber"} and use its core object.`,
    );
  // fiberPower: power inside the core and the fibre NA, after reflection at the end face.
  const value =
    objective.metric === 'detectorPower'
      ? detector.power
      : objective.metric === 'fiberPower'
        ? detector.fiber.acceptedPower
        : detector.rmsRadius;
  if (!finite(value) || value < 0)
    fail('The detector objective is not finite and nonnegative.', 'PHYSICS_REJECTED');
  const summary = summarizeResult(result);
  return {
    value,
    throughput: (objective.metric === 'fiberPower' ? value : detector.power) / metrics.inputPower,
    unresolvedFraction: (metrics.unresolvedPower ?? 0) / metrics.inputPower,
    detector: detector.object,
    waveThroughput: [],
    summary,
    detectorSummary: {
      object: detector.object,
      hits: detector.hits,
      power: detector.power,
      rmsRadius: detector.rmsRadius ?? null,
      ...(detector.pixels ? {pixels: detector.pixels} : {}),
      ...(finite(detector.rmsInPixels) ? {rmsInPixels: detector.rmsInPixels} : {}),
    },
  };
}

// Rays the engine stopped at unresolvable interactions carry no measurement; a
// candidate is not judged when they hold more than this share of the input power.
export const MAX_UNRESOLVED_FRACTION = 1e-3;

function constraintFailure(measurement, floor, waveFloors = []) {
  const tolerance = 1e-10;
  if (measurement.unresolvedFraction > MAX_UNRESOLVED_FRACTION)
    return `${(100 * measurement.unresolvedFraction).toPrecision(2)}% of the input power was stopped at interactions the engine could not resolve (limit ${100 * MAX_UNRESOLVED_FRACTION}%); see the trace's unresolved events.`;
  if (measurement.throughput + tolerance < floor)
    return `Throughput ${measurement.throughput} is below the required ${floor}.`;
  for (const baseline of waveFloors) {
    const wave = measurement.waveThroughput.find(
      w => w.wavelength === baseline.wavelength && w.field === baseline.field,
    );
    if (!wave || !finite(wave.throughput) || wave.throughput + tolerance < baseline.throughput)
      return `Image-ray retention at wavelength ${baseline.wavelength}${baseline.field !== undefined ? ` in field ${baseline.field}` : ''} decreased.`;
  }
  return null;
}

/** One evaluation context: everything that must stay fixed between candidates. */
export function context(engine, design, input) {
  const options = searchOptions(design, input.options);
  const objective = normalizedObjective(design, input.objective, options);
  if (objective.metric === 'ramanSignal') options.rays ??= 20000;
  const constraints = normalizeConstraints(design, input.constraints);
  return {engine, objective, options, constraints, sequential: !nsc(design), design};
}

function meritPayload(ctx, design) {
  const pupil =
    ctx.options.pupilSampling === 'gaussian'
      ? {pupilSampling: 'gaussian', ...(ctx.options.arms !== undefined ? {arms: ctx.options.arms} : {})}
      : {};
  const wavefront =
    ctx.objective.metric === 'wavefront'
      ? {
          metric: 'wavefront',
          reference: ctx.objective.reference,
          pupilSampling: 'gaussian',
          ...(ctx.options.arms !== undefined ? {arms: ctx.options.arms} : {}),
        }
      : {};
  return {
    action: 'merit',
    design,
    options: {
      rings: ctx.options.rings ?? 8,
      fields: ctx.objective.fields,
      ...pupil,
      ...wavefront,
      ...(ctx.residuals ? {residuals: true} : {}),
    },
  };
}

/** Candidate builder for a search: variables set, then the solves applied.
 * Variables may not change a solved quantity. */
export async function solvedBuilder(ctx, design, solves, variables) {
  ctx.solver = solves === undefined ? null : await prepareSolves(ctx.engine, design, solves);
  if (ctx.solver)
    for (const [id, property] of solvedProperties(ctx.solver.solves))
      if (variables.some(v => v.target === 'surface' && v.id === id && v.property === property))
        fail(`Variable ${id} ${property} is set by a solve; remove the variable or the solve.`);
  return values => {
    const d = variables.length ? designAt(design, variables, values) : clone(design);
    return ctx.solver ? ctx.solver.apply(d) : d;
  };
}

export function solveReport(ctx) {
  return ctx.solver
    ? {
        solves: {
          applied: ctx.solver.solves,
          wavelength: ctx.solver.wavelength,
          method:
            "Closed-form paraxial (y-nu) solves at the primary wavelength, applied in surface order to every candidate including the baseline; the engine's paraxial EFL is checked against every focal-length target.",
        },
      }
    : {};
}

/** True for an error that says the engine could not evaluate a design (time
 * limit, crash, internal error), not that the design is bad. */
export const isEngineFailure = error => ENGINE_FAILURES.has(error?.code);

// The engine's own error for each measurement it could not make. Kept beside
// the row, not on it, so that history rows and reports stay plain data.
const engineErrors = new WeakMap();

/** An invalid candidate; engine-level failures end the search instead. A
 * time limit, crash or internal engine error marks the candidate as not
 * evaluated (engineFailure) rather than as a rejected design. */
function invalid(error) {
  if (FATAL.has(error?.code)) throw error;
  const row = {
    valid: false,
    value: null,
    throughput: null,
    reason: error?.message ?? String(error),
    ...(error?.code ? {code: error.code} : {}),
    ...(isEngineFailure(error) ? {engineFailure: true} : {}),
  };
  if (row.engineFailure) engineErrors.set(row, error);
  return row;
}

/** For a baseline measurement. A baseline the engine could not evaluate says
 * nothing about the design, so the search ends with the engine's own error
 * (its code, retryable flag and hint) instead of INFEASIBLE_BASELINE. Does
 * nothing for any other measurement. */
export function rethrowEngineFailure(measurement) {
  if (!measurement?.engineFailure) return;
  const error = engineErrors.get(measurement);
  throw error instanceof Error
    ? error
    : new OwbError(measurement.code, measurement.reason, {
        retryable: error?.retryable ?? measurement.code !== 'ENGINE_ERROR',
        ...(error?.hint ? {hint: error.hint} : {}),
      });
}

/** A crashed runtime restarts on its next request, so that one request is
 * repeated once; any other failure is reported as it is. */
async function engineCall(run) {
  try {
    return await run();
  } catch (error) {
    if (error?.code !== 'ENGINE_CRASHED') throw error;
    return run();
  }
}

/** Candidates the engine could not evaluate, for a report: {engineFailures} or {}. */
export function engineFailureReport(rows) {
  const codes = {};
  for (const row of rows)
    if (row?.engineFailure) codes[row.code ?? 'ENGINE_ERROR'] = (codes[row.code ?? 'ENGINE_ERROR'] ?? 0) + 1;
  const count = Object.values(codes).reduce((a, b) => a + b, 0);
  return count
    ? {
        engineFailures: {
          count,
          codes,
          note: 'These candidates were not evaluated (time limit, runtime crash or internal engine error). They were left out of the search like infeasible candidates but say nothing about the design; raise the time limit or re-run to evaluate them.',
        },
      }
    : {};
}

function geometryFailure(ctx, design) {
  if (!ctx.constraints) return null;
  const violations = constraintViolations(design, ctx.constraints);
  return violations.length
    ? {
        valid: false,
        value: null,
        throughput: null,
        reason: `Geometry constraint violated: ${violations[0].message}`,
        constraintViolations: violations,
      }
    : null;
}

// NSC layout limits need the candidate's outlines: one engine audit before
// tracing. Overlaps are compared with those of the context's baseline design.
const overlapKey = o =>
  [...o.objects.map(id => `object ${id}`), ...o.mounts.map(id => `mount ${id}`)].sort().join(' | ');
async function layoutFailure(ctx, design) {
  const c = ctx.constraints;
  if (!c || (c.maxEnvelope === undefined && !c.noNewOverlaps)) return null;
  const layout = async d =>
    nscEnvelope((await ctx.engine.request({action: 'inspect', design: d, options: {}})).geometry, d);
  if (c.noNewOverlaps && !ctx.baselineOverlaps)
    ctx.baselineOverlaps = new Set((await layout(ctx.design)).boxOverlaps.map(overlapKey));
  const {envelope, boxOverlaps} = await layout(design),
    violations = [];
  (c.maxEnvelope ?? []).forEach((limit, k) => {
    if (limit !== null && envelope.size[k] > limit + 1e-9)
      violations.push({
        constraint: 'maxEnvelope',
        axis: 'xyz'[k],
        limit,
        actual: envelope.size[k],
        message: `the envelope is ${+envelope.size[k].toPrecision(6)} mm in ${'xyz'[k]} (limit ${limit} mm)`,
      });
  });
  if (c.noNewOverlaps)
    for (const o of boxOverlaps)
      if (!ctx.baselineOverlaps.has(overlapKey(o)))
        violations.push({
          constraint: 'noNewOverlaps',
          parts: overlapKey(o),
          depth: o.depth,
          message: `${o.names.join(' and ')} (${overlapKey(o)}) intersect by ${+o.depth.toPrecision(4)} mm`,
        });
  return violations.length
    ? {
        valid: false,
        value: null,
        throughput: null,
        reason: `Layout constraint violated: ${violations[0].message}.`,
        constraintViolations: violations,
      }
    : null;
}

function finish(measurement, floor, waveFloors, ctx) {
  let reason = constraintFailure(measurement, floor, waveFloors);
  if (!reason && ctx?.sequential && measurement.firstOrder) {
    // A solve is trusted only when the engine reproduces its target. Both are
    // in mm here: the engine works in mm, and solver.targets are converted
    // from the design units of the solve values.
    for (const target of ctx.solver?.targets ?? []) {
      const efl = measurement.firstOrder.efl;
      if (!finite(efl) || Math.abs(efl - target) > 1e-9 * Math.max(1, Math.abs(target))) {
        reason = `The engine's paraxial EFL ${efl} mm differs from the solve target ${target} mm.`;
        break;
      }
    }
    const violations = reason ? [] : firstOrderViolations(measurement.firstOrder, ctx.constraints);
    if (violations.length)
      return {
        valid: false,
        ...measurement,
        reason: `First-order constraint violated: ${violations[0].message}`,
        constraintViolations: violations,
      };
  }
  return {valid: !reason, ...measurement, ...(reason ? {reason} : {})};
}

export async function measure(ctx, design, floor = 0, waveFloors = []) {
  try {
    const blocked = ctx.sequential ? geometryFailure(ctx, design) : await layoutFailure(ctx, design);
    if (blocked) return blocked;
    if (ctx.sequential) {
      const payload = meritPayload(ctx, design);
      const result = await engineCall(() =>
        typeof ctx.engine.merit === 'function'
          ? ctx.engine.merit(payload)
          : ctx.engine.request(payload, {detail: 'summary'}),
      );
      return finish(sequentialMeasurement(result, ctx.objective), floor, waveFloors, ctx);
    }
    if (ctx.objective.metric === 'ramanSignal') {
      const {detector, detectors, source, depthMm, grid, maxElasticPower} = ctx.objective;
      const options = {
        ...ctx.options,
        source,
        depthMm,
        grid,
        detectors: detectors ?? (detector ? [detector] : undefined),
        method: 'adjoint',
        maps: false,
      };
      const r = await engineCall(() =>
        ctx.engine.request({action: 'raman', design, options}, {detail: 'summary'}),
      );
      const a = r.adjoint;
      if (a.truncated)
        fail('Raman paths reached maxDepth. Increase the optical bounce limit.', 'PHYSICS_REJECTED');
      if (!(a.detected > 0)) fail('No collected Raman signal resolved.', 'PHYSICS_REJECTED');
      if (a.elasticPower > maxElasticPower)
        fail('Elastic return exceeds maxElasticPower.', 'PHYSICS_REJECTED');
      return finish(
        {
          value: a.target,
          throughput: a.efficiency,
          unresolvedFraction: 0,
          detector: detectors ? undefined : r.detectors[0],
          detectorSummary: {
            ...(detectors ? {objects: r.detectors} : {object: r.detectors[0]}),
            ramanSignal: a.target,
            elasticPower: a.elasticPower,
          },
          waveThroughput: [],
          preparation: r.preparation,
          summary: {
            engine: r.executionEngine,
            unit: r.unit,
            depthMm: r.depthMm,
            detected: a.detected,
            target: a.target,
            standardError: a.targetStandardError,
            elasticStandardError: a.elasticStandardError,
            elasticPower: a.elasticPower,
            medianDepth: a.medianDepth,
            depth90: a.depth90,
            warnings: r.warnings,
          },
        },
        floor,
        waveFloors,
        ctx,
      );
    }
    const result = await engineCall(() =>
      ctx.engine.request({action: 'trace', design, options: clone(ctx.options)}, {detail: 'summary'}),
    );
    if (result?.error) fail(String(result.error), 'PHYSICS_REJECTED');
    const measurement = detectorMeasurement(result, ctx.objective);
    if (result.preparation) measurement.preparation = result.preparation;
    return finish(measurement, floor, waveFloors, ctx);
  } catch (error) {
    return invalid(error);
  }
}

/** Measure independent candidates. items: [{ctx, design | error, floor, waveFloors}].
 * Sequential candidates are measured concurrently through engine.merit, which
 * spreads them over the Python worker pool; results are identical to
 * measuring them one by one and come back in input order. Engines without
 * merit() use one requestBatch; NSC candidates run one by one.
 * Geometry-violating candidates are never sent to the engine. */
export async function measureMany(items) {
  const out = new Array(items.length),
    engine = items[0]?.ctx.engine;
  if (
    items.length > 1 &&
    typeof engine?.merit === 'function' &&
    items.every(item => item.ctx.sequential && item.ctx.engine === engine)
  )
    return Promise.all(
      items.map(item =>
        item.error
          ? invalid(item.error)
          : measure(item.ctx, item.design, item.floor ?? 0, item.waveFloors ?? []),
      ),
    );
  const batchable =
    items.length > 1 &&
    typeof engine?.requestBatch === 'function' &&
    items.every(item => item.ctx.sequential && item.ctx.engine === engine);
  if (!batchable) {
    for (let i = 0; i < items.length; i++)
      out[i] = items[i].error
        ? invalid(items[i].error)
        : await measure(items[i].ctx, items[i].design, items[i].floor ?? 0, items[i].waveFloors ?? []);
    return out;
  }
  const queued = [];
  items.forEach((item, i) => {
    if (item.error) {
      out[i] = invalid(item.error);
      return;
    }
    const blocked = geometryFailure(item.ctx, item.design);
    if (blocked) out[i] = blocked;
    else queued.push(i);
  });
  if (queued.length) {
    const replies = await engine.requestBatch(queued.map(i => meritPayload(items[i].ctx, items[i].design)));
    const crashed = [];
    replies.forEach((reply, k) => {
      const item = items[queued[k]];
      if (!reply.ok && reply.error?.code === 'ENGINE_CRASHED') {
        crashed.push(queued[k]);
        return;
      }
      if (!reply.ok) {
        out[queued[k]] = invalid(reply.error);
        return;
      }
      try {
        out[queued[k]] = finish(
          sequentialMeasurement(reply.result, item.ctx.objective),
          item.floor ?? 0,
          item.waveFloors ?? [],
          item.ctx,
        );
      } catch (error) {
        out[queued[k]] = invalid(error);
      }
    });
    // Items lost to a crashed runtime are measured again, one by one.
    for (const i of crashed)
      out[i] = await measure(items[i].ctx, items[i].design, items[i].floor ?? 0, items[i].waveFloors ?? []);
  }
  return out;
}

export const build = make => {
  try {
    return {design: make()};
  } catch (error) {
    return {error};
  }
};

/** History rows stay small: no per-evaluation summaries or arrays. */
export function compact(measurement) {
  const {summary, waveThroughput, detectorSummary, residuals, raySignature, ...rest} = measurement;
  return {...rest, ...(detectorSummary ? {detector: detectorSummary} : {})};
}

export function stripWaves(measurement) {
  const {waveThroughput, detectorSummary, residuals, raySignature, ...rest} = measurement;
  return {...rest, ...(detectorSummary ? {detector: detectorSummary} : {})};
}

/** A power metric that is minimised (stray light): the lost light is the
 * objective, so it cannot also be held at the baseline's level. */
const powerMinimised = objective =>
  objective.goal === 'min' && (objective.metric === 'detectorPower' || objective.metric === 'fiberPower');

/** The throughput floor of a search: objective.minThroughput when given,
 * otherwise the baseline's own throughput (null when the baseline is not
 * valid and so cannot set one). A minimised power metric has no default
 * floor (0). */
export function throughputFloor(objective, baseline) {
  if (objective.minThroughput !== undefined) return objective.minThroughput;
  if (powerMinimised(objective) || objective.metric === 'ramanSignal') return 0;
  return baseline.valid ? baseline.throughput : null;
}

/** What the reported throughput of a sequential design is, for a report:
 * {throughputNote} with hexapolar sampling, {} otherwise. */
export function throughputNote(objective, options) {
  return sequentialMetric(objective.metric) && options?.pupilSampling !== 'gaussian'
    ? {
        throughputNote:
          'With hexapolar sampling the throughput is a ray count: the share of the traced rays that reach the image. The outer ring sits on the pupil edge, so a clip at the edge removes that whole ring (22 % of the rays at 8 rings) whatever area is lost. options.pupilSampling "gaussian" gives the transmitted share of the pupil area.',
      }
    : {};
}

export function better(candidate, current, goal, tolerance) {
  if (!candidate.valid) return false;
  if (!current?.valid) return true;
  const delta = goal === 'min' ? current.value - candidate.value : candidate.value - current.value;
  return delta > tolerance * Math.max(1, Math.abs(current.value));
}

/** floor: the throughput floor the search applied (see throughputFloor). */
export function reportObjective(objective, baseline, design, best, options, floor) {
  const sequential = sequentialMetric(objective.metric);
  const combined =
    objective.fields?.length > 1
      ? ` Fields combined by weighted ${objective.combine === 'rms' ? 'quadratic mean' : objective.combine}.`
      : '';
  const report = {
    ...objective,
    ...(!sequential ? {detector: baseline.detector} : {}),
    minThroughput: floor,
    throughputPolicy:
      objective.minThroughput !== undefined
        ? 'Use the explicit minimum throughput (applied to the worst objective field for sequential designs).'
        : powerMinimised(objective)
          ? 'No throughput floor: the minimised power is the objective. Set objective.minThroughput to require a minimum detected/input power.'
          : sequential
            ? 'Preserve baseline ray throughput in every objective field; per-field, per-wavelength image-ray retention also cannot decrease.'
            : 'Preserve baseline detected/input power.',
    unit:
      objective.metric === 'detectorPower' || objective.metric === 'fiberPower'
        ? 'W'
        : objective.metric === 'wavefront'
          ? 'waves'
          : 'mm',
    ...(objective.metric === 'fiberPower'
      ? {
          measurement:
            'Power entering the fibre core within its NA, after Fresnel reflection at the end face (engine fibre collector).',
        }
      : {}),
    ...(objective.metric === 'detectorRms'
      ? {
          measurement:
            'Power-weighted RMS radius about the centroid, computed from detector pixel centres on the fixed-resolution grid.',
        }
      : {}),
    ...(objective.metric === 'rms'
      ? {
          measurement: `Polychromatic RMS spot radius about each field's weighted centroid (design wavelength weights, ${options?.pupilSampling === 'gaussian' ? 'Gaussian-quadrature' : 'equal-weight hexapolar'} pupil sampling).${combined}`,
        }
      : {}),
    ...(objective.metric === 'wavefront'
      ? {
          measurement: `RMS wavefront error in waves (each wavelength in its own waves), ${objective.reference === 'chief' ? 'piston removed (chief-ray reference)' : 'piston and tilt removed (centroid reference)'}; reference sphere centred on each wavelength's chief ray with its radius to the paraxial exit pupil; Gaussian pupil quadrature; wavelengths combined in quadrature with the design weights. Lateral colour is not part of this metric (each wavelength has its own reference): check it with the spot (rms) objective or report.${combined}`,
        }
      : {}),
    ...(!sequential
      ? {
          throughputNote:
            'Detected power / launched input power. Transmissive detectors can record repeated crossings, so this ratio is not necessarily a single-pass efficiency.',
        }
      : throughputNote(objective, options)),
  };
  if (objective.metric === 'ramanSignal') {
    report.unit = design.raman.calibrated ? 'W' : 'a.u.';
    report.measurement =
      'Adjoint Raman signal integrated over peaks and selected depth. Check the winner with combined transport and a finer grid.';
    report.throughputPolicy = 'Minimum collected fraction of all generated Raman light. Defaults to zero.';
    report.throughputNote = 'Total collected / generated Stokes signal, including all depths.';
  }
  if (sequential && objective.fields.length < design.fields.length)
    report.coverageWarning = `The objective uses field(s) ${objective.fields.join(', ')} of ${design.fields.length}. Other fields are not optimised; use objective.fields:"all" or check them with verify.`;
  if (objective.metric === 'detectorRms') {
    const pitch = baseline.detectorSummary?.pixels?.pitch;
    const pixels = [baseline, best].map(m => m?.detectorSummary?.rmsInPixels).filter(finite);
    if (pitch)
      report.resolution = {
        pixelPitch: pitch,
        rmsInPixels: {
          baseline: baseline.detectorSummary?.rmsInPixels ?? null,
          best: best?.detectorSummary?.rmsInPixels ?? null,
        },
      };
    if (pixels.some(p => p < 2))
      report.resolutionWarning =
        'The detector RMS is within two pixel pitches; the grid-based metric is resolution-limited. Verify with a finer detector (verify reports the change when the pixel count is doubled).';
  }
  return report;
}
