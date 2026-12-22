/** Numerical detector profiles. All calculations use linear data.
 * Detector bins are uniform rectangles; x/y are their actual local-mm centres.
 * Profiles do not infer diffraction, coherence, or intensity outside the grid. */
export type DetectorProfileConfig = {
  mode: 'line' | 'horizontal' | 'vertical';
  line?: {x1: number; y1: number; x2: number; y2: number};
  method: 'rms' | 'd4sigma' | 'fwhm' | 'one-e2';
};
export type DetectorProfileGrid = {
  grid: readonly ArrayLike<number>[];
  x: ArrayLike<number>;
  y: ArrayLike<number>;
  width: number;
  height: number;
};
export type DetectorProfileSample = {distance: number; irradiance: number};
export type DetectorProfileResult = {
  samples: DetectorProfileSample[];
  sigma: number | null;
  width: number | null;
  centroid: number | null;
  threshold?: number;
  crossings?: [number, number];
  message: string;
  status: 'ready' | 'empty' | 'clipped' | 'invalid';
  multipleLobes?: boolean;
  unit: 'W/mm²' | 'W/mm';
  /** Actual clipped endpoints in detector-local mm, for overlay rendering. */
  line?: NonNullable<DetectorProfileConfig['line']>;
};

const MAX_SAMPLES = 2049;
const MAX_LINE_SAMPLES = 65537;
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const format = (v: number) => Number(v.toPrecision(7)).toString();

/** A horizontal cut across the sampled support at local y=0. */
export function defaultDetectorLine(d: DetectorProfileGrid): NonNullable<DetectorProfileConfig['line']> {
  return {x1: d.x?.[0] ?? 0, y1: 0, x2: d.x?.[d.x.length - 1] ?? 0, y2: 0};
}

function invalid(message: string, unit: DetectorProfileResult['unit']): DetectorProfileResult {
  return {samples: [], sigma: null, width: null, centroid: null, status: 'invalid', message, unit};
}

function axisError(axis: ArrayLike<number>, cells: number, size: number): boolean {
  if (!axis || axis.length !== cells) return true;
  const step = size / cells;
  for (let i = 0; i < cells; i++) {
    if (!finite(axis[i])) return true;
    if (
      i &&
      (!(axis[i] > axis[i - 1]) ||
        Math.abs(axis[i] - axis[i - 1] - step) >
          1e-7 * step + 16 * Number.EPSILON * Math.max(1, Math.abs(axis[i])))
    )
      return true;
  }
  return false;
}

/** Clip the segment rather than independently clamping its endpoints, which
 * would change a diagonal line's direction. The original direction is retained. */
function clipLine(
  line: NonNullable<DetectorProfileConfig['line']>,
  xmin: number,
  xmax: number,
  ymin: number,
  ymax: number,
) {
  const dx = line.x2 - line.x1,
    dy = line.y2 - line.y1;
  let begin = 0,
    end = 1;
  for (const [origin, delta, low, high] of [
    [line.x1, dx, xmin, xmax],
    [line.y1, dy, ymin, ymax],
  ]) {
    if (delta === 0) {
      if (origin < low || origin > high) return null;
      continue;
    }
    const a = (low - origin) / delta,
      b = (high - origin) / delta;
    begin = Math.max(begin, Math.min(a, b));
    end = Math.min(end, Math.max(a, b));
    if (begin > end) return null;
  }
  return {
    line: {
      x1: clamp(line.x1 + begin * dx, xmin, xmax),
      y1: clamp(line.y1 + begin * dy, ymin, ymax),
      x2: clamp(line.x1 + end * dx, xmin, xmax),
      y2: clamp(line.y1 + end * dy, ymin, ymax),
    },
    changed: begin > 0 || end < 1,
  };
}

function bilinear(d: DetectorProfileGrid, x: number, y: number, nx: number, ny: number): number {
  const px = nx === 1 ? 0 : clamp((x - d.x[0]) / (d.width / nx), 0, nx - 1);
  const py = ny === 1 ? 0 : clamp((y - d.y[0]) / (d.height / ny), 0, ny - 1);
  const x0 = Math.floor(px),
    y0 = Math.floor(py),
    x1 = Math.min(x0 + 1, nx - 1),
    y1 = Math.min(y0 + 1, ny - 1);
  const tx = px - x0,
    ty = py - y0;
  if ([d.grid[y0][x0], d.grid[y0][x1], d.grid[y1][x0], d.grid[y1][x1]].some(v => !finite(v) || v < 0))
    return NaN;
  const a = d.grid[y0][x0] * (1 - tx) + d.grid[y0][x1] * tx;
  const b = d.grid[y1][x0] * (1 - tx) + d.grid[y1][x1] * tx;
  return a * (1 - ty) + b * ty;
}

