import type {BeamFace, BeamLegData, LegRow} from './beam-legs.ts';
import {exportCsvRow} from './detector-export.ts';
import type {Design} from './model.ts';

export type EntranceGeometry = {
  object: number;
  type: string;
  comment?: string;
  origin: number[];
  lines: number[][][];
};
export type EntranceStation = {
  id: string;
  object: number;
  name: string;
  source: number;
  surface: string;
  history: string[];
  axis: number;
  direction: number;
  position: number;
  contact: number;
  epsilon: number;
  observedContactPower: number;
  observedContacts: number;
  contactLow: number[];
  contactHigh: number[];
};
export type EntranceMeasurement = {station: EntranceStation; row: LegRow | null; status: string};
export type EntranceReport = {
  name: string;
  capturedAt: string;
  measurements: EntranceMeasurement[];
  geometry: EntranceGeometry[];
  sources?: {object: number; name: string; wavelengthsNm: number[]}[];
  paths?: {source: number; points: number[][]}[];
  provenance: Record<string, unknown>;
};
export function entranceSourceMetadata(design: Design) {
  return (design.objects ?? [])
    .filter(o => o.type === 'NSC_SR2A')
    .map(o => {
      const index = Number(o.parameters.find(p => Number(p.index) === 4)?.value?.replace(/[dD]/, 'e'));
      return {
        object: o.index,
        name: o.comment || `Source ${o.index}`,
        wavelengthsNm: (index === 0
          ? design.wavelengths.filter(w => w.weight > 0)
          : [design.wavelengths[index - 1]]
        )
          .filter(Boolean)
          .map(w => w.value * 1000),
      };
    });
}
export const ENTRANCE_EPSILON_MM = 1e-6;
const axisName = (a: number) => 'XYZ'[a];
const objectOf = (surface: string) => Number(surface.match(/^([0-9]+)(?:[:.]|\s+[RT]$|$)/)?.[1]);
const historyKey = (history: string[]) => JSON.stringify(history);

/** Incident interface events identify a route; the measurement itself observes
 * every finite ray segment in that route, including rays that miss the target.
 * Never infer a transverse cross-section by rotating a surface footprint. */
