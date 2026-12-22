import {detectorProfile, type DetectorProfileConfig, type DetectorProfileResult} from './detector-profile.ts';
/** Read-only analysis of the accepted shared trace. No retracing or optical-route inference. Detector profiles use measured
 * linear pixel data with explicit interpolation and threshold conventions. */
export type Axis = 0 | 1 | 2;
export type AnalysisSelection = {source?: number | null; axis?: Axis; direction?: -1 | 1; leg?: number};
export type DetectorRoi = {xMin: number; xMax: number; yMin: number; yMax: number};
export type AnalysisCardBase = {id: string; title?: string; x: number; y: number; collapsed?: boolean};
export type DetectorRoiCard = AnalysisCardBase & {
  kind: 'detector-roi';
  detectorObject: number | null;
  roi?: DetectorRoi;
};
/** Detector-context actions always bind to that detector, never a beam source. */
export function detectorAnalysisCard(
  kind: 'detector-roi' | 'beam-section' | 'beam-profile' | 'detector-profile',
  base: AnalysisCardBase,
  detectorObject: number | null,
): DetectorRoiCard | DetectorProfileCard {
  return kind === 'beam-profile' || kind === 'detector-profile'
    ? {...base, kind: 'detector-profile', detectorObject, profile: {mode: 'line', method: 'rms'}}
    : {
        ...base,
        kind: 'detector-roi',
        ...(kind === 'beam-section' ? {title: 'Detector section'} : {}),
        detectorObject,
      };
}
export type BeamSectionCard = AnalysisCardBase & {
  kind: 'beam-section';
  selection: AnalysisSelection;
  position: number;
};
export type BeamProfileCard = AnalysisCardBase & {kind: 'beam-profile'; selection: AnalysisSelection};
export type DetectorProfileCard = AnalysisCardBase & {
  kind: 'detector-profile';
  detectorObject: number | null;
  profile: DetectorProfileConfig;
};
export type ComputableAnalysisCard =
  DetectorRoiCard | DetectorProfileCard | BeamSectionCard | BeamProfileCard;
export type AnalysisMetrics = Record<string, number | null>;
export type AnalysisSnapshot = {
  version: 1;
  targetCardId: string;
  kind: ComputableAnalysisCard['kind'];
  configSignature: string;
  capturedAt: string;
  label?: string;
  metrics: AnalysisMetrics;
  populationSignature?: string;
};
export type ComparisonCard = AnalysisCardBase & {
  kind: 'comparison';
  targetCardId: string;
  baseline?: AnalysisSnapshot;
};
export type AnalysisCard = ComputableAnalysisCard | ComparisonCard;
export type OpticalAnalysis = {version: 1; cards: AnalysisCard[]};
export type AnalysisDetector = {
  object: number;
  grid: readonly ArrayLike<number>[];
  x: ArrayLike<number>;
  y: ArrayLike<number>;
  width: number;
  height: number;
  power?: number;
  hits?: number;
};
export type AnalysisBeamRow = {
  source: number;
  leg: number;
  axis: number;
  transverseAxes: number[];
  direction: number;
  position: number;
  crossings: number;
  power: number;
  centroid: number[];
  sigma: number[];
  covariance: number[][];
  diameter4Sigma: number[];
  rmsRadius: number;
};
export type AnalysisBeamFace = {
  source: number;
  parent: number;
  leg: number;
  side: 'start' | 'end';
  axis: number;
  direction: number;
  low: number[];
  high: number[];
};
export type AnalysisTrace = {
  detectors?: readonly AnalysisDetector[];
  beam?: {
    legs?: {
      rows: readonly AnalysisBeamRow[];
      faces?: readonly AnalysisBeamFace[];
      histories?: readonly (readonly string[])[];
    };
  } | null;
};
export type AnalysisRowPreview = AnalysisBeamRow & {partialFootprint: boolean};
export type AnalysisEvaluation = {
  cardId: string;
  kind: AnalysisCard['kind'];
  status: 'ready' | 'empty' | 'unavailable' | 'invalid';
  message: string;
  metrics: AnalysisMetrics;
  metricUnits: Record<string, string>;
  rows?: AnalysisRowPreview[];
  totalRows?: number;
  populationCount?: number;
  sampled?: boolean;
  profile?: DetectorProfileResult;
  roi?: DetectorRoi;
  detectorObject?: number;
  selectedPixels?: number;
  totalPixels?: number;
  deltas?: Record<
    string,
    {baseline: number | null; current: number | null; absolute: number | null; percent: number | null}
  >;
  baselineLabel?: string;
  populationSignature?: string;
};
export const MAX_ANALYSIS_CARDS = 64;
export const MAX_ANALYSIS_PREVIEW_ROWS = 512;
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const positiveId = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;
const own = (v: object, key: string) => Object.prototype.hasOwnProperty.call(v, key);
const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const populationKey = (r: AnalysisBeamRow) => `${r.source}:${r.leg}:${r.axis}:${r.direction}`;
const config = (card: ComputableAnalysisCard) =>
  card.kind === 'detector-roi'
    ? {
        kind: card.kind,
        detectorObject: card.detectorObject,
        roi: card.roi ? [card.roi.xMin, card.roi.xMax, card.roi.yMin, card.roi.yMax] : null,
      }
    : card.kind === 'detector-profile'
      ? {kind: card.kind, detectorObject: card.detectorObject, profile: card.profile}
      : {
          kind: card.kind,
          source: card.selection.source ?? (card.selection.source === null ? null : 'all'),
          axis: card.selection.axis ?? 'all',
          direction: card.selection.direction ?? 'all',
          leg: card.selection.leg ?? 'all',
          position: card.kind === 'beam-section' ? card.position : null,
        };
