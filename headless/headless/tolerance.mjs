import {performance} from 'node:perf_hooks';
import {internals, prng} from './search.mjs';
import {designMode} from '../lib/optics/model.ts';
import {
  COMPONENTS,
  elementRange,
  perturbElement,
  mapCompensators,
  SURFACE_COMPONENTS,
  irregularSurface,
  deviateSurface,
  fringeTerm,
  tirTilt,
} from './perturb.mjs';
import {glassSurfaces, perturbGlassData, applyGlass, auditGlass} from './glass.mjs';

const {
  keys,
  fail,
  finite,
  clone,
  readVariable,
  setVariable,
  designAt,
  context,
  measure,
  measureMany,
  build,
  compact,
  stripWaves,
  optimizeSingle,
  searchDefaults,
  better,
  rethrowEngineFailure,
  isEngineFailure,
  throughputNote,
  FATAL,
} = internals;
const DISTRIBUTIONS = ['uniform', 'normal', 'endpoint'];
const PERCENTILES = [10, 50, 80, 90, 97.7];

/** Draw one perturbation in [-delta, delta].
 * uniform: U(-d, d). normal: N(0, (d/2)^2) truncated at +/-d (2 sigma, the
 * common optical-tolerancing convention). endpoint: +/-d with equal odds. */
function draw(random, distribution, delta) {
  if (distribution === 'endpoint') return random() < 0.5 ? -delta : delta;
  if (distribution === 'uniform') return (2 * random() - 1) * delta;
  for (;;) {
    const u = 1 - random(),
      v = random();
    const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    if (Math.abs(z) <= 2) return (z * delta) / 2;
  }
}

/** Seed for trial k: independent of scheduling and of the number of trials. */
const trialSeed = (seed, k) =>
  (Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) + Math.imul(k + 1, 0xc2b2ae35)) >>> 0;

function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

/** Sensitivity analysis and Monte Carlo tolerancing of a design.
 *
 * Every perturbed design is judged with the same objective, sampling,
 * feasibility floors (nominal throughput and, by default, per-wavelength ray
 * retention) and geometry constraints as a search. Perturbed designs that
 * lose light, violate a constraint or fail to trace are reported as failures
 * and count against the yield; they are never dropped. For power objectives
 * (detectorPower, fiberPower) the lost light is the measured value, so there
 * is no throughput floor unless minThroughput sets one. Optional compensators
 * are re-optimised for every perturbed design within their bounds.
 */