export function entranceCandidates(geometry: EntranceGeometry[], data: BeamLegData): EntranceStation[] {
  const groups = new Map<string, BeamFace[]>();
  for (const face of data.faces ?? []) {
    const object = objectOf(face.surface),
      history = data.histories[face.parent];
    if (
      face.side !== 'end' ||
      !Number.isInteger(object) ||
      !history ||
      !geometry.some(g => g.object === object) ||
      history.some(h => objectOf(h) === object)
    )
      continue;
    if (![...face.low, ...face.high, face.power].every(Number.isFinite) || face.power <= 0) continue;
    const key = JSON.stringify([object, face.source, face.surface, history, face.axis, face.direction]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(face);
  }
  const stations = [...groups.entries()].map(([id, faces]) => {
    const f = faces[0],
      object = objectOf(f.surface),
      g = geometry.find(g => g.object === object)!;
    const low = [0, 1, 2].map(a => Math.min(...faces.map(f => f.low[a]))),
      high = [0, 1, 2].map(a => Math.max(...faces.map(f => f.high[a])));
    const contact = f.direction > 0 ? low[f.axis] : high[f.axis];
    return {
      id,
      object,
      name: g.comment || `Object ${object}`,
      source: f.source,
      surface: f.surface,
      history: [...data.histories[f.parent]],
      axis: f.axis,
      direction: f.direction,
      position: contact - f.direction * ENTRANCE_EPSILON_MM,
      contact,
      epsilon: ENTRANCE_EPSILON_MM,
      observedContactPower: faces.reduce((s, f) => s + f.power, 0),
      observedContacts: faces.reduce((s, f) => s + f.crossings, 0),
      contactLow: low,
      contactHigh: high,
    };
  });
  return stations.sort(
    (a, b) => a.object - b.object || a.source - b.source || b.observedContactPower - a.observedContactPower,
  );
}

/** One suggested first-visit route per component/source. Other routes remain
 * available in the selector; this ranking is not a physical power threshold. */
export function primaryEntranceCandidates(stations: EntranceStation[]) {
  // Normal transmissions do not create a new history. Choose the upstream
  // face on each route before ranking arrivals; rear Fresnel samples can be
  // stronger than front samples and must not relabel an exit as an entrance.
  const routes = new Map<string, EntranceStation>();
  for (const s of stations) {
    const key = JSON.stringify([s.object, s.source, s.history, s.axis, s.direction]),
      old = routes.get(key);
    if (!old || s.direction * s.contact < s.direction * old.contact - 1e-9) routes.set(key, s);
  }
  const strongest = new Map<string, EntranceStation>();
  for (const s of routes.values()) {
    const key = `${s.object}:${s.source}`,
      old = strongest.get(key);
    if (!old || s.observedContactPower > old.observedContactPower) strongest.set(key, s);
  }
  return [...strongest.values()].sort((a, b) => a.object - b.object || a.source - b.source);
}
export function entrancePlaneOptions(stations: EntranceStation[]) {
  const extraPlanes = [0, 1, 2].map(axis =>
    [...new Set(stations.filter(s => s.axis === axis).map(s => s.position))].sort((a, b) => a - b),
  );
  if (extraPlanes.some(p => p.length > 100))
    throw new Error('Choose at most 100 entrance positions per axis.');
  return {extraPlanes};
}
export function measureEntrances(stations: EntranceStation[], data: BeamLegData): EntranceMeasurement[] {
  return stations.map(station => {
    const leg = data.histories.findIndex(h => historyKey(h) === historyKey(station.history));
    const row =
      data.rows.find(
        r =>
          r.source === station.source &&
          r.leg === leg &&
          r.axis === station.axis &&
          r.direction === station.direction &&
          r.position === station.position,
      ) ?? null;
    // Re-check against this run's contacts: a changed sampling population must
    // never inherit a first-contact boundary from an older/lower-count run.
    const contacts = data.faces.filter(
      f =>
        f.side === 'end' &&
        f.parent === leg &&
        f.source === station.source &&
        f.surface === station.surface &&
        f.axis === station.axis &&
        f.direction === station.direction,
    );
    const newContact =
      station.direction > 0
        ? Math.min(...contacts.map(f => f.low[station.axis]))
        : Math.max(...contacts.map(f => f.high[station.axis]));
    const upstream =
      contacts.length > 0 &&
      Math.abs(newContact - station.contact) < 1e-9 &&
      contacts.every(f =>
        station.direction > 0
          ? station.position < f.low[station.axis]
          : station.position > f.high[station.axis],
      );
    return {
      station,
      row: upstream ? row : null,
      status: !upstream
        ? 'Contact boundary changed; measure again.'
        : !row
          ? 'No finite-path crossings on this plane.'
          : 'Measured',
    };
  });
}
export const entranceConventions = [
  'Sections use fixed global planes, selected for the incoming leg. Positions are 0.000001 mm before the first recorded contact on that route. For an angled surface this is the leading-contact position, not its centre or a surface footprint.',
  'Power-weighted RMS sigma is a radius-like standard deviation; D4sigma = 4 sigma is the full second-moment width. Coordinates and widths are in millimetres. X/Y/Z are the global model axes. These are geometric-ray measurements, not diffraction calculations.',
  'Every finite-path crossing on the selected source and interaction history contributes, independent of the displayed rays. Rays missing the target can contribute; escaped infinite tails are excluded. Repeated crossings can contribute more than once. Different sources and routes remain separate.',
  'A D4sigma width is not an all-light boundary or a guaranteed clearance. No Gaussian power-containment assumption is made. This report does not certify housing clearance: compare the beam and its offset with the actual channel, and allow for tails, alignment, manufacturing tolerances and sampling convergence.',
  'First contact is sample-dependent. Recorded interface events identify a route and its earliest observed contact; they are not a complete surface-irradiance map (normal transmission events may be absent). The independent engine and coating assumptions in provenance still apply.',
];
export function entranceCsv(report: EntranceReport) {
  const lines = [
    exportCsvRow([
      'component',
      'object',
      'source',
      'surface',
      'direction',
      'plane_axis',
      'plane_mm',
      'cross_axis_1',
      'cross_axis_2',
      'centroid_1_mm',
      'centroid_2_mm',
      'rms_sigma_1_mm',
      'rms_sigma_2_mm',
      'D4sigma_width_1_mm',
      'D4sigma_width_2_mm',
      'section_power_W',
      'crossings',
      'history',
      'status',
      'wavelengths_nm',
    ]),
  ];
  for (const {station: s, row: r, status} of report.measurements)
    lines.push(
      exportCsvRow([
        s.name,
        s.object,
        s.source,
        s.surface,
        s.direction,
        axisName(s.axis),
        s.position,
        ...[0, 1, 2].filter(a => a !== s.axis).map(axisName),
        ...(r?.centroid ?? ['', '']),
        ...(r?.sigma ?? ['', '']),
        ...(r?.diameter4Sigma ?? ['', '']),
        r?.power ?? '',
        r?.crossings ?? '',
        s.history.join(' → ') || 'Source to first turn',
        status,
        report.sources?.find(source => source.object === s.source)?.wavelengthsNm.join('; ') ?? '',
      ]),
    );
  return lines.join('');
}
const esc = (v: unknown) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]!,
  );
