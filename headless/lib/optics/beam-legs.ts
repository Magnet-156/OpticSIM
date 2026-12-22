export type LegRow = {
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
export type BeamFace = {
  source: number;
  parent: number;
  leg: number;
  surface: string;
  side: 'start' | 'end';
  axis: number;
  direction: number;
  crossings: number;
  power: number;
  centroid: number[];
  covariance: number[][];
  low: number[];
  high: number[];
};
export type BeamLegData = {rows: LegRow[]; planes: number[][]; histories: string[][]; faces: BeamFace[]};
/** Support points of the measured covariance ellipse in the requested global
 * coordinate. For planar hits C n = 0, so both points lie on the actual face. */
export function faceSupport(face: BeamFace, transverse: number): number[][] {
  const sigma = Math.sqrt(Math.max(0, face.covariance[transverse][transverse]));
  return [-1, 1].map(sign =>
    face.centroid.map((v, a) => v + (sigma > 1e-15 ? (sign * face.covariance[a][transverse]) / sigma : 0)),
  );
}
export function sectionSupport(row: LegRow, transverse: number): number[][] {
  const center = [0, 0, 0];
  center[row.axis] = row.position;
  row.transverseAxes.forEach((a, i) => (center[a] = row.centroid[i]));
  const i = row.transverseAxes.indexOf(transverse);
  return [-1, 1].map(sign =>
    center.map((v, a) => v + (a === transverse && i >= 0 ? sign * row.sigma[i] : 0)),
  );
}
/** Covariance supports in an arbitrary display direction. The section remains
 * on its original global sampling plane; a view rotation never resamples it. */
export function covarianceSupport(center: number[], covariance: number[][], direction: number[]): number[][] {
  const ce = covariance.map(row => row.reduce((sum, v, i) => sum + v * direction[i], 0));
  const sigma = Math.sqrt(
    Math.max(
      0,
      direction.reduce((sum, v, i) => sum + v * ce[i], 0),
    ),
  );
  return [-1, 1].map(sign => center.map((v, i) => v + (sigma > 1e-15 ? (sign * ce[i]) / sigma : 0)));
}
export function sectionViewSupport(row: LegRow, direction: number[]): number[][] {
  const center = [0, 0, 0],
    covariance = Array.from({length: 3}, () => [0, 0, 0]);
  center[row.axis] = row.position;
  row.transverseAxes.forEach((a, i) => {
    center[a] = row.centroid[i];
    row.transverseAxes.forEach((b, j) => {
      covariance[a][b] = row.covariance[i][j];
    });
  });
  return covarianceSupport(center, covariance, direction);
}
export function legViewDirection(axis: number, basis: number[][]): number[] | null {
  const [dx, dy] = basis.map(v => v[axis]),
    norm = Math.hypot(dx, dy);
  return norm < 1e-9 ? null : basis[0].map((v, i) => (-dy * v + dx * basis[1][i]) / norm);
}
export function belongsToLeg(face: BeamFace, row: Pick<LegRow, 'source' | 'axis' | 'direction' | 'leg'>) {
  return (
    face.source === row.source &&
    face.axis === row.axis &&
    face.direction === row.direction &&
    (face.side === 'start' ? face.leg === row.leg : face.parent === row.leg)
  );
}
export function isPartialSection(row: LegRow, faces: BeamFace[]) {
  return faces.some(
    f =>
      belongsToLeg(f, row) &&
      row.position >= f.low[row.axis] - 1e-9 &&
      row.position <= f.high[row.axis] + 1e-9,
  );
}
/** The connecting line is explicitly a display interpolation between a complete
 * section and a measured face footprint; it is not another sampled RMS value. */
export function faceNeighbor(rows: LegRow[], face: BeamFace, starting: boolean): LegRow | undefined {
  if (!rows.length) return;
  const {axis, direction} = rows[0];
  const side = starting ? direction : -direction;
  return rows
    .filter(r => (side > 0 ? r.position > face.high[axis] + 1e-9 : r.position < face.low[axis] - 1e-9))
    .sort(
      (a, b) => Math.abs(a.position - face.centroid[axis]) - Math.abs(b.position - face.centroid[axis]),
    )[0];
}

/** Index the immutable trace once; no path or low-power row is discarded. */
export function prepareBeamLegs(data: BeamLegData, source: string) {
  const groups = new Map<string, LegRow[]>();
  for (const r of data.rows) {
    if (source !== 'all' && r.source !== Number(source)) continue;
    const k = `${r.source}:${r.leg}:${r.direction}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(r);
  }
  const metadata = new Map<string, Pick<LegRow, 'source' | 'leg' | 'axis' | 'direction'>>(
    [...groups.entries()].map(([k, g]) => [k, g[0]]),
  );
  const facesByGroup = new Map<string, typeof data.faces>();
  for (const f of data.faces) {
    if (source !== 'all' && f.source !== Number(source)) continue;
    const leg = f.side === 'start' ? f.leg : f.parent,
      k = `${f.source}:${leg}:${f.direction}`;
    if (!groups.has(k)) {
      groups.set(k, []);
      metadata.set(k, {source: f.source, leg, axis: f.axis, direction: f.direction});
    }
    if (!facesByGroup.has(k)) facesByGroup.set(k, []);
    if (belongsToLeg(f, metadata.get(k)!)) facesByGroup.get(k)!.push(f);
  }
  const powers = new Map<string, number>(),
    fullByGroup = new Map<string, LegRow[]>(),
    strength = new Map<number, number>();
  for (const [k, g] of groups) {
    const faces = facesByGroup.get(k) ?? [];
    powers.set(k, Math.max(0, ...g.map(r => r.power), ...faces.map(f => f.power)));
    fullByGroup.set(
      k,
      g.filter(r => !isPartialSection(r, faces)),
    );
    for (const r of g) strength.set(r.source, Math.max(strength.get(r.source) ?? 0, r.power));
  }
  const options = [...groups.entries()].sort((a, b) => powers.get(b[0])! - powers.get(a[0])!);
  return {groups, metadata, powers, facesByGroup, fullByGroup, strength, options};
}
