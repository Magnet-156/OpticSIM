// Option checking for engine requests: the options each action accepts for a
// sequential or NSC design, with nothing silently ignored. Used by the engine
// for every request and by searches before their first trace.
import {designMode} from '../lib/optics/model.ts';
import {nscSourceOverview, nscWorkspaceSettings} from '../lib/optics/nsc-workspace.ts';
import {fail} from './errors.mjs';

function objectOptions(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail('INVALID_OPTIONS', `${name} must be an object`);
  return value;
}
function onlyKeys(value, allowed, name) {
  const unknown = Object.keys(value).filter(key => !allowed.includes(key));
  if (unknown.length)
    fail(
      'INVALID_OPTIONS',
      `Unsupported ${name}: ${unknown.join(', ')}. Supported: ${allowed.join(', ') || '(none)'}`,
      {details: {unsupported: unknown, supported: allowed}},
    );
}
function integer(value, low, high, name) {
  if (!Number.isInteger(value) || value < low || value > high)
    fail('INVALID_OPTIONS', `${name} must be an integer from ${low} to ${high}`);
}

/** Strict headless options: no silently ignored sampling controls. */
export function normalizeOptions(design, action, value = {}) {
  objectOptions(value, 'options');
  const options = structuredClone(value);
  const nsc = design && designMode(design) === 'NSC';
  if (nsc) {
    const allowed =
      action === 'trace'
        ? ['rays', 'sources', 'multiplier', 'maxDepth', 'seed', 'beam']
        : action === 'inspect'
          ? ['rays', 'sources']
          : [];
    onlyKeys(options, allowed, `NSC ${action} options`);
    if ('rays' in options && 'sources' in options)
      fail('INVALID_OPTIONS', 'Use either rays or sources, not both');
    if ('multiplier' in options && ![1, 4, 16].includes(options.multiplier))
      fail('INVALID_OPTIONS', 'multiplier must be 1, 4 or 16');
    if ('maxDepth' in options) integer(options.maxDepth, 1, 1000, 'maxDepth');
    if ('seed' in options) integer(options.seed, 0, 2 ** 32 - 1, 'seed');
    const sources = nscSourceOverview(design);
    const selected = nscWorkspaceSettings(design).sources;
    if ('rays' in options) {
      integer(options.rays, 1, 1000000, 'rays');
      options.sources = sources.map(source => ({
        object: source.object,
        rays: source.power > 0 && selected[source.object].enabled ? options.rays : 0,
      }));
      delete options.rays;
    } else if (!('sources' in options) && design.nscWorkspace && ['trace', 'inspect'].includes(action)) {
      options.sources = sources.map(source => ({
        object: source.object,
        rays: source.power > 0 && selected[source.object].enabled ? selected[source.object].rays : 0,
      }));
    }
    if ('sources' in options) {
      if (!Array.isArray(options.sources)) fail('INVALID_OPTIONS', 'sources must be an array');
      const seen = new Set();
      for (const source of options.sources) {
        objectOptions(source, 'source selection');
        onlyKeys(source, ['object', 'rays'], 'source selection fields');
        integer(source.object, 1, Number.MAX_SAFE_INTEGER, 'source.object');
        integer(source.rays, 0, 1000000, 'source.rays');
        if (!sources.some(item => item.object === source.object) || seen.has(source.object))
          fail('INVALID_OPTIONS', 'Each sources entry must select a different existing source object');
        seen.add(source.object);
      }
    }
    if ('beam' in options) {
      objectOptions(options.beam, 'beam');
      onlyKeys(options.beam, ['enabled', 'axis', 'samples', 'extraPlanes'], 'beam options');
      if ('enabled' in options.beam && typeof options.beam.enabled !== 'boolean')
        fail('INVALID_OPTIONS', 'beam.enabled must be boolean');
      if ('axis' in options.beam) integer(options.beam.axis, 0, 2, 'beam.axis');
      if ('samples' in options.beam && ![101, 201, 401].includes(options.beam.samples))
        fail('INVALID_OPTIONS', 'beam.samples must be 101, 201 or 401');
      if (
        'extraPlanes' in options.beam &&
        (!Array.isArray(options.beam.extraPlanes) ||
          options.beam.extraPlanes.length !== 3 ||
          options.beam.extraPlanes.some(
            row =>
              !Array.isArray(row) ||
              row.length > 100 ||
              row.some(x => typeof x !== 'number' || !Number.isFinite(x)),
          ))
      )
        fail(
          'INVALID_OPTIONS',
          'beam.extraPlanes must contain three arrays with at most 100 finite positions each',
        );
    }
  } else {
    const allowed =
      action === 'trace'
        ? ['rings', 'field', 'seed']
        : action === 'merit'
          ? ['rings', 'fields', 'pupilSampling', 'arms', 'residuals', 'metric', 'reference']
          : action === 'diffraction'
            ? ['sampling', 'field']
            : action === 'wavefront'
              ? ['fields', 'rings', 'arms']
              : action === 'mtf'
                ? ['fields', 'frequencies', 'numRays']
                : action === 'transmission'
                  ? ['fields', 'rings', 'pupilSampling', 'arms']
                  : action === 'inspect'
                    ? ['sag']
                    : [];
    onlyKeys(options, allowed, `sequential ${action} options`);
    if ('field' in options) integer(options.field, 0, design.fields.length - 1, 'field');
    if ('fields' in options) {
      if (!Array.isArray(options.fields) || !options.fields.length || options.fields.length > 25)
        fail('INVALID_OPTIONS', 'fields must list 1-25 field indices');
      options.fields.forEach(field => integer(field, 0, design.fields.length - 1, 'fields[]'));
      if (new Set(options.fields).size !== options.fields.length)
        fail('INVALID_OPTIONS', 'fields must not repeat an index');
    }
    if ('rings' in options) integer(options.rings, 2, 100, 'rings');
    if ('pupilSampling' in options && !['hexapolar', 'gaussian'].includes(options.pupilSampling))
      fail('INVALID_OPTIONS', 'pupilSampling must be hexapolar or gaussian');
    if ('arms' in options) integer(options.arms, 4, 64, 'arms');
    if ('residuals' in options && typeof options.residuals !== 'boolean')
      fail('INVALID_OPTIONS', 'residuals must be boolean');
    if ('metric' in options && !['rms', 'wavefront'].includes(options.metric))
      fail('INVALID_OPTIONS', 'metric must be rms or wavefront');
    if ('reference' in options && !['centroid', 'chief'].includes(options.reference))
      fail('INVALID_OPTIONS', 'reference must be centroid or chief');
    if (options.metric === 'wavefront' && options.pupilSampling !== 'gaussian')
      fail(
        'INVALID_OPTIONS',
        'The wavefront metric uses Gaussian pupil quadrature: set pupilSampling "gaussian".',
      );
    if ('seed' in options) integer(options.seed, 0, 2 ** 32 - 1, 'seed');
    if ('sag' in options) {
      // 0.17.0: the engine's sag of one surface at local (x, y) points (design units).
      objectOptions(options.sag, 'sag');
      onlyKeys(options.sag, ['surface', 'points'], 'sag options');
      const surface = design.surfaces.find(s => s.id === options.sag.surface);
      if (!surface || surface === design.surfaces[0] || surface.type === 'COORDBRK')
        fail('INVALID_OPTIONS', 'sag.surface must be the id of a physical surface after the object');
      if (
        !Array.isArray(options.sag.points) ||
        !options.sag.points.length ||
        options.sag.points.length > 1000 ||
        options.sag.points.some(
          p =>
            !Array.isArray(p) || p.length !== 2 || p.some(v => typeof v !== 'number' || !Number.isFinite(v)),
        )
      )
        fail('INVALID_OPTIONS', 'sag.points must list 1-1000 [x, y] points in design units');
    }
    if ('sampling' in options && ![32, 64, 128].includes(options.sampling))
      fail('INVALID_OPTIONS', 'sampling must be 32, 64 or 128');
    if (action === 'wavefront' && 'rings' in options && options.rings > 64)
      fail('INVALID_OPTIONS', 'wavefront rings must be 2-64');
    if (action === 'mtf') {
      if (
        !Array.isArray(options.frequencies) ||
        !options.frequencies.length ||
        options.frequencies.length > 100 ||
        options.frequencies.some(f => typeof f !== 'number' || !Number.isFinite(f) || f < 0)
      )
        fail('INVALID_OPTIONS', 'frequencies must list 1-100 nonnegative spatial frequencies in cycles/mm');
      if ('numRays' in options && ![32, 64, 128, 256].includes(options.numRays))
        fail('INVALID_OPTIONS', 'numRays must be 32, 64, 128 or 256');
    }
  }
  return options;
}
