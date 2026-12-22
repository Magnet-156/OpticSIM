import {analysisJson} from './analysis-json.ts';
import {
  detectorProfile,
  defaultDetectorLine,
  type DetectorProfileConfig,
  type DetectorProfileResult,
} from './detector-profile.ts';
import {detectorColourMaximum, type DetectorRasterData} from './detector-raster.ts';
import {evaluateDetectorRoi, type AnalysisCard, type AnalysisTrace} from './optical-analysis.ts';

export type ExportDetector = DetectorRasterData & {
  object: number;
  name?: string;
  power?: number;
  hits?: number;
  coherent?: boolean;
  rmsRadius?: number | null;
  centroid?: readonly (number | null)[];
};
export type ExportProfile = {detectorObject: number; title: string; profile: DetectorProfileConfig};
export type DetectorExportSnapshot = {
  name: string;
  capturedAt: string;
  detectors: readonly ExportDetector[];
  provenance?: unknown;
  cards?: readonly AnalysisCard[];
  viewerProfiles?: readonly ExportProfile[];
  beam?: AnalysisTrace['beam'];
};
export type DetectorExportEntry = {
  name: string;
  data: string | Uint8Array | Iterable<string>;
  compressed?: boolean;
};
export type DetectorPngEncoder = (detector: ExportDetector, log: boolean) => Promise<Uint8Array>;
const methods = ['rms', 'd4sigma', 'fwhm', 'one-e2'] as const;
const methodName = {rms: 'RMS sigma', d4sigma: 'D4sigma', fwhm: 'FWHM', 'one-e2': '1/e² width'};
const xml = (value: unknown) =>
  String(value).replace(
    /[&<>"']/g,
    c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'})[c]!,
  );
export const exportSlug = (value: string) =>
  value
    .normalize('NFKD')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 70) || 'detector';