export const analysisConfigSignature = (card: ComputableAnalysisCard) => JSON.stringify(config(card));

/** Intended for imported JSON before it is trusted as OpticalAnalysis. */
export function validateAnalysisWorkspace(value: unknown): string[] {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.cards))
    return ['Expected analysis version 1 and a cards array.'];
  if (value.cards.length > MAX_ANALYSIS_CARDS)
    return [`At most ${MAX_ANALYSIS_CARDS} analysis cards are supported.`];
  const errors: string[] = [],
    ids = new Set<string>();
  for (const raw of value.cards) {
    if (!isRecord(raw)) {
      errors.push('An analysis card is not an object.');
      continue;
    }
    const prefix = typeof raw.id === 'string' ? raw.id : 'Card';
    if (typeof raw.id !== 'string' || !raw.id.length || raw.id.length > 120 || ids.has(raw.id))
      errors.push(`${prefix}: ID must be a unique nonempty string of at most 120 characters.`);
    if (typeof raw.id === 'string') ids.add(raw.id);
    if (!finite(raw.x) || !finite(raw.y)) errors.push(`${prefix}: position must be finite.`);
    if (raw.title !== undefined && (typeof raw.title !== 'string' || raw.title.length > 200))
      errors.push(`${prefix}: title must be at most 200 characters.`);
    if (raw.collapsed !== undefined && typeof raw.collapsed !== 'boolean')
      errors.push(`${prefix}: collapsed must be boolean.`);
    if (raw.kind === 'detector-roi') {
      if (raw.detectorObject !== null && !positiveId(raw.detectorObject))
        errors.push(`${prefix}: select a detector object.`);
      if (
        raw.roi !== undefined &&
        (!isRecord(raw.roi) ||
          !['xMin', 'xMax', 'yMin', 'yMax'].every(k => finite((raw.roi as Record<string, unknown>)[k])) ||
          (raw.roi.xMin as number) > (raw.roi.xMax as number) ||
          (raw.roi.yMin as number) > (raw.roi.yMax as number))
      )
        errors.push(`${prefix}: ROI bounds must be finite and ordered.`);
    } else if (raw.kind === 'detector-profile') {
      if (raw.detectorObject !== null && !positiveId(raw.detectorObject))
        errors.push(`${prefix}: select a detector object.`);
      const p = raw.profile;
      if (
        !isRecord(p) ||
        !['line', 'horizontal', 'vertical'].includes(p.mode as string) ||
        !['rms', 'd4sigma', 'fwhm', 'one-e2'].includes(p.method as string) ||
        (p.line !== undefined &&
          (!isRecord(p.line) ||
            !['x1', 'y1', 'x2', 'y2'].every(k => finite((p.line as Record<string, unknown>)[k]))))
      )
        errors.push(`${prefix}: detector profile settings are invalid.`);
    } else if (raw.kind === 'beam-section' || raw.kind === 'beam-profile') {
      if (!isRecord(raw.selection)) errors.push(`${prefix}: beam selection is missing.`);
      else {
        const s = raw.selection;
        if (s.source !== undefined && s.source !== null && !positiveId(s.source))
          errors.push(`${prefix}: source must be an object number.`);
        if (s.axis !== undefined && ![0, 1, 2].includes(s.axis as number))
          errors.push(`${prefix}: axis must be 0, 1, or 2.`);
        if (s.direction !== undefined && s.direction !== -1 && s.direction !== 1)
          errors.push(`${prefix}: direction must be -1 or 1.`);
        if (s.leg !== undefined && (!Number.isInteger(s.leg) || (s.leg as number) < 0))
          errors.push(`${prefix}: leg must be a nonnegative integer.`);
      }
      if (raw.kind === 'beam-section' && !finite(raw.position))
        errors.push(`${prefix}: recorded plane position must be finite.`);
    } else if (raw.kind === 'comparison') {
      if (typeof raw.targetCardId !== 'string' || !raw.targetCardId.length || raw.targetCardId === raw.id)
        errors.push(`${prefix}: select another analysis card.`);
      if (raw.baseline !== undefined) {
        const b = raw.baseline;
        if (
          !isRecord(b) ||
          b.version !== 1 ||
          typeof b.configSignature !== 'string' ||
          b.configSignature.length > 4000 ||
          typeof b.capturedAt !== 'string' ||
          b.capturedAt.length > 100 ||
          (b.label !== undefined && (typeof b.label !== 'string' || b.label.length > 200)) ||
          (b.populationSignature !== undefined &&
            (typeof b.populationSignature !== 'string' || b.populationSignature.length > 8000)) ||
          !['detector-roi', 'detector-profile', 'beam-section', 'beam-profile'].includes(b.kind as string) ||
          typeof b.targetCardId !== 'string' ||
          !isRecord(b.metrics) ||
          Object.keys(b.metrics).length > 32 ||
          Object.values(b.metrics).some(v => v !== null && !finite(v))
        )
          errors.push(`${prefix}: baseline snapshot is invalid.`);
      }
    } else errors.push(`${prefix}: analysis kind is unsupported.`);
  }
  for (const raw of value.cards)
    if (isRecord(raw) && raw.kind === 'comparison') {
      const target = value.cards.find(c => isRecord(c) && c.id === raw.targetCardId);
      if (target && target.kind === 'comparison')
        errors.push(`${raw.id}: comparison cards cannot target comparisons.`);
    }
  return errors;
}

