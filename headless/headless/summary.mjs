import {fail} from './errors.mjs';

const clone = value => structuredClone(value);
/** An array or typed array (not a DataView): something with a length that can be iterated. */
const isList = value => Array.isArray(value) || (ArrayBuffer.isView(value) && Number.isInteger(value.length));

function detectorSummary(d) {
  const row = {
    object: d.object,
    name: d.name ?? null,
    hits: d.hits,
    power: d.power,
    rmsRadius: d.rmsRadius ?? null,
    centroid: d.centroid ?? null,
    fiber: d.fiber ?? null,
  };
  // Detector RMS is computed from pixel centres, so it cannot resolve spots
  // much smaller than one pixel. Report the pitch so callers can judge.
  // The compiled tracer reports the pixel counts; the reference tracer reports
  // the pixel centres (x, y) and the irradiance grid only.
  const nx = d.nx ?? (isList(d.x) ? d.x.length : undefined),
    ny = d.ny ?? (isList(d.y) ? d.y.length : undefined);
  if (d.pixels) {
    // Already summarised (for example by the compiled worker).
    row.pixels = d.pixels;
    if (Number.isFinite(d.rmsInPixels)) row.rmsInPixels = d.rmsInPixels;
  } else if ([d.width, d.height, nx, ny].every(Number.isFinite) && nx > 0 && ny > 0) {
    row.pixels = {nx, ny, pitch: [d.width / nx, d.height / ny]};
    if (Number.isFinite(d.rmsRadius)) row.rmsInPixels = d.rmsRadius / Math.max(d.width / nx, d.height / ny);
  }
  if (Number.isFinite(d.peakIrradiance)) row.peakIrradiance = d.peakIrradiance;
  else if (isList(d.grid)) {
    // Highest pixel of the irradiance grid (W/mm²), as the compiled tracer
    // reports it. A grid without rows of numbers (sparse or malformed) gives no peak.
    let peak;
    for (const line of d.grid) {
      if (!isList(line)) continue;
      for (const value of line)
        if (Number.isFinite(value) && (peak === undefined || value > peak)) peak = value;
    }
    if (peak !== undefined) row.peakIrradiance = peak;
  }
  return row;
}

/** Small JSON-friendly report. Full ray paths and detector grids are opt-in. */
export function summarizeResult(result, {detail = 'summary'} = {}) {
  if (!['summary', 'full'].includes(detail)) fail('INVALID_REQUEST', 'detail must be summary or full.');
  if (detail === 'full') return result;
  return {
    engine: result.executionEngine ?? result.engine ?? null,
    metrics: clone(result.metrics ?? {}),
    detectors: (result.detectors ?? []).map(detectorSummary),
    warnings: clone(result.warnings ?? []),
    elapsedMs: result.elapsedMs ?? null,
    lengthUnit: 'mm',
    powerUnit: 'W',
    ...(result.method ? {method: result.method} : {}),
    ...(result.field !== undefined ? {field: result.field} : {}),
    ...(result.sampling ? {sampling: clone(result.sampling)} : {}),
    ...(Array.isArray(result.spots)
      ? {
          spots: result.spots.map(s => ({
            wavelength: s.wavelength,
            weight: s.weight,
            launched: s.launched,
            lost: s.lost,
          })),
        }
      : {}),
    ...(Array.isArray(result.unresolved) && result.unresolved.length
      ? {unresolved: clone(result.unresolved.slice(0, 8))}
      : {}),
    ...(result.preparation ? {preparation: result.preparation} : {}),
    ...(result.timing ? {timing: clone(result.timing)} : {}),
  };
}
