// Verification: re-measuring a design at denser sampling (more pupil rings;
// for NSC more rays, several seeds and a finer detector grid), and comparing
// the baseline and the best design of a search under that sampling.
import {patchDesign} from '../design.mjs';
import {finite, clone, fail, keys} from './objective.mjs';
import {context, measure, measureMany, compact} from './measure.mjs';

export function verifySpec(value) {
  if (value === undefined || value === false) return null;
  if (value === true) return {};
  keys(value, ['rings', 'seeds', 'rayMultiplier', 'detectorResolution', 'relativeTolerance'], 'verify');
  if (
    value.rings !== undefined &&
    (!Array.isArray(value.rings) ||
      !value.rings.length ||
      value.rings.length > 6 ||
      value.rings.some(r => !Number.isSafeInteger(r) || r < 2 || r > 100))
  )
    fail('verify.rings must list 1-6 ring counts from 2 to 100.');
  if (
    value.seeds !== undefined &&
    (!Number.isSafeInteger(value.seeds) || value.seeds < 2 || value.seeds > 20)
  )
    fail('verify.seeds must be an integer from 2 to 20.');
  if (
    value.rayMultiplier !== undefined &&
    (!Number.isSafeInteger(value.rayMultiplier) || value.rayMultiplier < 1 || value.rayMultiplier > 100)
  )
    fail('verify.rayMultiplier must be an integer from 1 to 100.');
  if (value.detectorResolution !== undefined && typeof value.detectorResolution !== 'boolean')
    fail('verify.detectorResolution must be boolean.');
  if (
    value.relativeTolerance !== undefined &&
    (!finite(value.relativeTolerance) || value.relativeTolerance <= 0 || value.relativeTolerance >= 1)
  )
    fail('verify.relativeTolerance must be between 0 and 1.');
  return value;
}

function scaledRays(options, multiplier) {
  const out = clone(options),
    cap = 1000000;
  if (finite(out.rays)) out.rays = Math.min(cap, out.rays * multiplier);
  else if (Array.isArray(out.sources))
    out.sources = out.sources.map(s => ({...s, rays: Math.min(cap, s.rays * multiplier)}));
  return out;
}

const mean = values => values.reduce((a, b) => a + b, 0) / values.length;
const sd = values =>
  values.length < 2
    ? 0
    : Math.sqrt(values.reduce((a, v) => a + (v - mean(values)) ** 2, 0) / (values.length - 1));

/** Re-measure one design at increased sampling.
 * Sequential: the objective at increasing pupil ring counts plus every field.
 * NSC: the objective over several seeds at more rays, plus the change when the
 * detector pixel count is doubled (a grid-resolution check).
 */