function empty(
  card: AnalysisCard,
  status: AnalysisEvaluation['status'],
  message: string,
): AnalysisEvaluation {
  return {cardId: card.id, kind: card.kind, status, message, metrics: {}, metricUnits: {}};
}

/** All pixels are read; positivePixels and display colors are deliberately unused.
 * ROI selects complete bins whose local-mm centers lie inside inclusive bounds.
 * Dimensions, centers, and irradiance match native bridge.cpp and nsc-bridge.py. */
export function evaluateDetectorRoi(card: DetectorRoiCard, trace: AnalysisTrace): AnalysisEvaluation {
  const detector = trace.detectors?.find(d => d.object === card.detectorObject);
  if (!detector) return empty(card, 'unavailable', 'Selected detector is not present in the current trace.');
  const {grid, x, y, width, height} = detector;
  const ny = grid.length,
    nx = ny ? grid[0].length : 0;
  if (
    !nx ||
    !ny ||
    !finite(width) ||
    !finite(height) ||
    width <= 0 ||
    height <= 0 ||
    x?.length !== nx ||
    y?.length !== ny ||
    grid.some(row => row.length !== nx)
  )
    return empty(card, 'invalid', 'Detector grid, dimensions, or pixel centers are invalid.');
  if (Array.from(x).some(v => !finite(v)) || Array.from(y).some(v => !finite(v)))
    return empty(card, 'invalid', 'Detector pixel centers must be finite.');
  const roi = card.roi ?? {xMin: -width / 2, xMax: width / 2, yMin: -height / 2, yMax: height / 2};
  if (![roi.xMin, roi.xMax, roi.yMin, roi.yMax].every(finite) || roi.xMin > roi.xMax || roi.yMin > roi.yMax)
    return empty(card, 'invalid', 'ROI bounds must be finite and ordered.');
  const area = (width / nx) * (height / ny);
  let weight = 0,
    meanX = 0,
    meanY = 0,
    mxx = 0,
    myy = 0,
    mxy = 0,
    peak = 0,
    selectedPixels = 0,
    detectorPower = 0;
  // Weighted online covariance avoids catastrophic cancellation at large offsets.
  for (let iy = 0; iy < ny; iy++)
    for (let ix = 0; ix < nx; ix++) {
      const value = grid[iy][ix];
      if (!finite(value) || value < 0)
        return empty(card, 'invalid', 'Detector irradiance must be finite and nonnegative.');
      detectorPower += value * area;
      if (x[ix] < roi.xMin || x[ix] > roi.xMax || y[iy] < roi.yMin || y[iy] > roi.yMax) continue;
      selectedPixels++;
      peak = Math.max(peak, value);
      if (!value) continue;
      const next = weight + value,
        dx = x[ix] - meanX,
        dy = y[iy] - meanY,
        ratio = value / next;
      meanX += ratio * dx;
      meanY += ratio * dy;
      mxx += value * dx * (x[ix] - meanX);
      myy += value * dy * (y[iy] - meanY);
      mxy += value * dx * (y[iy] - meanY);
      weight = next;
    }
  const power = weight * area,
    vx = weight ? Math.max(0, mxx / weight) : null,
    vy = weight ? Math.max(0, myy / weight) : null;
  return {
    cardId: card.id,
    kind: card.kind,
    status: weight ? 'ready' : 'empty',
    message:
      'Pixel-bin statistics in detector-local mm; ROI includes whole pixels by center. Recorded detector power can count repeat visits.',
    metrics: {
      powerW: power,
      detectorGridPowerW: detectorPower,
      fractionOfDetectorPower: detectorPower > 0 ? power / detectorPower : null,
      centroidXmm: weight ? meanX : null,
      centroidYmm: weight ? meanY : null,
      rmsRadiusMm: vx !== null && vy !== null ? Math.sqrt(vx + vy) : null,
      sigmaXmm: vx !== null ? Math.sqrt(vx) : null,
      sigmaYmm: vy !== null ? Math.sqrt(vy) : null,
      covarianceXYmm2: weight ? mxy / weight : null,
      peakIrradianceWmm2: peak,
    },
    metricUnits: {
      powerW: 'W',
      detectorGridPowerW: 'W',
      fractionOfDetectorPower: 'fraction',
      centroidXmm: 'mm',
      centroidYmm: 'mm',
      rmsRadiusMm: 'mm',
      sigmaXmm: 'mm',
      sigmaYmm: 'mm',
      covarianceXYmm2: 'mm²',
      peakIrradianceWmm2: 'W/mm²',
    },
    roi: {...roi},
    detectorObject: detector.object,
    selectedPixels,
    totalPixels: nx * ny,
  };
}