const fmt = (v: number | undefined) => (v === undefined ? '—' : Number(v.toPrecision(7)).toString());
export function entranceLayoutSvg(report: EntranceReport) {
  const points = report.geometry
    .flatMap(g => g.lines.flat())
    .filter(p => p.length === 3 && p.every(Number.isFinite));
  if (!points.length) return '';
  const min = [1, 2].map(a => Math.min(...points.map(p => p[a]))),
    max = [1, 2].map(a => Math.max(...points.map(p => p[a])));
  const scale = Math.min(980 / Math.max(1, max[1] - min[1]), 380 / Math.max(1, max[0] - min[0]));
  const height = Math.max(210, Math.ceil((max[0] - min[0]) * scale + 110));
  const project = (p: number[]) => [60 + (p[2] - min[1]) * scale, 40 + (max[0] - p[1]) * scale];
  const lines = report.geometry
    .filter(g => g.type !== 'NSC_NULL')
    .flatMap(g => g.lines.map(l => `<polyline points="${l.map(p => project(p).join(',')).join(' ')}"/>`))
    .join('');
  const perSource = new Map<number, number>();
  const rays = (report.paths ?? [])
    .filter(ray => {
      const n = perSource.get(ray.source) ?? 0;
      perSource.set(ray.source, n + 1);
      return n < 100;
    })
    .map(
      ray =>
        `<polyline fill="none" stroke="${ray.source === report.measurements[0]?.station.source ? '#c25b48' : '#357eac'}" opacity=".18" points="${ray.points.map(p => project(p).join(',')).join(' ')}"/>`,
    )
    .join('');
  const labels: number[][] = [];
  const marks = report.measurements
    .map(({station: s, row: r}, i) => {
      if (!r) return '';
      const center = [0, 0, 0];
      center[s.axis] = s.position;
      r.transverseAxes.forEach((a, j) => (center[a] = r.centroid[j]));
      const [x, y] = project(center);
      const colour = s.source === report.measurements[0]?.station.source ? '#b43c29' : '#176ca4';
      const offsets = [
        [20, -25],
        [46, 0],
        [-34, 26],
        [50, 30],
        [-38, -24],
        [70, -28],
        [75, 35],
      ];
      let label = offsets
        .map(([dx, dy]) => [x + dx, Math.max(18, Math.min(height - 40, y + dy))])
        .find(p => labels.every(q => Math.hypot(q[0] - p[0], q[1] - p[1]) > 27)) ?? [x + 90, y + 30 * i];
      labels.push(label);
      const [lx, ly] = label;
      return `<g stroke="${colour}"><path fill="none" d="M${x - 5},${y}h10 M${x},${y - 5}v10 M${x},${y}L${lx},${ly}"/><circle cx="${lx}" cy="${ly}" r="10" fill="white"/><text x="${lx}" y="${ly + 4}" text-anchor="middle" font-size="12" font-weight="bold" stroke="none" fill="${colour}">${i + 1}</text></g>`;
    })
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1100 ${height}" role="img" aria-label="Measurement locations in global Y-Z projection"><rect width="1100" height="${height}" fill="white"/><defs><clipPath id="plot"><rect x="35" y="25" width="1030" height="${height - 50}"/></clipPath></defs><g clip-path="url(#plot)">${rays}</g><g fill="none" stroke="#809098" stroke-width="1.2">${lines}</g><g font-family="Arial" font-size="14">${marks}<text x="20" y="20">Y (mm)</text><text x="720" y="${height - 15}">Y–Z projection · layout rays are illustrative</text></g></svg>`;
}
export function entranceHtml(report: EntranceReport) {
  const rows = report.measurements
    .map(
      ({station: s, row: r, status}, i) =>
        `<tr><td>${i + 1}</td><td><b>${esc(s.name)}</b><br>Object ${s.object} · source ${s.source}<br>${esc(report.sources?.find(source => source.object === s.source)?.wavelengthsNm.join(' / ') ?? '—')} nm</td><td>${s.direction > 0 ? '+' : '−'}${axisName(s.axis)}<br>${axisName(s.axis)} = ${fmt(s.position)}</td><td>${r ? r.transverseAxes.map(axisName).join(' × ') : '—'}</td><td>${r ? r.diameter4Sigma.map(fmt).join(' × ') : esc(status)}</td><td>${r ? r.sigma.map(fmt).join(' × ') : '—'}</td><td>${r ? r.centroid.map(fmt).join(', ') : '—'}</td><td>${fmt(r?.power)}</td></tr>`,
    )
    .join('');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(report.name)} — Entrance beam widths</title><style>body{font:15px/1.5 system-ui,sans-serif;color:#202b32;margin:40px auto;padding:0 24px;max-width:1200px}h1{font-size:27px;margin-bottom:4px}p{max-width:1050px}table{width:100%;border-collapse:collapse;font-size:13px}td,th{padding:12px 8px;border-bottom:1px solid #d5dce1;text-align:left;vertical-align:top}th{background:#edf1f4}svg{max-width:100%;border:1px solid #dae0e3}details{margin:24px 0}pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px}@media print{body{margin:0;max-width:none;padding:0}tr,svg{break-inside:avoid}}</style><h1>Entrance beam widths</h1><p>${esc(report.name)} · ${esc(report.capturedAt)}<br>Independent geometric-ray analysis · all dimensions in mm</p>${entranceLayoutSvg(report)}<table><thead><tr><th>#</th><th>Location</th><th>Incoming plane</th><th>Cross axes</th><th>D4σ full width</th><th>RMS σ</th><th>Centroid</th><th>Power / W</th></tr></thead><tbody>${rows}</tbody></table><h2>Reading the measurements</h2>${entranceConventions.map(p => `<p>${esc(p)}</p>`).join('')}<p>Width convention references: <a href="https://www.rp-photonics.com/beam_radius.html">Beam radius and D4σ</a> · <a href="https://www.ophiropt.com/en/n/beam-width-measurement-accuracy">Beam-width measurement and clipping</a>.</p><details><summary>Routes and numerical provenance</summary><pre>${esc(JSON.stringify({...report, geometry: undefined}, null, 2))}</pre></details></html>`;
}