export async function tolerance(engine, input) {
  keys(
    input,
    [
      'design',
      'objective',
      'options',
      'constraints',
      'tolerances',
      'trials',
      'seed',
      'compensators',
      'compensation',
      'spec',
      'budget',
    ],
    'tolerance input',
  );
  const budget = input.budget;
  if (budget !== undefined) {
    if (!budget || typeof budget !== 'object' || Array.isArray(budget))
      fail('budget must be {relative} or {absolute}.');
    keys(budget, ['relative', 'absolute'], 'budget');
    if ((budget.relative === undefined) === (budget.absolute === undefined))
      fail(
        'budget needs exactly one of relative (fraction of the nominal objective) or absolute (objective units).',
      );
    const v = budget.relative ?? budget.absolute;
    if (!finite(v) || v <= 0) fail('The budget must be a positive number.');
  }
  const {design} = input;
  const sequential = designMode(design) !== 'NSC';
  if (!Array.isArray(input.tolerances) || !input.tolerances.length || input.tolerances.length > 100)
    fail('Specify 1–100 tolerances.');
  const tolerances = input.tolerances.map(t => {
    if (t?.target === 'glass') {
      // Melt deviations: nd (absolute) and Vd (absolute) of one glass, on all
      // surfaces using it or on a listed subset (for example one element).
      keys(t, ['target', 'name', 'property', 'delta', 'distribution', 'surfaces'], 'glass tolerance');
      if (!sequential) fail('Glass tolerances apply to sequential designs.');
      if (!['index', 'abbe'].includes(t.property))
        fail('Glass tolerance property must be index (nd) or abbe (Vd).');
      if (typeof t.name !== 'string' || !t.name.trim()) fail('A glass tolerance needs the glass name.');
      const surfaces = glassSurfaces(design, t.name, t.surfaces);
      if (!finite(t.delta) || t.delta <= 0)
        fail(`Glass ${t.name} ${t.property}: delta must be positive and finite.`);
      const distribution = t.distribution ?? 'uniform';
      if (!DISTRIBUTIONS.includes(distribution)) fail(`distribution must be ${DISTRIBUTIONS.join(', ')}.`);
      const name = t.name.toUpperCase();
      return {
        glass: {name, surfaces},
        component: t.property,
        variable: {target: 'glass', name, surfaces, property: t.property},
        nominal: 0,
        delta: t.delta,
        distribution,
      };
    }
    if (t?.target === 'element') {
      // Element decentre (design units) or tilt (degrees) about the front vertex.
      keys(t, ['target', 'from', 'to', 'property', 'delta', 'distribution'], 'element tolerance');
      if (!sequential)
        fail('Element tolerances apply to sequential designs; tolerance NSC object position.N instead.');
      if (!COMPONENTS.includes(t.property))
        fail(`Element tolerance property must be ${COMPONENTS.join(', ')}.`);
      let range;
      try {
        range = elementRange(design, t.from, t.to);
      } catch (error) {
        fail(error.message);
      }
      if (!finite(t.delta) || t.delta <= 0)
        fail(`Element ${t.from}..${t.to} ${t.property}: delta must be positive and finite.`);
      const distribution = t.distribution ?? 'uniform';
      if (!DISTRIBUTIONS.includes(distribution)) fail(`distribution must be ${DISTRIBUTIONS.join(', ')}.`);
      return {
        element: {from: t.from, to: t.to},
        range,
        component: t.property,
        variable: {target: 'element', from: t.from, to: t.to, property: t.property},
        nominal: 0,
        delta: t.delta,
        distribution,
      };
    }
    if (t?.target === 'surface' && (t.surface !== undefined || SURFACE_COMPONENTS.includes(t.property))) {
      // 0.18.0: irregularity (fringes), wedge (degrees), TIR and decentre
      // (design units) of one STANDARD surface, applied as IRREGULA on a copy.
      keys(
        t,
        ['target', 'surface', 'property', 'delta', 'distribution', 'wavelength', 'angle'],
        'surface tolerance',
      );
      if (!sequential)
        fail('Surface irregularity, wedge and decentre tolerances apply to sequential designs.');
      if (!SURFACE_COMPONENTS.includes(t.property))
        fail(`Surface tolerance property must be ${SURFACE_COMPONENTS.join(', ')}.`);
      if (typeof t.surface !== 'string' || !t.surface)
        fail('A surface irregularity, wedge or decentre tolerance needs surface (the surface ID).');
      let index;
      try {
        index = irregularSurface(design, t.surface);
      } catch (error) {
        fail(error.message);
      }
      if (!finite(t.delta) || t.delta <= 0)
        fail(`Surface ${t.surface} ${t.property}: delta must be positive and finite.`);
      const distribution = t.distribution ?? 'uniform';
      if (!DISTRIBUTIONS.includes(distribution)) fail(`distribution must be ${DISTRIBUTIONS.join(', ')}.`);
      const irregularity = t.property === 'irregularity';
      if (!irregularity && (t.wavelength !== undefined || t.angle !== undefined))
        fail(`Surface ${t.surface} ${t.property}: wavelength and angle apply to irregularity only.`);
      const wavelength = t.wavelength ?? 0.6328;
      if (irregularity && !(finite(wavelength) && wavelength > 0))
        fail('The irregularity test wavelength must be positive (micrometres).');
      if (irregularity && t.angle !== undefined && !finite(t.angle))
        fail('The irregularity angle must be finite (degrees).');
      return {
        surface: {id: t.surface, semiDiameter: design.surfaces[index].semiDiameter},
        component: t.property,
        variable: {
          target: 'surface',
          surface: t.surface,
          property: t.property,
          ...(irregularity ? {wavelength, angle: t.angle ?? 0} : {}),
        },
        unit: irregularity
          ? 'fringes'
          : t.property.startsWith('wedge')
            ? 'degrees'
            : String(design.units).toLowerCase(),
        drawAngle: irregularity && t.angle === undefined,
        nominal: 0,
        delta: t.delta,
        distribution,
      };
    }
    keys(t, ['target', 'id', 'property', 'delta', 'relative', 'distribution'], 'tolerance');
    const {variable, value} = readVariable(design, {
      target: t.target,
      id: t.id,
      property: t.property,
      min: -1e300,
      max: 1e300,
    });
    if ((t.delta === undefined) === (t.relative === undefined))
      fail(
        `Tolerance ${t.target} ${t.id} ${t.property}: give exactly one of delta (design units) or relative (fraction of the nominal value).`,
      );
    const delta = t.delta ?? Math.abs(value) * t.relative;
    if (!finite(delta) || delta <= 0)
      fail(`Tolerance ${t.target} ${t.id} ${t.property}: the deviation must be positive and finite.`);
    const distribution = t.distribution ?? 'uniform';
    if (!DISTRIBUTIONS.includes(distribution)) fail(`distribution must be ${DISTRIBUTIONS.join(', ')}.`);
    return {
      variable: {target: variable.target, id: variable.id, property: variable.property},
      nominal: value,
      delta,
      distribution,
    };
  });
  const glassKey = t => `${t.glass.name}|${[...t.glass.surfaces].sort().join(',')}`;
  if (
    new Set(
      tolerances.map(t =>
        t.glass
          ? `glass:${glassKey(t)}:${t.component}`
          : t.surface
            ? `surface:${t.surface.id}:${t.component.replace('tir', 'wedge')}`
            : t.element
              ? `element:${t.element.from}..${t.element.to}:${t.component}`
              : `${t.variable.target}:${t.variable.id}:${t.variable.property}`,
      ),
    ).size !== tolerances.length
  )
    fail('Each tolerance must perturb a different property.');
  const glassGroups = [
    ...new Map(tolerances.filter(t => t.glass).map(t => [glassKey(t), t.glass])).entries(),
  ];
  for (const [i, [, a]] of glassGroups.entries())
    for (const [, b] of glassGroups.slice(i + 1))
      if (a.name === b.name && a.surfaces.some(id => b.surfaces.includes(id)))
        fail(`Glass ${a.name} tolerance groups must not share surfaces.`);
  const ranges = [
    ...new Map(tolerances.filter(t => t.element).map(t => [t.range.join('-'), t.range])).values(),
  ];
  const warnings = [];
  // Paraxial aiming aims at the nominal paraxial pupil: it does not follow a
  // decentred/tilted stop or a pupil imaged through a perturbed element.
  const stopIndex = sequential ? design.surfaces.findIndex(s => s.stop) : -1;
  if (sequential && design.aiming === 'paraxial' && ranges.some(([a]) => a <= stopIndex))
    warnings.push(
      `An element at or before the aperture stop (surface ${design.surfaces[stopIndex].id}) is decentred/tilted while the design uses paraxial ray aiming, which keeps aiming at the nominal pupil. If the stop moves with the element (for example a lens rim), set aiming to "robust" so rays are aimed through the perturbed stop.`,
    );
  for (const [i, [a, b]] of ranges.entries())
    for (const [c, d] of ranges.slice(i + 1))
      if (a <= d && c <= b) fail('Toleranced elements must not overlap.');
  const trials = input.trials ?? 50,
    seed = input.seed ?? 1;
  if (!Number.isSafeInteger(trials) || trials < 0 || trials > 2000)
    fail('trials must be an integer from 0 to 2000.');
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff)
    fail('seed must be an unsigned 32-bit integer.');
  if (input.spec !== undefined && !finite(input.spec)) fail('spec must be a finite objective threshold.');
  const compensators = input.compensators;
  if (
    compensators !== undefined &&
    (!Array.isArray(compensators) || !compensators.length || compensators.length > 10)
  )
    fail('compensators must list 1–10 bounded variables.');
  const compensation = input.compensation ?? {};
  keys(compensation, ['algorithm', 'maxEvaluations'], 'compensation');
  if (
    compensation.algorithm !== undefined &&
    !['dls', 'pattern', 'coordinate'].includes(compensation.algorithm)
  )
    fail('compensation.algorithm must be dls, pattern or coordinate.');
  if (
    compensation.maxEvaluations !== undefined &&
    (!Number.isSafeInteger(compensation.maxEvaluations) ||
      compensation.maxEvaluations < 2 ||
      compensation.maxEvaluations > 200)
  )
    fail('compensation.maxEvaluations must be an integer from 2 to 200.');
  const algorithm =
    compensation.algorithm ??
    (sequential &&
    ['rms', 'wavefront'].includes(input.objective?.metric ?? 'rms') &&
    (input.objective?.combine ?? 'rms') === 'rms'
      ? 'dls'
      : 'pattern');
  const compensationBudget = compensation.maxEvaluations ?? 20;
  // Same effective options for nominal, sensitivity and every trial.
  const effective = compensators ? searchDefaults({...input, algorithm}) : input;
  const ctx = context(engine, design, effective);
  if (compensators) compensators.forEach(v => readVariable(design, v));
  const started = performance.now();
  const nominal = await measure(ctx, clone(design), ctx.objective.minThroughput ?? 0);
  rethrowEngineFailure(nominal);
  if (!nominal.valid)
    fail(`The nominal design is infeasible: ${nominal.reason}`, 'INFEASIBLE_BASELINE', {
      details: compact(nominal),
    });
  if (!['rms', 'wavefront'].includes(ctx.objective.metric)) ctx.objective.detector = nominal.detector;
  const powerObjective = ['detectorPower', 'fiberPower', 'ramanSignal'].includes(ctx.objective.metric);
  const floors = {
    throughput: ctx.objective.minThroughput ?? (powerObjective ? 0 : nominal.throughput),
    waves: ctx.objective.minThroughput === undefined ? nominal.waveThroughput : [],
  };
  const goal = ctx.objective.goal,
    sign = goal === 'min' ? 1 : -1;
  let evaluations = 1;

  // The engine's own error for each compensated design it could not evaluate.
  const engineErrors = new WeakMap();
  // Evaluate perturbed designs; with compensators, re-optimise each one.
  const evaluateDesigns = async items => {
    if (!compensators) {
      const measured = await measureMany(
        items.map(item => ({ctx, ...item, floor: floors.throughput, waveFloors: floors.waves})),
      );
      evaluations += items.filter(item => item.design).length;
      return measured.map(m => ({
        valid: m.valid,
        value: m.value,
        throughput: m.throughput,
        ...(m.reason ? {reason: m.reason} : {}),
        ...(m.code ? {code: m.code} : {}),
        ...(m.engineFailure ? {engineFailure: true} : {}),
        ...(m.constraintViolations ? {constraintViolations: m.constraintViolations} : {}),
      }));
    }
    return Promise.all(
      items.map(async item => {
        if (item.error) return {valid: false, value: null, reason: item.error.message ?? String(item.error)};
        try {
          // A compensator on the gap after a decentred/tilted element acts on
          // the restoring coordinate break (same gap, along the system axis).
          const {variables, offsets} = mapCompensators(item.design, compensators);
          const run = await optimizeSingle(
            engine,
            {
              design: item.design,
              variables,
              objective: input.objective,
              options: effective.options,
              constraints: input.constraints,
              algorithm,
              maxEvaluations: compensationBudget,
            },
            {floors},
          );
          evaluations += run.evaluations;
          return {
            valid: run.best.valid,
            value: run.best.value,
            throughput: run.best.throughput,
            compensators: run.best.values.map((v, i) => v - offsets[i]),
            compensationEvaluations: run.evaluations,
          };
        } catch (error) {
          if (FATAL.has(error?.code)) throw error;
          // A perturbed design that is infeasible before compensation, or whose
          // compensator leaves its bounds, is a failed trial.
          evaluations += 1;
          // The engine could not evaluate the perturbed design (time limit, crash): not a verdict on it.
          const notEvaluated = isEngineFailure(error);
          const row = {
            valid: false,
            value: null,
            reason: notEvaluated
              ? `Perturbed design not evaluated: ${error.message}`
              : error.code === 'INFEASIBLE_BASELINE'
                ? error.message.replace(
                    'The baseline is infeasible',
                    'Perturbed design infeasible before compensation',
                  )
                : error.message,
            ...(error.code ? {code: error.code} : {}),
            ...(notEvaluated ? {engineFailure: true} : {}),
            // A geometry or first-order limit broken before compensation keeps its violations, as without compensators.
            ...(error.details?.constraintViolations
              ? {constraintViolations: error.details.constraintViolations}
              : {}),
          };
          if (notEvaluated) engineErrors.set(row, error);
          return row;
        }
      }),
    );
  };
  // Base dispersion data per toleranced glass, and an engine audit of the
  // extreme perturbations of every glass group before any trial runs.
  const glassData = new Map();
  for (const name of new Set(glassGroups.map(([, g]) => g.name)))
    glassData.set(name, await engine.request({action: 'glass_data', design, name}));
  const glassAudit = [];
  for (const [index, [key, group]] of glassGroups.entries()) {
    const delta = component =>
      tolerances.find(t => t.glass && glassKey(t) === key && t.component === component)?.delta ?? 0;
    const [dn, dv] = [delta('index'), delta('abbe')];
    const corners = [...new Set([-1, 1].flatMap(a => [-1, 1].map(b => `${a * dn},${b * dv}`)))]
      .map(c => c.split(',').map(Number))
      .filter(([x, y]) => x !== 0 || y !== 0);
    const rows = [];
    for (const [x, y] of corners) {
      const {
        design: _,
        glass,
        ...row
      } = await auditGlass(
        engine,
        design,
        group.surfaces,
        glassData.get(group.name),
        x,
        y,
        `${group.name}~TOL${index + 1}`,
      );
      if (!row.ok)
        fail(`Perturbed glass audit failed for ${group.name}: ${JSON.stringify(row)}`, 'ENGINE_ERROR');
      rows.push(row);
    }
    const data = glassData.get(group.name);
    glassAudit.push({
      glass: group.name,
      surfaces: group.surfaces,
      source: data.source,
      conversionError: data.conversionError,
      nominal: {nd: data.reference.d, vd: (data.reference.d - 1) / (data.reference.F - data.reference.C)},
      corners: rows,
    });
  }
  const offsetKey = {'decenter.x': 'dx', 'decenter.y': 'dy', 'tilt.x': 'tx', 'tilt.y': 'ty', 'tilt.z': 'tz'};
  const perturbed = (deviations, angles = null) =>
    build(() => {
      // Prescription properties (batched into one patchDesign call), then glasses,
      // then surface irregularity, wedge and decentre (IRREGULA), then coordinate breaks.
      const vars = [],
        vals = [];
      for (let i = 0; i < tolerances.length; i++) {
        const t = tolerances[i];
        if (!t.element && !t.glass && !t.surface && deviations[i] !== 0) {
          vars.push(t.variable);
          vals.push(t.nominal + deviations[i]);
        }
      }
      let d = designAt(design, vars, vals);
      for (const [index, [key, group]] of glassGroups.entries()) {
        const pick = component => {
          const i = tolerances.findIndex(t => t.glass && glassKey(t) === key && t.component === component);
          return i < 0 ? 0 : deviations[i];
        };
        const [dn, dv] = [pick('index'), pick('abbe')];
        if (dn === 0 && dv === 0) continue;
        const data = glassData.get(group.name);
        d = applyGlass(
          d,
          group.surfaces,
          perturbGlassData(data.glass, data.reference, dn, dv, `${group.name}~TOL${index + 1}`).glass,
        );
      }
      const surfaces = new Map();
      tolerances.forEach((t, i) => {
        if (!t.surface || deviations[i] === 0) return;
        const v = deviations[i],
          m = surfaces.get(t.surface.id) ?? {};
        surfaces.set(t.surface.id, m);
        if (t.component === 'irregularity') {
          m.zs = m.za = fringeTerm(v, t.variable.wavelength, design.units);
          m.angle = angles?.[i] ?? t.variable.angle;
        } else if (t.component.startsWith('tir'))
          m[t.component === 'tir.x' ? 'tx' : 'ty'] = tirTilt(v, t.surface.semiDiameter);
        else m[{'wedge.x': 'tx', 'wedge.y': 'ty', 'decenter.x': 'dx', 'decenter.y': 'dy'}[t.component]] = v;
      });
      for (const [id, values] of surfaces) d = deviateSurface(d, id, values);
      const elements = new Map();
      tolerances.forEach((t, i) => {
        if (!t.element || deviations[i] === 0) return;
        const key = `${t.element.from}..${t.element.to}`;
        if (!elements.has(key)) elements.set(key, {element: t.element, offsets: {}});
        elements.get(key).offsets[offsetKey[t.component]] = deviations[i];
      });
      for (const {element, offsets} of elements.values()) d = perturbElement(d, element, offsets);
      return d;
    });

  const reference = compensators
    ? (await evaluateDesigns([{design: clone(design)}]))[0]
    : {valid: true, value: nominal.value};
  if (reference.engineFailure) throw engineErrors.get(reference);
  if (!reference.valid)
    fail(`Compensating the nominal design failed: ${reference.reason}`, 'INFEASIBLE_BASELINE');
  const change = r => (r.valid ? sign * (r.value - reference.value) : null);

  // Sensitivity: each tolerance alone at +delta and -delta.
  const zero = tolerances.map(() => 0);
  const sensitivityItems = tolerances.flatMap((t, i) =>
    [+1, -1].map(direction => perturbed(zero.map((_, j) => (j === i ? direction * t.delta : 0)))),
  );
  // Monte Carlo: every tolerance drawn independently in every trial.
  // An irregularity without a given angle gets a uniform angle in [0, 180)
  // degrees (the astigmatism repeats every 180), drawn after the deviations so
  // the other draws are those of a run without it.
  const angleDraws = [];
  const draws = Array.from({length: trials}, (_, k) => {
    const random = prng(trialSeed(seed, k));
    const deviations = tolerances.map(t => draw(random, t.distribution, t.delta));
    angleDraws.push(tolerances.map(t => (t.drawAngle ? random() * 180 : null)));
    return deviations;
  });
  const results = await evaluateDesigns([
    ...sensitivityItems,
    ...draws.map((deviations, k) => perturbed(deviations, angleDraws[k])),
  ]);
  const irregular = tolerances.some(t => t.component === 'irregularity' && t.surface);
  const sensitivity = tolerances
    .map((t, i) => {
      const [plus, minus] = [results[2 * i], results[2 * i + 1]];
      const worst = [plus, minus].every(r => r.valid) ? Math.max(change(plus), change(minus), 0) : null;
      return {
        ...t.variable,
        ...(t.unit ? {unit: t.unit} : {}),
        nominal: t.nominal,
        delta: t.delta,
        distribution: t.distribution,
        plus: {...plus, change: change(plus)},
        minus: {...minus, change: change(minus)},
        worstChange: worst,
        ...(worst === null
          ? {failure: 'A +/- delta perturbation is infeasible (see plus/minus reason).'}
          : {}),
      };
    })
    .sort((a, b) => (b.worstChange ?? Infinity) - (a.worstChange ?? Infinity));
  const changes = sensitivity.map(s => s.worstChange).filter(v => v !== null);
  const rss = Math.sqrt(changes.reduce((sum, c) => sum + c * c, 0));
  // A tolerance without a worst change (a +/- delta design is infeasible or
  // was not evaluated) cannot enter the sums. These are the worst rows, so the
  // sums are lower bounds and say which rows they leave out.
  const excluded = sensitivity
    .filter(s => s.worstChange === null)
    .map(({nominal: _n, distribution, plus, minus, worstChange, failure, ...row}) => row);
  const lowerBound = excluded.length
    ? ` The figure is a lower bound: ${excluded.length} of ${tolerances.length} tolerances are left out (listed under excluded) because a +/- delta perturbation is infeasible or was not evaluated.`
    : '';
  if (excluded.length)
    warnings.push(
      `rss and linearWorstCase leave out ${excluded.length} of ${tolerances.length} tolerances (listed under excluded) whose +/- delta perturbation is infeasible or was not evaluated: both figures are lower bounds, not estimates for all listed tolerances. See the plus/minus reasons in sensitivity.`,
    );

  // Inverse sensitivity: for each tolerance alone, the largest deviation (searched in log steps
  // below its delta) whose +/- perturbations both stay within the budget.
  let inverse = null;
  if (budget) {
    const allowance = budget.absolute ?? budget.relative * Math.abs(reference.value);
    const rows = [];
    for (const [i, t] of tolerances.entries()) {
      const at = async delta => {
        const [plus, minus] = await evaluateDesigns(
          [+1, -1].map(direction => perturbed(zero.map((_, j) => (j === i ? direction * delta : 0)))),
        );
        const changes = [plus, minus].map(change),
          failed = [plus, minus].find(r => !r.valid);
        return {
          delta,
          worst: changes.some(c => c === null) ? Infinity : Math.max(...changes, 0),
          limitedBy:
            changes[0] === null || (changes[1] !== null && changes[0] >= changes[1]) ? 'plus' : 'minus',
          ...(failed ? {infeasible: failed.reason} : {}),
        };
      };
      // A limit set by an infeasible perturbation (for example the throughput floor) is reported with its reason.
      const why = point => (point.infeasible ? {infeasible: point.infeasible} : {});
      // The sensitivity pass already measured +/- delta (results[2i], results[2i+1]).
      const fullChanges = [results[2 * i], results[2 * i + 1]].map(change),
        fullFailed = [results[2 * i], results[2 * i + 1]].find(r => !r.valid);
      const fullWorst = fullChanges.some(c => c === null) ? Infinity : Math.max(...fullChanges, 0);
      const row = {...t.variable, ...(t.unit ? {unit: t.unit} : {}), delta: t.delta};
      if (fullWorst <= allowance) {
        rows.push({...row, allowable: t.delta, reachedDelta: true, changeAtAllowable: fullWorst});
        continue;
      }
      let ok = await at(t.delta / 1024);
      if (ok.worst > allowance) {
        rows.push({
          ...row,
          allowable: null,
          belowSearch: t.delta / 1024,
          limitedBy: ok.limitedBy,
          ...why(ok),
        });
        continue;
      }
      let bad = {delta: t.delta, worst: fullWorst, ...(fullFailed ? {infeasible: fullFailed.reason} : {})};
      for (let step = 0; step < 8; step++) {
        const mid = await at(Math.sqrt(ok.delta * bad.delta));
        if (mid.worst <= allowance) ok = mid;
        else bad = mid;
      }
      rows.push({
        ...row,
        allowable: ok.delta,
        changeAtAllowable: ok.worst,
        limitedBy: bad.limitedBy ?? ok.limitedBy,
        fractionOfDelta: ok.delta / t.delta,
        ...why(bad),
      });
    }
    rows.sort(
      (a, b) =>
        (a.allowable === null ? -1 : a.allowable / a.delta) -
        (b.allowable === null ? -1 : b.allowable / b.delta),
    );
    inverse = {
      budget,
      allowance,
      rows,
      note: 'Each tolerance alone: the largest deviation (3 % search resolution) whose +/- perturbations both change the objective by no more than the allowance. Tightest first, relative to the given delta; reachedDelta: the given delta itself is within budget. infeasible: the limit is an infeasible perturbation (reason given; for example the default throughput floor of an RMS objective, which objective.minThroughput sets), not the budget. Deviations combine in a build, so allocate below these limits (see monteCarlo).',
    };
  }

  const trialRows = draws.map((deviations, k) => ({
    trial: k,
    ...results[sensitivityItems.length + k],
    deviations,
    ...(irregular
      ? {
          irregularityAngles: tolerances.flatMap((t, i) =>
            t.component === 'irregularity' && t.surface
              ? [{surface: t.surface.id, angle: angleDraws[k][i] ?? t.variable.angle}]
              : [],
          ),
        }
      : {}),
  }));
  const valid = trialRows
    .filter(r => r.valid)
    .map(r => r.value)
    .sort((a, b) => sign * (a - b));
  const failures = {};
  for (const r of trialRows)
    if (!r.valid) {
      const key = r.engineFailure
        ? 'engine failure (not evaluated)'
        : r.constraintViolations
          ? `geometry: ${r.constraintViolations[0].constraint}`
          : /Throughput|retention/i.test(r.reason ?? '')
            ? 'ray loss (throughput below nominal)'
            : 'other';
      failures[key] = (failures[key] ?? 0) + 1;
    }
  // Trials the engine could not evaluate count as failed (the yield stays
  // conservative) but are reported apart: they say nothing about the design.
  const notEvaluated = trialRows.filter(r => r.engineFailure).length;
  if (notEvaluated)
    warnings.push(
      `${notEvaluated} of ${trials} Monte Carlo trials were not evaluated (engine time limit, crash or internal error). They count as failed in the statistics and the yield but say nothing about the design: raise the time limit or run again.`,
    );
  const lostSensitivity = results.slice(0, sensitivityItems.length).filter(r => r.engineFailure).length;
  if (lostSensitivity)
    warnings.push(
      `${lostSensitivity} sensitivity evaluation(s) were not evaluated (engine time limit, crash or internal error); those rows report a failure that is not a property of the design.`,
    );
  const mean = valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : null;
  const std =
    valid.length > 1 ? Math.sqrt(valid.reduce((a, v) => a + (v - mean) ** 2, 0) / (valid.length - 1)) : null;
  const monteCarlo = trials
    ? {
        trials,
        seed,
        valid: valid.length,
        failed: trials - valid.length,
        ...(notEvaluated ? {notEvaluated} : {}),
        failures,
        statistics: valid.length
          ? {
              mean,
              standardDeviation: std,
              best: valid[0],
              worst: valid.at(-1),
              percentiles: Object.fromEntries(PERCENTILES.map(p => [p, percentile(valid, p)])),
              percentileMeaning: `p% of the feasible trials have an objective ${goal === 'min' ? 'at or below' : 'at or above'} the listed value.`,
            }
          : null,
        ...(input.spec !== undefined
          ? {
              yield: {
                spec: input.spec,
                passed: trialRows.filter(r => r.valid && sign * (r.value - input.spec) <= 0).length,
                fraction: trials
                  ? trialRows.filter(r => r.valid && sign * (r.value - input.spec) <= 0).length / trials
                  : null,
                note: 'Failed trials count as not passing.',
              },
            }
          : {}),
        worstTrials: [...trialRows]
          .sort((a, b) =>
            (a.valid ? sign * a.value : Infinity) < (b.valid ? sign * b.value : Infinity) ? 1 : -1,
          )
          .slice(0, 5),
      }
    : null;
  return {
    method: `Sensitivity at +/-delta per tolerance and ${trials} Monte Carlo trials with independent ${[...new Set(tolerances.map(t => t.distribution))].join('/')} perturbations (normal = sigma delta/2 truncated at +/-delta).${compensators ? ` Compensators re-optimised per design with ${algorithm} (${compensationBudget} evaluations).` : ' No compensators.'}`,
    assumptions:
      'Perturbations are independent and limited to the listed prescription properties and element decentres/tilts (coordinate breaks pivoting about each element front vertex; downstream surfaces keep their positions). Glass nd/Vd deviations use exact perturbed AGF entries (n′² = α + s·n², solved for nd and Vd at the d, F, C lines; partial-dispersion shape otherwise kept). Surface irregularity, wedge, TIR and surface decentre act on one STANDARD surface made a Irregular surface (IRREGULA) on the copy; irregularity is the half spherical, half astigmatism model (Zs = Za = wavelength x fringes / 4, the astigmatism angle drawn uniformly in [0, 180) degrees per trial unless given); mid-spatial-frequency errors and measured surface maps are not represented. Inhomogeneity and birefringence are not modelled; clearances of tilted elements to their neighbours are not checked. Feasibility uses the nominal throughput floors; failed trials are reported, never dropped.',
    objective: {
      ...ctx.objective,
      unit:
        ctx.objective.metric === 'ramanSignal'
          ? design.raman.calibrated
            ? 'W'
            : 'a.u.'
          : ['detectorPower', 'fiberPower'].includes(ctx.objective.metric)
            ? 'W'
            : ctx.objective.metric === 'wavefront'
              ? 'waves'
              : 'mm',
      ...throughputNote(ctx.objective, ctx.options),
    },
    options: ctx.options,
    ...(ctx.constraints ? {constraints: ctx.constraints} : {}),
    nominal: stripWaves(nominal),
    ...(compensators
      ? {
          compensatedNominal: reference,
          compensators,
          compensation: {algorithm, maxEvaluations: compensationBudget},
        }
      : {}),
    sensitivity,
    rss: {
      change: rss,
      estimatedValue: reference.value + sign * rss,
      ...(excluded.length ? {excluded} : {}),
      note: `Root-sum-square of the worst one-at-a-time degradations; a first-order estimate that ignores interactions.${lowerBound}`,
    },
    linearWorstCase: {
      change: changes.reduce((a, b) => a + b, 0),
      ...(excluded.length
        ? {excluded, note: `Sum of the worst one-at-a-time degradations.${lowerBound}`}
        : {}),
    },
    monteCarlo,
    ...(inverse ? {inverse} : {}),
    ...(glassAudit.length ? {glassAudit} : {}),
    ...(warnings.length ? {warnings} : {}),
    evaluations,
    timing: {totalMs: performance.now() - started},
  };
}