export function matchesAnalysisSelection(row: AnalysisBeamRow, selection: AnalysisSelection): boolean {
  return (
    selection.source !== null &&
    (selection.source === undefined || row.source === selection.source) &&
    (selection.axis === undefined || row.axis === selection.axis) &&
    (selection.direction === undefined || row.direction === selection.direction) &&
    (selection.leg === undefined || row.leg === selection.leg)
  );
}
function cloneRow(row: AnalysisBeamRow, faces: readonly AnalysisBeamFace[]): AnalysisRowPreview {
  return {
    ...row,
    transverseAxes: [...row.transverseAxes],
    centroid: [...row.centroid],
    sigma: [...row.sigma],
    covariance: row.covariance.map(v => [...v]),
    diameter4Sigma: [...row.diameter4Sigma],
    partialFootprint: faces.some(
      f =>
        f.source === row.source &&
        f.axis === row.axis &&
        f.direction === row.direction &&
        (f.side === 'start' ? f.leg : f.parent) === row.leg &&
        row.position >= f.low[row.axis] - 1e-9 &&
        row.position <= f.high[row.axis] + 1e-9,
    ),
  };
}
function evaluateBeam(
  card: BeamSectionCard | BeamProfileCard,
  trace: AnalysisTrace,
  maxRows: number,
): AnalysisEvaluation {
  if (card.selection.source === null)
    return empty(card, 'unavailable', 'The selected source was removed. Select a source again.');
  const legs = trace.beam?.legs;
  if (!legs) return empty(card, 'unavailable', 'The current trace has no recorded beam-leg sections.');
  // Equality is deliberate: typing an unrecorded plane never manufactures data.
  const rows = legs.rows.filter(
    row =>
      matchesAnalysisSelection(row, card.selection) &&
      (card.kind !== 'beam-section' || row.position === card.position),
  );
  if (!rows.length)
    return empty(
      card,
      'empty',
      card.kind === 'beam-section'
        ? 'No matching recorded section exists at this exact global plane.'
        : 'No recorded beam sections match this selection.',
    );
  const populations = new Set<string>();
  let minRms = Infinity,
    maxRms = -Infinity,
    minPower = Infinity,
    maxPower = -Infinity;
  for (const row of rows) {
    if (
      ![
        row.position,
        row.crossings,
        row.power,
        row.rmsRadius,
        ...row.centroid,
        ...row.sigma,
        ...row.covariance.flat(),
        ...row.diameter4Sigma,
      ].every(finite) ||
      row.power < 0 ||
      row.rmsRadius < 0
    )
      return empty(card, 'invalid', 'Recorded beam section contains invalid measurements.');
    populations.add(populationKey(row));
    minRms = Math.min(minRms, row.rmsRadius);
    maxRms = Math.max(maxRms, row.rmsRadius);
    minPower = Math.min(minPower, row.power);
    maxPower = Math.max(maxPower, row.power);
  }
  const sorted = [...rows].sort(
    (a, b) =>
      a.source - b.source ||
      a.leg - b.leg ||
      a.axis - b.axis ||
      a.direction - b.direction ||
      a.position - b.position,
  );
  const limit = Math.max(
    2,
    Math.min(MAX_ANALYSIS_PREVIEW_ROWS, Math.floor(maxRows) || MAX_ANALYSIS_PREVIEW_ROWS),
  );
  const selected =
    sorted.length <= limit
      ? sorted
      : Array.from({length: limit}, (_, i) => sorted[Math.round((i * (sorted.length - 1)) / (limit - 1))]);
  const metrics: AnalysisMetrics = {
    recordedSections: rows.length,
    populations: populations.size,
    minimumRmsRadiusMm: minRms,
    maximumRmsRadiusMm: maxRms,
    minimumRecordedPowerW: minPower,
    maximumRecordedPowerW: maxPower,
  };
  const metricUnits: Record<string, string> = {
    recordedSections: 'count',
    populations: 'count',
    minimumRmsRadiusMm: 'mm',
    maximumRmsRadiusMm: 'mm',
    minimumRecordedPowerW: 'W',
    maximumRecordedPowerW: 'W',
  };
  if (card.kind === 'beam-section' && rows.length === 1) {
    const r = rows[0];
    Object.assign(metrics, {
      powerW: r.power,
      crossings: r.crossings,
      centroidUmm: r.centroid[0],
      centroidVmm: r.centroid[1],
      sigmaUmm: r.sigma[0],
      sigmaVmm: r.sigma[1],
      rmsRadiusMm: r.rmsRadius,
    });
    Object.assign(metricUnits, {
      powerW: 'W',
      crossings: 'count',
      centroidUmm: 'mm',
      centroidVmm: 'mm',
      sigmaUmm: 'mm',
      sigmaVmm: 'mm',
      rmsRadiusMm: 'mm',
    });
  }
  const populationSignature =
    card.selection.leg !== undefined
      ? JSON.stringify(legs.histories?.[card.selection.leg] ?? null)
      : undefined;
  return {
    cardId: card.id,
    kind: card.kind,
    status: 'ready',
    metrics,
    metricUnits,
    rows: selected.map(r => cloneRow(r, legs.faces ?? [])),
    totalRows: rows.length,
    populationCount: populations.size,
    sampled: selected.length !== rows.length,
    populationSignature,
    message: `All ${rows.length} matching recorded sections contribute to extrema. ${selected.length < rows.length ? `Preview evenly samples ${selected.length} stored rows. ` : ''}Sources, legs, axes, and signs remain separate. Widths are geometric RMS on fixed global planes; partial or oblique footprints are not transverse beam widths. Power is a recorded crossing value, not a branch-efficiency estimate.`,
  };
}