/** Protect text cells from spreadsheet formulas without modifying numeric values. */
export function exportCsvRow(values: readonly unknown[]): string {
  return (
    values
      .map(value => {
        if (value == null || (typeof value === 'number' && !Number.isFinite(value))) return '';
        let cell = String(value);
        if (typeof value === 'string' && /^[\s]*[=+@-]/.test(cell)) cell = "'" + cell;
        return /[",\r\n]/.test(cell) ? '"' + cell.replaceAll('"', '""') + '"' : cell;
      })
      .join(',') + '\r\n'
  );
}

/** Matrix rows retain every bin. First row is X centres; first column is Y centres. */
export function* detectorGridCsv(d: ExportDetector): Generator<string> {
  yield exportCsvRow(['Y_mm / X_mm', ...Array.from(d.x)]);
  for (let y = 0; y < d.grid.length; y++) yield exportCsvRow([d.y[y], ...Array.from(d.grid[y])]);
}
export function profileCsv(profile: DetectorProfileResult, config: DetectorProfileConfig): string {
  const axis = config.mode === 'line' ? 'distance_from_A_mm' : config.mode === 'horizontal' ? 'X_mm' : 'Y_mm';
  return (
    exportCsvRow([
      axis,
      config.mode === 'line' ? 'irradiance_W_per_mm2' : 'projected_power_density_W_per_mm',
    ]) + profile.samples.map(p => exportCsvRow([p.distance, p.irradiance])).join('')
  );
}

/** Standalone vector plot of every exported profile sample; no preview downsampling. */
export function profileSvg(
  title: string,
  profile: DetectorProfileResult,
  config: DetectorProfileConfig,
): string {
  const samples = profile.samples,
    left = 86,
    top = 70,
    width = 820,
    height = 350;
  const xmin = samples[0]?.distance ?? 0,
    xmax = samples.at(-1)?.distance ?? 1;
  let peak = 0;
  for (const p of samples) peak = Math.max(peak, p.irradiance);
  const x = (v: number) => left + ((v - xmin) / (xmax - xmin || 1)) * width;
  const y = (v: number) => top + height - (v / (peak || 1)) * height;
  const fmt = (v: number) => Number(v.toPrecision(5)).toString();
  const path = samples
    .map((p, i) => `${i ? 'L' : 'M'}${x(p.distance).toFixed(3)},${y(p.irradiance).toFixed(3)}`)
    .join(' ');
  const ticks = Array.from({length: 6}, (_, i) => {
    const px = left + (width * i) / 5,
      py = top + height - (height * i) / 5;
    return `<path d="M${px} ${top}V${top + height}M${left} ${py}H${left + width}" stroke="#e3e7eb"/><text x="${px}" y="${top + height + 24}" text-anchor="middle">${fmt(xmin + ((xmax - xmin) * i) / 5)}</text><text x="${left - 12}" y="${py + 5}" text-anchor="end">${fmt((peak * i) / 5)}</text>`;
  }).join('');
  const label =
    config.mode === 'line'
      ? 'Distance from A (mm)'
      : config.mode === 'horizontal'
        ? 'Detector X (mm)'
        : 'Detector Y (mm)';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="520" viewBox="0 0 960 520"><title>${xml(title)}</title><rect width="960" height="520" fill="white"/><g font-family="Arial, sans-serif" font-size="13" fill="#263545"><text x="86" y="30" font-size="20">${xml(title)}</text><text x="86" y="53">${xml(profile.unit)} · Linear · ${samples.length} samples</text>${ticks}<path d="${path}" fill="none" stroke="#167a92" stroke-width="2"/><text x="496" y="472" text-anchor="middle">${label}</text><text x="86" y="505">${xml(methodName[config.method])}: ${profile.width == null ? 'unavailable' : fmt(profile.width) + ' mm'} · ${xml(profile.status)}</text></g></svg>`;
}

function detectorProfiles(d: ExportDetector, snapshot: DetectorExportSnapshot): ExportProfile[] {
  const common = {detectorObject: d.object};
  const profiles: ExportProfile[] = [
    {...common, title: 'Horizontal projection', profile: {mode: 'horizontal', method: 'rms'}},
    {...common, title: 'Vertical projection', profile: {mode: 'vertical', method: 'rms'}},
    {
      ...common,
      title: 'Horizontal centre cut',
      profile: {mode: 'line', method: 'rms', line: defaultDetectorLine(d)},
    },
    {
      ...common,
      title: 'Vertical centre cut',
      profile: {mode: 'line', method: 'rms', line: {x1: 0, y1: d.y[0], x2: 0, y2: d.y[d.y.length - 1]}},
    },
  ];
  for (const card of snapshot.cards ?? [])
    if (card.kind === 'detector-profile' && card.detectorObject === d.object)
      profiles.push({...common, title: card.title || `Profile ${card.id}`, profile: card.profile});
  for (const view of snapshot.viewerProfiles ?? [])
    if (
      view.detectorObject === d.object &&
      !profiles.some(p => JSON.stringify(p.profile) === JSON.stringify(view.profile))
    )
      profiles.push(view);
  return profiles;
}

const readme = `Optical Workbench — detector results

Open index.html for the image and profile gallery. Each detector has its own folder.
Images are native detector-pixel PNGs, in linear and logarithmic display scales, with +Y upward. Physical size and pixel centres are in detector.json and irradiance.csv. PNG aspect ratio follows the pixel count; the gallery corrects it to the physical detector aspect ratio. The colour map is identical to the viewer, saturates above its display maximum, and is not a numeric irradiance encoding. Use the CSV for numerical work.

irradiance.csv is the complete matrix in W/mm²: the first row lists X pixel centres in mm, and the first column lists Y pixel centres in mm, increasing upward. No detector bins are resampled or discarded.
Profiles include horizontal and vertical full-detector projections (W/mm), centre cuts (W/mm²), saved detector profile nodes and current detector-view cuts. Line profiles use bilinear interpolation between pixel centres. Their distance starts at the first clipped endpoint A. Plots and CSV retain all numerical profile samples; interpolation does not improve the detector's physical resolution.

beam-widths.csv contains all four width methods for every profile, with status and definitions. RMS sigma is a standard deviation; D4sigma is four times sigma. FWHM and 1/e² widths use measured outermost threshold crossings, without assuming a Gaussian shape. Multiple-lobe widths include intervening gaps. Empty, invalid or clipped threshold widths are blank in CSV and null in JSON. RMS values describe only the light recorded inside the detector, which may itself truncate the beam. summary.csv reports full-detector moments from pixel centres; RMS radius is sqrt(sigmaX² + sigmaY²), not a beam diameter.

All measurements use linear irradiance, independent of PNG colour scale. Existing coherence, coating and sampling assumptions are retained in trace.json. This is one accepted trace snapshot, not a time-series export. Exporting does not run a new trace.
If system-beam-widths.json/csv are present, they are separate global-plane beam statistics along the system, not detector-local widths. The JSON retains face/leg metadata for interpreting partial footprints.
`;

/** The caller captures one immutable accepted trace. Files are generated one at a time. */
export async function* detectorExportEntries(
  snapshot: DetectorExportSnapshot,
  encodePng: DetectorPngEncoder,
  progress: (message: string) => void = () => {},
): AsyncGenerator<DetectorExportEntry> {
  if (!snapshot.detectors.length) throw new Error('Run a trace with a detector before exporting.');
  const widths: string[] = [
    exportCsvRow([
      'detector_object',
      'detector_name',
      'profile',
      'profile_file',
      'mode',
      'method',
      'width_mm',
      'sigma_mm',
      'centroid_coordinate_mm',
      'status',
      'multiple_lobes',
      'value_unit',
      'message',
    ]),
  ];
  const summary: string[] = [
    exportCsvRow([
      'detector_object',
      'detector_name',
      'folder',
      'pixels_x',
      'pixels_y',
      'width_mm',
      'height_mm',
      'recorded_power_W',
      'grid_power_W',
      'centroid_X_mm',
      'centroid_Y_mm',
      'sigma_X_mm',
      'sigma_Y_mm',
      'D4sigma_X_mm',
      'D4sigma_Y_mm',
      'RMS_radius_mm',
      'status',
    ]),
  ];
  const gallery: string[] = [];
  yield {name: 'README.txt', data: readme};
  yield {
    name: 'trace.json',
    data: analysisJson({
      formatVersion: 1,
      name: snapshot.name,
      capturedAt: snapshot.capturedAt,
      detectorCount: snapshot.detectors.length,
      provenance: snapshot.provenance,
      analysisCards: snapshot.cards,
      viewerProfiles: snapshot.viewerProfiles,
    }),
  };
  for (const [index, d] of snapshot.detectors.entries()) {
    const name = d.name || `Detector ${d.object}`,
      folder = `${String(index + 1).padStart(3, '0')}-detector-${d.object}-${exportSlug(name)}`;
    progress(`Detector ${index + 1} of ${snapshot.detectors.length} · ${name}`);
    const statistics = evaluateDetectorRoi(
      {id: 'full-detector', kind: 'detector-roi', detectorObject: d.object, x: 0, y: 0},
      {detectors: [d]},
    );
    const m = statistics.metrics;
    summary.push(
      exportCsvRow([
        d.object,
        name,
        folder,
        d.x.length,
        d.y.length,
        d.width,
        d.height,
        d.power,
        m.detectorGridPowerW,
        m.centroidXmm,
        m.centroidYmm,
        m.sigmaXmm,
        m.sigmaYmm,
        m.sigmaXmm == null ? null : 4 * m.sigmaXmm,
        m.sigmaYmm == null ? null : 4 * m.sigmaYmm,
        m.rmsRadiusMm,
        statistics.status,
      ]),
    );
    yield {
      name: `${folder}/detector.json`,
      data: analysisJson({
        object: d.object,
        name,
        widthMm: d.width,
        heightMm: d.height,
        xCentresMm: d.x,
        yCentresMm: d.y,
        powerW: d.power,
        rayHits: d.hits,
        coherent: d.coherent,
        displayMaximumWmm2: detectorColourMaximum(d),
        statistics,
      }),
    };
    yield {name: `${folder}/irradiance.csv`, data: detectorGridCsv(d)};
    for (const log of [false, true])
      yield {
        name: `${folder}/irradiance-${log ? 'log' : 'linear'}.png`,
        data: await encodePng(d, log),
        compressed: true,
      };
    const plots: string[] = [];
    for (const [p, item] of detectorProfiles(d, snapshot).entries()) {
      const path = `${folder}/profiles/${String(p + 1).padStart(2, '0')}-${exportSlug(item.title)}`;
      const measurements: Partial<
        Record<DetectorProfileConfig['method'], Omit<DetectorProfileResult, 'samples'>>
      > = {};
      for (const method of methods) {
        const config = {...item.profile, method},
          result = detectorProfile(d, config, {fullSamples: true});
        const {samples: _samples, ...measurement} = result;
        measurements[method] = measurement;
        widths.push(
          exportCsvRow([
            d.object,
            name,
            item.title,
            `${path}.csv`,
            config.mode,
            method,
            result.width,
            result.sigma,
            result.centroid,
            result.status,
            result.multipleLobes ?? false,
            result.unit,
            result.message,
          ]),
        );
        if (method === item.profile.method) {
          yield {name: `${path}.csv`, data: profileCsv(result, config)};
          yield {name: `${path}.svg`, data: profileSvg(`${name} · ${item.title}`, result, config)};
        }
      }
      yield {
        name: `${path}.json`,
        data: analysisJson({
          detectorObject: d.object,
          title: item.title,
          requested: item.profile,
          measurements,
        }),
      };
      plots.push(
        `<figure><a href="${path}.svg"><img src="${path}.svg" alt="${xml(item.title)}"/></a><figcaption>${xml(item.title)} · <a href="${path}.csv">CSV</a> · <a href="${path}.json">Widths &amp; settings</a></figcaption></figure>`,
      );
    }
    for (const [i, card] of (snapshot.cards ?? []).entries())
      if (card.kind === 'detector-roi' && card.detectorObject === d.object)
        yield {
          name: `${folder}/regions/${i + 1}-${exportSlug(card.title || card.id)}.json`,
          data: analysisJson({settings: card, result: evaluateDetectorRoi(card, {detectors: [d]})}),
        };
    gallery.push(
      `<section><h2>${xml(name)} · #${d.object}</h2><p>${d.x.length} × ${d.y.length} pixels · ${d.width} × ${d.height} mm · <a href="${folder}/irradiance.csv">Irradiance matrix</a> · <a href="${folder}/detector.json">Detector measurements</a></p><div class="images">${[false, true].map(log => `<figure><a href="${folder}/irradiance-${log ? 'log' : 'linear'}.png"><img class="detector" style="aspect-ratio:${d.width}/${d.height}" src="${folder}/irradiance-${log ? 'log' : 'linear'}.png" alt="${xml(name)}"/></a><figcaption>${log ? 'Log' : 'Linear'} irradiance · +Y up</figcaption></figure>`).join('')}</div><div class="profiles">${plots.join('')}</div></section>`,
    );
  }
  yield {name: 'summary.csv', data: summary.join('')};
  yield {name: 'beam-widths.csv', data: widths.join('')};
  if (snapshot.beam?.legs?.rows.length) {
    yield {name: 'system-beam-widths.json', data: analysisJson(snapshot.beam)};
    const rows = snapshot.beam.legs.rows;
    function* beamCsv() {
      yield exportCsvRow([
        'source',
        'leg',
        'axis',
        'transverse_axis_1',
        'transverse_axis_2',
        'direction',
        'position_mm',
        'crossings',
        'power_W',
        'centroid_1_mm',
        'centroid_2_mm',
        'sigma_1_mm',
        'sigma_2_mm',
        'D4sigma_1_mm',
        'D4sigma_2_mm',
        'RMS_radius_mm',
      ]);
      for (const r of rows)
        yield exportCsvRow([
          r.source,
          r.leg,
          r.axis,
          ...r.transverseAxes,
          r.direction,
          r.position,
          r.crossings,
          r.power,
          ...r.centroid,
          ...r.sigma,
          ...r.diameter4Sigma,
          r.rmsRadius,
        ]);
    }
    yield {name: 'system-beam-widths.csv', data: beamCsv()};
  }
  yield {
    name: 'index.html',
    data: `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${xml(snapshot.name)} — Detector results</title><style>body{font:16px system-ui;color:#243340;background:#f5f7f8;margin:32px auto;padding:0 24px;max-width:1200px}a{color:#126d86}section{background:white;padding:24px;margin:24px 0;border:1px solid #d5dfe4;border-radius:10px}.images,.profiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:18px}figure{margin:12px 0}img{display:block;width:100%}img.detector{image-rendering:pixelated;object-fit:fill}figcaption{padding:8px 0;font-size:14px}</style><h1>${xml(snapshot.name)}</h1><p>Detector results · ${xml(snapshot.capturedAt)} · ${snapshot.detectors.length} detectors</p><p><a href="summary.csv">Detector summary</a> · <a href="beam-widths.csv">All beam widths</a> · <a href="trace.json">Trace settings</a> · <a href="README.txt">Measurement conventions</a></p>${gallery.join('')}</html>`,
  };
}