/** Preview reduction does not change statistics or threshold crossings. Keep
 * endpoints and the true maximum even when the detector has many pixels. */
function boundedPreview(samples: DetectorProfileSample[]): DetectorProfileSample[] {
  if (samples.length <= MAX_SAMPLES) return samples;
  let peak = 0;
  for (let i = 1; i < samples.length; i++) if (samples[i].irradiance > samples[peak].irradiance) peak = i;
  const indices = new Set<number>([peak]);
  for (let i = 0; i < MAX_SAMPLES - 1; i++)
    indices.add(Math.round((i * (samples.length - 1)) / (MAX_SAMPLES - 2)));
  return [...indices].sort((a, b) => a - b).map(i => samples[i]);
}

/** RMS returns sigma, not a diameter. D4sigma returns 4*sigma.
 * Projection moments use complete bins (matching native detector statistics).
 * Line moments use trapezoidal quadrature of the bilinearly sampled intensity.
 * Line mode validates only the pixels sampled by the cut, keeping dragging
 * independent of total detector pixel count; projections read every bin.
 * Threshold widths span the outermost crossings and need both crossings. */
export function detectorProfile(
  d: DetectorProfileGrid,
  config: DetectorProfileConfig,
  options: {fullSamples?: boolean} = {},
): DetectorProfileResult {
  const unit = config?.mode === 'line' ? 'W/mm²' : 'W/mm';
  if (
    !config ||
    !['line', 'horizontal', 'vertical'].includes(config.mode) ||
    !['rms', 'd4sigma', 'fwhm', 'one-e2'].includes(config.method)
  )
    return invalid('Choose a valid profile and width method.', unit);
  const ny = d?.grid?.length ?? 0,
    nx = ny ? (d.grid[0]?.length ?? 0) : 0;
  if (
    !nx ||
    !ny ||
    !finite(d.width) ||
    !finite(d.height) ||
    d.width <= 0 ||
    d.height <= 0 ||
    d.grid.some(row => !row || row.length !== nx)
  )
    return invalid('Detector grid and positive physical dimensions are required.', unit);
  if (axisError(d.x, nx, d.width) || axisError(d.y, ny, d.height))
    return invalid('Detector centres must be finite, increasing, and match uniform pixel dimensions.', unit);
  let samples: DetectorProfileSample[], actualLine: DetectorProfileResult['line'];
  let domain: string;
  const dx = d.width / nx,
    dy = d.height / ny;
  if (config.mode === 'line') {
    const requested = config.line ?? defaultDetectorLine(d);
    if (![requested.x1, requested.y1, requested.x2, requested.y2].every(finite))
      return invalid('Line endpoints must be finite detector-local coordinates.', unit);
    const clipped = clipLine(requested, d.x[0], d.x[nx - 1], d.y[0], d.y[ny - 1]);
    if (!clipped) return invalid('The line does not intersect the sampled detector support.', unit);
    actualLine = clipped.line;
    const length = Math.hypot(actualLine.x2 - actualLine.x1, actualLine.y2 - actualLine.y1);
    if (!(length > 0) || !finite(length))
      return invalid('The line needs two distinct points within the sampled detector support.', unit);
    // Compute at least two samples per crossed pixel; only the returned drawing
    // is decimated. Capping numerical samples at preview size can miss peaks.
    const pixels = Math.max(
      Math.abs(actualLine.x2 - actualLine.x1) / dx,
      Math.abs(actualLine.y2 - actualLine.y1) / dy,
    );
    const count = Math.max(2, Math.ceil(pixels * 2) + 1);
    if (count > MAX_LINE_SAMPLES)
      return invalid(
        `This cut requires more than ${MAX_LINE_SAMPLES} numerical samples. Use a projection or a shorter line.`,
        unit,
      );
    samples = Array.from({length: count}, (_, i) => {
      const t = i / (count - 1);
      return {
        distance: t * length,
        irradiance: bilinear(
          d,
          actualLine!.x1 + t * (actualLine!.x2 - actualLine!.x1),
          actualLine!.y1 + t * (actualLine!.y2 - actualLine!.y1),
          nx,
          ny,
        ),
      };
    });
    domain = `${clipped.changed ? 'Line clipped to sampled support: ' : 'Line: '}(${format(actualLine.x1)}, ${format(actualLine.y1)}) → (${format(actualLine.x2)}, ${format(actualLine.y2)}) mm. Distance is from the first endpoint. Bilinear interpolation and trapezoidal moments; resolution remains limited by detector pixels.`;
  } else {
    const horizontal = config.mode === 'horizontal';
    samples = Array.from({length: horizontal ? nx : ny}, (_, i) => {
      let total = 0;
      for (let j = 0; j < (horizontal ? ny : nx); j++) {
        const value = horizontal ? d.grid[j][i] : d.grid[i][j];
        if (!finite(value) || value < 0) return {distance: horizontal ? d.x[i] : d.y[i], irradiance: NaN};
        total += value;
      }
      return {distance: horizontal ? d.x[i] : d.y[i], irradiance: total * (horizontal ? dy : dx)};
    });
    domain = `${horizontal ? 'Horizontal X' : 'Vertical Y'} projection in detector-local mm; integrated across the full ${horizontal ? 'Y' : 'X'} dimension. Moments use complete pixel bins at their centres.`;
  }
  if (samples.some(s => !finite(s.distance) || !finite(s.irradiance)))
    return invalid(
      'Profile samples must be finite and nonnegative; integrated values must remain within the supported numeric range.',
      unit,
    );
  let weight = 0,
    mean = 0,
    varianceSum = 0,
    peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    peak = Math.max(peak, s.irradiance);
    const span =
      config.mode === 'line'
        ? ((i ? s.distance - samples[i - 1].distance : 0) +
            (i + 1 < samples.length ? samples[i + 1].distance - s.distance : 0)) /
          2
        : config.mode === 'horizontal'
          ? dx
          : dy;
    const w = s.irradiance * span;
    if (!w) continue;
    const next = weight + w,
      delta = s.distance - mean;
    mean += (delta * w) / next;
    varianceSum += w * delta * (s.distance - mean);
    weight = next;
  }
  const preview = options.fullSamples ? samples : boundedPreview(samples);
  if (preview.length < samples.length)
    domain += ` Preview reduced to ${preview.length} points; calculations use all ${samples.length} ${config.mode === 'line' ? 'line samples' : 'bins'}.`;
  if (!(weight > 0))
    return {
      samples: preview,
      sigma: null,
      width: null,
      centroid: null,
      status: 'empty',
      message: `No recorded power on this profile. ${domain}`,
      unit,
      line: actualLine,
    };
  const sigma = Math.sqrt(Math.max(0, varianceSum / weight));
  if (![weight, mean, sigma].every(finite))
    return invalid('Profile moments exceeded the supported numeric range.', unit);
  const result: DetectorProfileResult = {
    samples: preview,
    sigma,
    width: config.method === 'rms' ? sigma : sigma * 4,
    centroid: mean,
    status: 'ready',
    message: `${config.method === 'rms' ? 'RMS σ is a standard deviation, not a diameter.' : 'D4σ is four times the standard deviation.'} ${domain}`,
    unit,
    line: actualLine,
  };
  if (config.method === 'rms' || config.method === 'd4sigma') return result;
  const threshold = peak * (config.method === 'fwhm' ? 0.5 : Math.exp(-2));
  let first = -1,
    last = -1,
    lobes = 0,
    above = false;
  for (let i = 0; i < samples.length; i++) {
    const current = samples[i].irradiance >= threshold;
    if (current) {
      if (first === -1) first = i;
      last = i;
      if (!above) lobes++;
    }
    above = current;
  }
  result.threshold = threshold;
  result.multipleLobes = lobes > 1;
  const method = config.method === 'fwhm' ? 'FWHM (50% of peak)' : '1/e² width (13.5335% of peak)';
  if (samples[0].irradiance > threshold || samples.at(-1)!.irradiance > threshold) {
    return {
      ...result,
      width: null,
      status: 'clipped',
      message: `${method}: a threshold crossing is outside this profile. Widen the detector or extend the selected line. ${lobes > 1 ? 'Multiple lobes cross the threshold. ' : ''}${domain}`,
    };
  }
  const crossing = (a: DetectorProfileSample, b: DetectorProfileSample) =>
    a.distance + ((threshold - a.irradiance) / (b.irradiance - a.irradiance)) * (b.distance - a.distance);
  const left = first === 0 ? samples[0].distance : crossing(samples[first - 1], samples[first]);
  const right =
    last === samples.length - 1 ? samples[last].distance : crossing(samples[last], samples[last + 1]);
  return {
    ...result,
    width: right - left,
    crossings: [left, right],
    message: `${method}, outermost crossings with linear interpolation. ${lobes > 1 ? 'Multiple lobes cross the threshold; width includes the intervening gaps. ' : ''}${domain}`,
  };
}