/** Baselines store bounded scalar statistics, never full grids or ray data. */
export function createAnalysisSnapshot(
  card: ComputableAnalysisCard,
  evaluation: AnalysisEvaluation,
  options: {capturedAt: string; label?: string},
): AnalysisSnapshot {
  if (
    card.id !== evaluation.cardId ||
    card.kind !== evaluation.kind ||
    (evaluation.status !== 'ready' && evaluation.status !== 'empty') ||
    !Object.keys(evaluation.metrics).length
  )
    throw new Error('Only a valid current analysis with measured metrics can become a baseline.');
  if (
    options.capturedAt.length > 100 ||
    (options.label?.length ?? 0) > 200 ||
    (evaluation.populationSignature?.length ?? 0) > 8000
  )
    throw new Error('Baseline metadata exceeds the bounded snapshot size.');
  return {
    version: 1,
    targetCardId: card.id,
    kind: card.kind,
    configSignature: analysisConfigSignature(card),
    capturedAt: options.capturedAt,
    label: options.label,
    metrics: {...evaluation.metrics},
    populationSignature: evaluation.populationSignature,
  };
}

export function evaluateAnalysisCard(
  card: AnalysisCard,
  trace: AnalysisTrace | null | undefined,
  cards: readonly AnalysisCard[] = [],
  options: {maxRows?: number} = {},
): AnalysisEvaluation {
  const validation = validateAnalysisWorkspace({version: 1, cards: [card]});
  if (validation.length) return empty(card, 'invalid', validation[0]);
  if (!trace) return empty(card, 'unavailable', 'Run the shared trace to populate this analysis.');
  if (card.kind === 'detector-roi') return evaluateDetectorRoi(card, trace);
  if (card.kind === 'detector-profile') {
    const d = trace.detectors?.find(d => d.object === card.detectorObject);
    if (!d) return empty(card, 'unavailable', 'Selected detector is not present in the current trace.');
    const profile = detectorProfile(d, card.profile);
    return {
      cardId: card.id,
      kind: card.kind,
      status: profile.status === 'invalid' ? 'invalid' : profile.status === 'empty' ? 'empty' : 'ready',
      message: profile.message,
      profile,
      detectorObject: d.object,
      metrics: {profileWidthMm: profile.width, profileSigmaMm: profile.sigma},
      metricUnits: {profileWidthMm: 'mm', profileSigmaMm: 'mm'},
    };
  }
  if (card.kind === 'beam-section' || card.kind === 'beam-profile')
    return evaluateBeam(card, trace, options.maxRows ?? MAX_ANALYSIS_PREVIEW_ROWS);
  const target = cards.find(c => c.id === card.targetCardId);
  if (!target || target.kind === 'comparison')
    return empty(card, 'unavailable', 'Select an existing detector ROI, beam section, or beam profile card.');
  if (!card.baseline)
    return empty(card, 'unavailable', 'Capture a baseline from the selected analysis card.');
  const b = card.baseline;
  if (
    b.targetCardId !== target.id ||
    b.kind !== target.kind ||
    b.configSignature !== analysisConfigSignature(target)
  )
    return empty(
      card,
      'unavailable',
      'Analysis settings changed after this baseline. Capture a baseline for the current settings.',
    );
  const current = evaluateAnalysisCard(target, trace, [], options);
  if ((current.status !== 'ready' && current.status !== 'empty') || !Object.keys(current.metrics).length)
    return empty(card, current.status, current.message);
  if (b.populationSignature !== current.populationSignature)
    return empty(
      card,
      'unavailable',
      'The selected leg has a different recorded optical history. Capture a new baseline.',
    );
  const deltas: NonNullable<AnalysisEvaluation['deltas']> = {};
  for (const key of Object.keys(current.metrics)) {
    const baseline = own(b.metrics, key) ? b.metrics[key] : null,
      value = current.metrics[key];
    const absolute = baseline !== null && value !== null ? value - baseline : null;
    deltas[key] = {
      baseline,
      current: value,
      absolute,
      percent:
        absolute !== null && baseline !== null && baseline !== 0
          ? (absolute / Math.abs(baseline)) * 100
          : null,
    };
  }
  return {
    cardId: card.id,
    kind: card.kind,
    status: current.status,
    message: 'Current shared trace compared with the saved scalar baseline using the same analysis settings.',
    metrics: {...current.metrics},
    metricUnits: {...current.metricUnits},
    deltas,
    baselineLabel: b.label ?? b.capturedAt,
  };
}

