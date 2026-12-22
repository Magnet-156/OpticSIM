export type ViewGeometry = {
  object: number;
  type: string;
  appearance?: import('./component-appearance').ComponentAppearance;
  comment?: string;
  origin?: number[];
  rotation?: number[][];
  references?: {label: string; point: number[]}[];
  lines: number[][][];
};
export type ViewFrame = {origin: number[]; rotation: number[][]};
export const worldFrame: ViewFrame = {
  origin: [0, 0, 0],
  rotation: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
};
export function toView(point: number[], frame: ViewFrame): number[] {
  return [0, 1, 2].map(a =>
    frame.rotation.reduce((sum, row, i) => sum + row[a] * (point[i] - frame.origin[i]), 0),
  );
}
export function fromView(point: number[], frame: ViewFrame): number[] {
  return frame.origin.map((v, i) => v + frame.rotation[i].reduce((sum, r, j) => sum + r * point[j], 0));
}
export function fitSpatial(points: number[][], width: number, height: number) {
  const valid = points.filter(p => p.every(Number.isFinite));
  if (!valid.length) return {x: 0, y: 0, scale: 1};
  const xlo = valid.reduce((a, p) => Math.min(a, p[0]), Infinity),
    xhi = valid.reduce((a, p) => Math.max(a, p[0]), -Infinity),
    ylo = valid.reduce((a, p) => Math.min(a, p[1]), Infinity),
    yhi = valid.reduce((a, p) => Math.max(a, p[1]), -Infinity);
  return {
    x: (xlo + xhi) / 2,
    y: (ylo + yhi) / 2,
    scale:
      Math.min(
        Math.max(50, width - 110) / Math.max(0.01, xhi - xlo),
        Math.max(50, height - 100) / Math.max(0.01, yhi - ylo),
      ) * 0.9,
  };
}
export function gridStep(span: number) {
  const base = 10 ** Math.floor(Math.log10(Math.max(span / 7, 1e-12)));
  const k = span / 7 / base;
  return (k > 5 ? 10 : k > 2 ? 5 : k > 1 ? 2 : 1) * base;
}

/** Precompute the orthographic camera basis; pan and zoom do not change it. */
export function projectionBasis(rotation: number[][], projection: number[], angles: number[]) {
  const depth = [0, 1, 2].find(a => !projection.includes(a))!;
  return [
    rotation.map(r => r[projection[0]] * Math.cos(angles[0]) + r[depth] * Math.sin(angles[0])),
    rotation.map(
      r =>
        r[projection[1]] * Math.cos(angles[1]) -
        (r[depth] * Math.cos(angles[0]) - r[projection[0]] * Math.sin(angles[0])) * Math.sin(angles[1]),
    ),
  ];
}
export function projectPoint(point: number[], origin: number[], basis: number[][]) {
  return basis.map(b => b.reduce((sum, v, i) => sum + v * (point[i] - origin[i]), 0));
}
export function cameraMatrix(scale: number, centre: number[], pixelCentre: number[]) {
  return [scale, 0, 0, -scale, pixelCentre[0] - centre[0] * scale, pixelCentre[1] + centre[1] * scale];
}