export async function verifyDesign(engine, input, floors = {}) {
  keys(input, ['design', 'objective', 'options', 'constraints', 'verify'], 'verify input');
  const spec = verifySpec(input.verify ?? true);
  const {design} = input;
  const base = context(engine, design, input);
  const tolerance = spec.relativeTolerance ?? 0.02;
  const out = {method: '', objective: base.objective, relativeTolerance: tolerance};
  if (base.sequential) {
    const start = base.options.rings ?? 8;
    const rings = spec.rings ?? [...new Set([start, Math.min(100, start * 2), Math.min(100, start * 4)])];
    out.method = `Objective re-evaluated at increasing ${base.options.pupilSampling === 'gaussian' ? 'Gaussian-quadrature radial node' : 'hexapolar ring'} counts (deterministic sampling); all design fields reported at the densest sampling${base.options.pupilSampling === 'gaussian' ? '' : '; a Gaussian-quadrature reference quantifies the hexapolar sampling bias'}.`;
    const all = {
      ...base,
      objective: {
        ...base.objective,
        fields: design.fields.map((_, i) => i),
        fieldWeights: design.fields.map(f => (f.weight > 0 ? f.weight : 0)),
        combine: base.objective.combine,
      },
    };
    if (all.objective.fieldWeights.every(w => w === 0))
      all.objective.fieldWeights = all.objective.fieldWeights.map(() => 1);
    // Equal-weight hexapolar sampling over-weights the pupil edge, so its RMS
    // converges slowly from above; a Gaussian-quadrature estimate of the same
    // objective (16 radial nodes x 32 arms) quantifies the bias. All levels
    // are independent and measured as one batch.
    const quadrature = base.options.pupilSampling !== 'gaussian';
    const measured = await measureMany([
      ...rings.map(ring => ({
        ctx: {...base, options: {...base.options, rings: ring}},
        design,
        floor: floors.throughput ?? 0,
        waveFloors: floors.waves?.[ring] ?? [],
      })),
      {ctx: {...all, options: {...base.options, rings: rings.at(-1)}}, design},
      ...(quadrature
        ? [
            {
              ctx: {...base, options: {...base.options, rings: 16, pupilSampling: 'gaussian', arms: 32}},
              design,
            },
          ]
        : []),
    ]);
    out.levels = rings.map((ring, k) => ({
      rings: ring,
      ...compact(measured[k]),
      waveThroughput: measured[k].waveThroughput,
    }));
    const dense = measured[rings.length];
    out.allFields = {
      rings: rings.at(-1),
      valid: dense.valid,
      fields: dense.fields ?? null,
      ...(dense.reason ? {reason: dense.reason} : {}),
    };
    if (quadrature) {
      const g = measured[rings.length + 1];
      const densest = out.levels.at(-1);
      out.quadratureReference = {
        pupilSampling: 'gaussian',
        radialNodes: 16,
        arms: 32,
        valid: g.valid,
        value: g.valid ? g.value : null,
        fields: g.fields ?? null,
        hexapolarBias: g.valid && densest.valid ? densest.value / g.value - 1 : null,
        ...(g.reason ? {reason: g.reason} : {}),
      };
    }
    // Convergence compares the two densest levels; one level proves nothing.
    const compared = out.levels.length >= 2,
      last = out.levels.at(-1),
      previous = compared ? out.levels.at(-2) : null;
    out.relativeChange =
      compared && previous.valid && last.valid
        ? Math.abs(last.value - previous.value) / Math.max(Math.abs(last.value), Number.MIN_VALUE)
        : null;
    out.converged = compared ? out.relativeChange !== null && out.relativeChange <= tolerance : null;
    if (!compared)
      out.convergenceNote =
        'Convergence needs at least two sampling levels; only one was measured (give verify.rings two or more counts).';
    out.value = last.valid ? last.value : null;
    out.valid = out.levels.every(l => l.valid);
    return out;
  }
  const seeds = spec.seeds ?? 5,
    multiplier = spec.rayMultiplier ?? 4;
  const options = scaledRays(base.options, multiplier);
  out.method = `Objective re-evaluated over ${seeds} consecutive seeds with ${multiplier}x rays (capped at 1,000,000 per source)${spec.detectorResolution === false || base.objective.metric === 'ramanSignal' ? '' : ', plus a detector-resolution check with doubled pixel counts'}.`;
  if (!finite(base.options.rays) && !Array.isArray(base.options.sources))
    out.note = 'Ray counts come from the design workspace settings and were not scaled.';
  out.samples = [];
  for (let k = 0; k < seeds; k++) {
    const ctx = {...base, options: {...options, seed: (base.options.seed + k) >>> 0}};
    const m = await measure(ctx, design, floors.throughput ?? 0);
    out.samples.push({seed: ctx.options.seed, ...compact(m)});
  }
  const values = out.samples.filter(s => s.valid).map(s => s.value);
  out.valid = values.length === seeds;
  out.value = values.length ? mean(values) : null;
  out.standardDeviation = values.length ? sd(values) : null;
  out.standardError = values.length ? sd(values) / Math.sqrt(values.length) : null;
  out.relativeStandardError = out.value ? out.standardError / Math.abs(out.value) : null;
  out.converged = out.valid && out.relativeStandardError !== null && out.relativeStandardError <= tolerance;
  out.options = options;
  if (base.objective.metric === 'ramanSignal' && spec.detectorResolution !== false) {
    const grid = base.objective.grid ?? 32;
    if (grid < 64) {
      const finer = Math.min(64, grid * 2);
      const fine = await measure(
        {...base, options, objective: {...base.objective, grid: finer}},
        design,
        floors.throughput ?? 0,
      );
      const first = out.samples[0];
      const relativeChange =
        fine.valid && first.valid && fine.value > 0 ? Math.abs(fine.value - first.value) / fine.value : null;
      out.gridCheck = {grid, finer, value: fine.value, relativeChange};
      out.converged = out.converged && relativeChange !== null && relativeChange <= tolerance;
      out.valid = out.valid && fine.valid;
      out.method += ' The first seed is also checked with a finer sample grid.';
    } else out.note = 'Already at maximum sample grid. Verify with independent forward transport.';
  }
  if (
    spec.detectorResolution !== false &&
    !['detectorPower', 'fiberPower', 'ramanSignal'].includes(base.objective.metric)
  ) {
    const detectorId = base.objective.detector ?? out.samples.find(s => s.detector)?.detector?.object;
    const object = design.objects.find(o => o.index === detectorId);
    const parameter = index =>
      Number(object?.parameters.find(p => String(p.index) === String(index))?.value.replace(/[dD]/g, 'e'));
    const nx = parameter(3),
      ny = parameter(4);
    if (object && finite(nx) && finite(ny) && nx * ny * 4 <= 4000000) {
      const finer = patchDesign(design, [
        {target: 'object', id: detectorId, parameters: {3: nx * 2, 4: ny * 2}},
      ]);
      const ctx = {...base, options: {...options, seed: base.options.seed}};
      const coarse = out.samples[0],
        fine = await measure(ctx, finer);
      const change =
        coarse.valid && fine.valid
          ? Math.abs(fine.value - coarse.value) / Math.max(Math.abs(coarse.value), Number.MIN_VALUE)
          : null;
      out.detectorResolution = {
        pixels: [nx, ny],
        doubled: [nx * 2, ny * 2],
        value: coarse.value,
        valueAtDoubledResolution: fine.valid ? fine.value : null,
        relativeChange: change,
        resolutionLimited: change === null ? null : change > tolerance,
        ...(fine.valid ? {} : {reason: fine.reason}),
      };
    } else
      out.detectorResolution = {
        checked: false,
        reason:
          'Doubling the pixel count would exceed the 4-million-pixel detector limit, or the detector was not found.',
      };
  }
  return out;
}