/** Pass the complete old-to-new map. Deleted references become null, never 'all'.
 * Comparison baselines are cleared when their target object reference changes. */
export function remapAnalysisObjects(
  workspace: OpticalAnalysis,
  mapping: ReadonlyMap<number, number>,
): OpticalAnalysis {
  const changed = new Set<string>();
  const cards = workspace.cards.map(card => {
    if (card.kind === 'detector-roi' || card.kind === 'detector-profile') {
      const detectorObject = card.detectorObject === null ? null : (mapping.get(card.detectorObject) ?? null);
      if (detectorObject !== card.detectorObject) changed.add(card.id);
      return {...card, detectorObject};
    }
    if (card.kind === 'beam-section' || card.kind === 'beam-profile') {
      const source = card.selection.source;
      if (source === undefined || source === null) return {...card, selection: {...card.selection}};
      const mapped = mapping.get(source) ?? null;
      if (mapped !== source) changed.add(card.id);
      return {...card, selection: {...card.selection, source: mapped}};
    }
    return {...card};
  });
  return {
    ...workspace,
    cards: cards.map(card =>
      card.kind === 'comparison' && changed.has(card.targetCardId) ? {...card, baseline: undefined} : card,
    ),
  };
}

/** One weakly held cache per immutable result frame; at most 64 configurations
 * per frame. Card position/title changes do not recompute full detector grids.
 * Use a new trace object or clear() after mutating a frame in place. */
