// The objective, the search options and the variables of a search: checking
// them, reading a variable's value and bounds from a design, and building the
// design at given variable values. Also the small helpers that every search
// module shares.
import {parameterIndex} from '../nsc-build.mjs';
import {patchDesign, NAMED_PARAMETERS} from '../design.mjs';
import {designMode} from '../../lib/optics/model.ts';
import {normalizeOptions} from '../engine-options.mjs';
import {OwbError} from '../errors.mjs';

export const finite = value => typeof value === 'number' && Number.isFinite(value);
export const clone = value => structuredClone(value);
export const nsc = design => designMode(design) === 'NSC';
export const fail = (message, code = 'INVALID_SEARCH', extra) => {
  throw new OwbError(code, message, extra);
};
export const keys = (value, allowed, context) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${context} must be an object.`);
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) fail(`Unknown ${context} property: ${key}. Allowed: ${allowed.join(', ')}.`);
};
export const sequentialMetric = metric => metric === 'rms' || metric === 'wavefront';

export function normalizedObjective(design, objective = {}, options = {}) {
  keys(
    objective,
    [
      'metric',
      'source',
      'grid',
      'depthMm',
      'maxElasticPower',
      'detector',
      'detectors',
      'goal',
      'minThroughput',
      'fields',
      'fieldWeights',
      'combine',
      'reference',
    ],
    'objective',
  );
  const sequential = !nsc(design);
  const metric = objective.metric ?? (sequential ? 'rms' : 'detectorRms');
  if (!['rms', 'wavefront', 'detectorRms', 'detectorPower', 'fiberPower', 'ramanSignal'].includes(metric))
    fail('metric must be rms, wavefront, detectorRms, detectorPower, fiberPower or ramanSignal.');
  if (metric === 'ramanSignal') {
    if (!design.raman) fail('Add a Raman sample before optimizing collection.');
    if (options.sources || options.beam || options.multiplier)
      fail('Use options.rays and objective.source for Raman searches.');
    if (options.rays !== undefined && options.rays < 128) fail('Use at least 128 Raman histories.');
    if (
      objective.grid !== undefined &&
      (!Number.isInteger(objective.grid) || objective.grid < 8 || objective.grid > 64)
    )
      fail('Raman grid must be an integer from 8 to 64.');
    if (objective.source !== undefined && (!Number.isInteger(objective.source) || objective.source < 1))
      fail('Choose a valid excitation source.');
    for (const key of ['depthMm', 'maxElasticPower'])
      if (objective[key] !== undefined && (!finite(objective[key]) || objective[key] < 0))
        fail('Invalid ' + key);
    if (objective.depthMm === 0) fail('depthMm must be positive.');
    if (objective.detectors !== undefined) {
      const ids = objective.detectors;
      if (objective.detector !== undefined) fail('Choose either detector or detectors for Raman collection.');
      if (
        !Array.isArray(ids) ||
        !ids.length ||
        new Set(ids).size !== ids.length ||
        ids.some(id => !design.objects.some(o => o.index === id && o.type === 'NSC_DETE'))
      )
        fail('Choose distinct receiver object numbers in detectors.');
    }
  } else if (
    ['source', 'detectors', 'grid', 'depthMm', 'maxElasticPower'].some(k => objective[k] !== undefined)
  )
    fail('source, detectors, grid, depthMm and maxElasticPower apply only to ramanSignal.');
  const seqMetric = metric === 'rms' || metric === 'wavefront';
  if ((seqMetric && !sequential) || (!seqMetric && sequential))
    fail('The objective metric does not match the sequential/non-sequential design mode.');
  if (
    objective.reference !== undefined &&
    (metric !== 'wavefront' || !['centroid', 'chief'].includes(objective.reference))
  )
    fail(
      'objective.reference applies to the wavefront metric: centroid (piston and tilt removed, default) or chief (piston removed).',
    );
  if (metric === 'wavefront' && options.pupilSampling !== undefined && options.pupilSampling !== 'gaussian')
    fail(
      'The wavefront metric uses Gaussian pupil quadrature; remove pupilSampling or set it to "gaussian".',
    );
  const goal =
    objective.goal ??
    (metric === 'detectorPower' || metric === 'fiberPower' || metric === 'ramanSignal' ? 'max' : 'min');
  if (!['min', 'max'].includes(goal)) fail('objective.goal must be min or max.');
  if (
    objective.detector !== undefined &&
    (!Number.isSafeInteger(objective.detector) || objective.detector < 1)
  )
    fail('objective.detector must be a positive object index.');
  if (seqMetric && objective.detector !== undefined)
    fail('A sequential objective has no detector object index.');
  if (
    objective.minThroughput !== undefined &&
    (!finite(objective.minThroughput) || objective.minThroughput < 0)
  )
    fail('minThroughput must be a finite nonnegative ratio.');
  const out = {
    ...clone(objective),
    metric,
    goal,
    ...(metric === 'wavefront' ? {reference: objective.reference ?? 'centroid'} : {}),
  };
  if (!sequential) {
    for (const key of ['fields', 'fieldWeights', 'combine'])
      if (objective[key] !== undefined) fail(`objective.${key} applies to sequential rms objectives only.`);
    return out;
  }
  const count = design.fields.length;
  if (objective.fields !== undefined && options.field !== undefined)
    fail('Use objective.fields (or options.field), not both.');
  let fields;
  if (objective.fields === undefined) fields = [options.field ?? 0];
  else if (objective.fields === 'all') fields = design.fields.map((_, i) => i);
  else if (
    Array.isArray(objective.fields) &&
    objective.fields.length &&
    objective.fields.every(f => Number.isSafeInteger(f) && f >= 0 && f < count) &&
    new Set(objective.fields).size === objective.fields.length
  )
    fields = [...objective.fields];
  else fail(`objective.fields must be "all" or distinct field indices 0-${count - 1}.`);
  let weights = objective.fieldWeights;
  if (weights === undefined) weights = fields.map(f => design.fields[f].weight);
  else if (
    !Array.isArray(weights) ||
    weights.length !== fields.length ||
    weights.some(w => !finite(w) || w < 0)
  )
    fail('objective.fieldWeights must give one finite nonnegative weight per objective field.');
  if (!(weights.reduce((a, b) => a + b, 0) > 0))
    fail('At least one objective field needs a positive weight.');
  const combine = objective.combine ?? 'rms';
  if (!['rms', 'mean', 'max'].includes(combine))
    fail('objective.combine must be rms (weighted quadratic mean), mean or max.');
  return {...out, fields, fieldWeights: [...weights], combine};
}

export function searchOptions(design, options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options))
    fail('options must be an object.', 'INVALID_OPTIONS');
  const seed = options.seed ?? 42;
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff)
    fail('options.seed must be an integer between 0 and 4294967295.', 'INVALID_OPTIONS');
  const result = {...clone(options), seed};
  // Reject unsupported options before any trace. Sequential searches may also
  // choose the metrics pupil sampling (hexapolar default, or gaussian).
  const {pupilSampling, arms, ...trace} = result;
  normalizeOptions(design, 'trace', trace);
  if (pupilSampling !== undefined || arms !== undefined) {
    if (nsc(design)) fail('pupilSampling and arms apply to sequential designs.', 'INVALID_OPTIONS');
    normalizeOptions(design, 'merit', {
      ...(pupilSampling !== undefined ? {pupilSampling} : {}),
      ...(arms !== undefined ? {arms} : {}),
    });
    if (arms !== undefined && pupilSampling !== 'gaussian')
      fail('arms applies to pupilSampling "gaussian" only.', 'INVALID_OPTIONS');
  }
  return result;
}

/** params index of a named 0.17.0 surface parameter (radiusX, conicX, focalLength). */
function namedIndex(item, name) {
  const [index, types] = NAMED_PARAMETERS[name];
  if (!types.includes(item.type))
    fail(`${name} applies to ${types.join(' or ')} surfaces, not ${item.type}.`);
  return index;
}

export function readVariable(design, variable) {
  keys(variable, ['target', 'id', 'property', 'min', 'max', 'step'], 'variable');
  const {target, id, property} = variable;
  if (!['surface', 'object'].includes(target)) fail('Variable target must be surface or object.');
  if (typeof property !== 'string') fail('Variable property must be a string.');
  let value, item;
  if (target === 'surface') {
    if (nsc(design)) fail('Surface variables require a sequential design.');
    if (typeof id !== 'string' || !id) fail('A surface variable needs a stable surface id.');
    item = design.surfaces?.find(s => s.id === id);
    if (!item) fail(`Unknown surface: ${id}.`);
    if (['radius', 'thickness', 'conic', 'semiDiameter'].includes(property)) value = item[property];
    // Curvature (1/radius, flat = 0) is better conditioned than radius and can
    // pass through a flat surface; the design still stores the radius.
    else if (property === 'curvature') value = item.radius ? 1 / item.radius : 0;
    else if (/^params\.[0-7]$/.test(property)) value = item.params?.[Number(property.split('.')[1])];
    // 0.17.0: x radius (toroidal radius of rotation), its curvature, x conic and
    // ideal-lens focal length, stored in params by surface type.
    else if (Object.hasOwn(NAMED_PARAMETERS, property))
      value = item.params?.[namedIndex(item, property)] ?? 0;
    else if (property === 'curvatureX') {
      const r = item.params?.[namedIndex(item, 'radiusX')] ?? 0;
      value = r ? 1 / r : 0;
    } else fail(`Unsupported surface variable: ${property}.`);
  } else {
    if (!nsc(design)) fail('Object variables require a non-sequential design.');
    if (!Number.isSafeInteger(id) || id < 1)
      fail('An object variable needs a positive numeric object index.');
    const matches = (design.objects ?? []).filter(o => o.index === id);
    if (matches.length !== 1) fail(`Object ${id} does not identify one unique non-sequential object.`);
    item = matches[0];
    if (/^position\.[0-5]$/.test(property)) {
      const position = item.raw
        .find(line => /^\s*NSOP\s/i.test(line))
        ?.trim()
        .split(/\s+/)
        .slice(1, 7);
      value = Number(position?.[Number(property.split('.')[1])]?.replace(/[dD]/g, 'e'));
    } else if (/^parameter\..+/.test(property)) {
      // parameter.<index> or parameter.<name> (catalog.objects[].parameters).
      const index = parameterIndex(item.type, property.slice('parameter.'.length));
      value = Number(item.parameters.find(p => String(p.index) === index)?.value.replace(/[dD]/g, 'e'));
      // A search must compare the same sampling and detector resolution.
      if (item.type === 'NSC_SR2A' && [1, 2, 3, 4, 5].includes(Number(index)))
        fail(
          'Source ray count, power, wavelength selection and display parameters cannot be optimization variables.',
        );
      if (item.type === 'NSC_DETE')
        fail(
          'Detector dimensions and sampling/settings cannot be optimization variables because they change the detector-grid measurement. Detector placement is supported.',
        );
    } else fail(`Unsupported object variable: ${property}.`);
  }
  if (!finite(value)) fail(`Variable ${target} ${id} ${property} is not a finite number.`);
  if (!finite(variable.min) || !finite(variable.max) || variable.min >= variable.max)
    fail('Every variable needs finite min < max bounds.');
  // A curvature is stored as its radius, and 1/(1/c) can differ from c by a
  // rounding step: a value that close to a bound is on the bound, so that a
  // search which ended on a bound can be resumed from its best design.
  if (property === 'curvature' || property === 'curvatureX')
    for (const bound of [variable.min, variable.max])
      if (Math.abs(value - bound) <= 2 * Number.EPSILON * Math.abs(bound)) value = bound;
  if (value < variable.min || value > variable.max)
    fail(`Initial ${target} ${id} ${property} is outside its bounds.`);
  const step = variable.step ?? (variable.max - variable.min) / 4;
  if (!finite(step) || step <= 0 || step > variable.max - variable.min)
    fail('Variable step must be positive and no larger than its bound range.');
  return {variable: clone(variable), value, step};
}

export function setVariable(design, variable, value) {
  const {target, id, property} = variable;
  const edit = {target, id};
  if (target === 'surface') {
    if (property.startsWith('params.')) {
      edit.params = [...design.surfaces.find(s => s.id === id).params];
      edit.params[Number(property.split('.')[1])] = value;
    } else if (property === 'curvature') edit.radius = value === 0 ? 0 : 1 / value;
    else if (property === 'curvatureX') edit.radiusX = value === 0 ? 0 : 1 / value;
    else edit[property] = value;
  } else if (property.startsWith('position.')) {
    edit.position = design.objects
      .find(o => o.index === id)
      .raw.find(line => /^\s*NSOP\s/i.test(line))
      .trim()
      .split(/\s+/)
      .slice(1, 7)
      .map(v => Number(v.replace(/[dD]/g, 'e')));
    edit.position[Number(property.split('.')[1])] = value;
  } else edit.parameters = {[property.slice('parameter.'.length)]: value};
  return patchDesign(design, [edit]);
}

export function designAt(design, variables, values) {
  if (!variables.length) return clone(design);
  if (variables.length === 1) return setVariable(design, variables[0], values[0]);
  // Merge edits targeting the same surface/object into a single patchDesign call.
  const merged = new Map();
  const edits = [];
  for (let i = 0; i < variables.length; i++) {
    const {target, id, property} = variables[i];
    const value = values[i];
    const key = `${target}:${id}`;
    let edit = merged.get(key);
    if (!edit) {
      edit = {target, id};
      merged.set(key, edit);
      edits.push(edit);
    }
    if (target === 'surface') {
      if (property.startsWith('params.')) {
        if (!edit.params) edit.params = [...design.surfaces.find(s => s.id === id).params];
        edit.params[Number(property.split('.')[1])] = value;
      } else if (property === 'curvature') edit.radius = value === 0 ? 0 : 1 / value;
      else if (property === 'curvatureX') edit.radiusX = value === 0 ? 0 : 1 / value;
      else edit[property] = value;
    } else if (property.startsWith('position.')) {
      if (!edit.position) {
        edit.position = design.objects
          .find(o => o.index === id)
          .raw.find(line => /^\s*NSOP\s/i.test(line))
          .trim()
          .split(/\s+/)
          .slice(1, 7)
          .map(v => Number(v.replace(/[dD]/g, 'e')));
      }
      edit.position[Number(property.split('.')[1])] = value;
    } else {
      if (!edit.parameters) edit.parameters = {};
      edit.parameters[property.slice('parameter.'.length)] = value;
    }
  }
  return patchDesign(design, edits);
}