/** Verify baseline and best with identical, denser sampling. */
export async function compareVerified(
  engine,
  {design, bestDesign, objective, options, constraints, goal},
  spec,
) {
  const request = d => ({design: d, objective, options, constraints, verify: spec});
  const baseline = await verifyDesign(engine, request(design));
  // The best design must keep the baseline's throughput at the verification sampling.
  const floors = {throughput: objective?.minThroughput ?? (objective?.metric === 'ramanSignal' ? 0 : null)};
  if (baseline.levels) {
    floors.waves = Object.fromEntries(
      baseline.levels.map(l => [l.rings, objective?.minThroughput === undefined ? l.waveThroughput : []]),
    );
    if (floors.throughput === null)
      floors.throughput = Math.min(...baseline.levels.filter(l => l.valid).map(l => l.throughput));
  } else if (floors.throughput === null)
    floors.throughput = Math.min(...baseline.samples.filter(s => s.valid).map(s => s.throughput));
  if (!finite(floors.throughput)) floors.throughput = 0;
  const best = await verifyDesign(engine, request(bestDesign), floors);
  const sign = goal === 'min' ? 1 : -1;
  let confirmed = false,
    evidence;
  if (baseline.levels) {
    confirmed = baseline.valid && best.valid && sign * (baseline.value - best.value) > 0;
    evidence = {baselineAtDensest: baseline.value, bestAtDensest: best.value};
  } else {
    const pairs = baseline.samples
      .map((s, i) => [s, best.samples[i]])
      .filter(([a, b]) => a.valid && b.valid)
      .map(([a, b]) => sign * (a.value - b.value));
    const m = pairs.length ? mean(pairs) : null,
      e = pairs.length > 1 ? sd(pairs) / Math.sqrt(pairs.length) : null;
    confirmed = best.valid && baseline.valid && m !== null && m > 0 && (e === 0 || m > 3 * e);
    evidence = {
      meanPairedImprovement: m,
      standardError: e,
      criterion: 'mean paired improvement over common seeds > 3 standard errors',
    };
  }
  if (objective?.metric === 'ramanSignal') {
    // A precise, repeatable optimum on a coarse grid can disappear on
    // refinement. Require the same direction of improvement on both grids.
    evidence.gridImprovement =
      baseline.gridCheck && best.gridCheck && baseline.valid && best.valid
        ? sign * (baseline.gridCheck.value - best.gridCheck.value)
        : null;
    evidence.criterion += ' and converged sampling with improvement on the finer grid when checked';
    confirmed =
      confirmed &&
      baseline.converged &&
      best.converged &&
      (evidence.gridImprovement === null || evidence.gridImprovement > 0);
  }
  for (const v of [baseline, best]) for (const row of v.levels ?? []) delete row.waveThroughput;
  return {
    baseline,
    best,
    improvementConfirmed: confirmed,
    evidence,
    note: 'Verification repeats the objective at denser sampling with the same feasibility rules. It does not check manufacturing tolerances or untested fields/wavelengths beyond those reported.',
  };
}
