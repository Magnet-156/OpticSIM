import {
  prepareBeamLegs,
  covarianceSupport,
  sectionViewSupport,
  legViewDirection,
  faceNeighbor,
  isPartialSection,
  type BeamLegData,
  type LegRow,
} from './optics/beam-legs.ts';
import {projectPoint} from './view-frame.ts';
export type BeamDrawOptions = {
  source: string;
  selected: string;
  partials: boolean;
  plane: number;
  sigmaScale?: 1 | 2;
  colors: Record<string, string>;
};
export type BeamCanvasScene = BeamDrawOptions & {data: BeamLegData};
export type BeamCamera = {
  width: number;
  height: number;
  dpr: number;
  matrix: number[];
  clip: number[];
  basis: number[][];
  origin: number[];
};
export type BeamLine = {points: number[][]; width: number; dash: boolean};
export type BeamDrawGroup = {
  source: number;
  leg: number;
  kind: string;
  alpha: number;
  color: string;
  lines: BeamLine[];
};
/** Drawing only: keep every section, weak path, face and per-group opacity. */
export function buildBeamDrawing(
  prepared: ReturnType<typeof prepareBeamLegs>,
  data: BeamLegData,
  options: BeamDrawOptions,
  basis: number[][],
  origin: number[],
): BeamDrawGroup[] {
  const {groups, metadata, facesByGroup, fullByGroup, strength} = prepared,
    out: BeamDrawGroup[] = [];
  const chosen = groups.has(options.selected) ? options.selected : 'all';
  const alpha = (r: {source: number; power: number}) =>
    chosen === 'all' ? Math.min(1, r.power / (strength.get(r.source) || 1)) : 1;
  const support = (points: number[][]) => {
    if (options.sigmaScale !== 2 || points.length !== 2) return points;
    const mid = points[0].map((v, i) => (v + points[1][i]) / 2);
    return points.map(p => p.map((v, i) => mid[i] + 2 * (v - mid[i])));
  };
  const project = (p: number[]) => projectPoint(p, origin, basis);
  const line = (points: number[][], width = 1, dash = false): BeamLine => ({
    points: points.map(project),
    width,
    dash,
  });
  const add = (first: {source: number; leg: number}, kind: string, opacity: number, lines: BeamLine[]) =>
    out.push({
      source: first.source,
      leg: first.leg,
      kind,
      alpha: opacity,
      color: options.colors[first.source] ?? '#1879c5',
      lines,
    });
  for (const [key, g] of groups) {
    if (chosen !== 'all' && key !== chosen) continue;
    const first = metadata.get(key)!,
      direction = legViewDirection(first.axis, basis),
      faces = facesByGroup.get(key) ?? [],
      full = fullByGroup.get(key) ?? [];
    const sections = new Map<LegRow, number[][]>(),
      footprints = new Map<(typeof faces)[number], number[][]>();
    const section = (r: LegRow) => {
      if (!sections.has(r)) sections.set(r, support(sectionViewSupport(r, direction ?? basis[1])));
      return sections.get(r)!;
    };
    const face = (f: (typeof faces)[number]) => {
      if (!footprints.has(f))
        footprints.set(f, support(covarianceSupport(f.centroid, f.covariance, direction ?? basis[1])));
      return footprints.get(f)!;
    };
    if (!direction) {
      const peak = g.length ? g.reduce((a, b) => (b.power > a.power ? b : a)) : null,
        f = faces.reduce<(typeof faces)[number] | undefined>(
          (a, b) => (!a || b.power > a.power ? b : a),
          undefined,
        );
      add(
        first,
        'end-on',
        alpha(peak ?? f ?? {source: first.source, power: 0}),
        basis.map(b =>
          line(
            support(
              peak ? sectionViewSupport(peak, b) : f ? covarianceSupport(f.centroid, f.covariance, b) : [],
            ),
          ),
        ),
      );
      continue;
    }
    const step = data.planes[first.axis][1] - data.planes[first.axis][0];
    for (let i = 1; i < full.length; i++) {
      const prev = full[i - 1],
        r = full[i];
      if (r.position - prev.position > step * 1.01) continue;
      add(
        first,
        'section',
        Math.min(alpha(prev), alpha(r)),
        [0, 1].map(side => line([section(prev)[side], section(r)[side]], 2)),
      );
    }
    for (const f of faces) {
      const neighbor = faceNeighbor(full, f, f.side === 'start'),
        ends = face(f),
        lines = neighbor ? [0, 1].map(side => line([section(neighbor)[side], ends[side]], 1.6, true)) : [];
      lines.push(line(ends));
      add(first, 'face', neighbor ? Math.min(alpha(f), alpha(neighbor)) : alpha(f), lines);
    }
    if (!full.length)
      for (const start of faces.filter(f => f.side === 'start'))
        for (const end of faces.filter(f => f.side === 'end'))
          add(
            first,
            'short',
            Math.min(alpha(start), alpha(end)),
            [0, 1].map(side => line([face(start)[side], face(end)[side]], 1.6, true)),
          );
    if (options.partials)
      for (const r of g)
        if (isPartialSection(r, faces)) add(first, 'partial', alpha(r) * 0.45, [line(section(r))]);
  }
  const inspect = chosen === 'all' ? [] : (groups.get(chosen) ?? []),
    row = inspect[Math.min(options.plane, Math.max(0, inspect.length - 1))];
  if (row)
    out.push({
      source: row.source,
      leg: row.leg,
      kind: 'inspection',
      alpha: 1,
      color: '#25354b',
      lines: [line(support(sectionViewSupport(row, legViewDirection(row.axis, basis) ?? basis[1])), 3)],
    });
  return out;
}