export function createAnalysisEvaluator(options: {maxRows?: number} = {}) {
  let frames = new WeakMap<AnalysisTrace, Map<string, AnalysisEvaluation>>();
  return {
    evaluate(
      card: AnalysisCard,
      trace: AnalysisTrace | null | undefined,
      cards: readonly AnalysisCard[] = [],
    ): AnalysisEvaluation {
      const errors = validateAnalysisWorkspace({version: 1, cards: [card]});
      if (errors.length) return empty(card, 'invalid', errors[0]);
      if (!trace) return evaluateAnalysisCard(card, trace, cards, options);
      let cache = frames.get(trace);
      if (!cache) {
        cache = new Map();
        frames.set(trace, cache);
      }
      const target = card.kind === 'comparison' ? cards.find(c => c.id === card.targetCardId) : undefined;
      const key = JSON.stringify([
        card.kind === 'comparison'
          ? [
              card.targetCardId,
              card.baseline,
              target && target.kind !== 'comparison' ? analysisConfigSignature(target) : null,
            ]
          : analysisConfigSignature(card),
      ]);
      const found = cache.get(key);
      if (found) return found.cardId === card.id ? found : {...found, cardId: card.id};
      const result = evaluateAnalysisCard(card, trace, cards, options);
      if (cache.size >= MAX_ANALYSIS_CARDS) cache.delete(cache.keys().next().value!);
      cache.set(key, result);
      return result;
    },
    clear() {
      frames = new WeakMap();
    },
  };
}
