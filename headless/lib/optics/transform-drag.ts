export const rotationEdgeThreshold = 0.125;
export type TransformAxis = 'view' | 'x' | 'y' | 'z';
export type TransformSpace = 'world' | 'local';
const dot = (a: number[], b: number[]) => a.reduce((s, v, i) => s + v * b[i], 0);
const cross = (a: number[], b: number[]) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const unit = (v: number[]) => {
  const length = Math.hypot(...v);
  if (!Number.isFinite(length) || length < 1e-12) throw new Error('Invalid transform axis.');
  return v.map(x => x / length);
};
export function selectedTransformAxis(
  choice: TransformAxis,
  space: TransformSpace,
  rotation: number[][],
  basis: number[][],
) {
  if (choice === 'view') return unit(cross(basis[0], basis[1]));
  const i = ['x', 'y', 'z'].indexOf(choice);
  if (i < 0) throw new Error('Choose X, Y or Z.');
  return unit(space === 'local' ? rotation.map(row => row[i]) : [0, 1, 2].map(j => (j === i ? 1 : 0)));
}
/** Invert the projected axis, rather than confusing screen distance with world distance. */
export function constrainedMove(delta: number[], basis: number[][], axis?: number[]) {
  if (!axis) return basis[0].map((v, i) => v * delta[0] + basis[1][i] * delta[1]);
  const n = unit(axis),
    p = basis.map(v => dot(n, v)),
    length2 = dot(p, p);
  if (length2 < 1e-8) return [0, 0, 0]; // An end-on axis cannot be dragged in this view.
  const distance = dot(delta, p) / length2;
  return n.map(v => v * distance);
}
export function rotationPlane(axis: number[], basis: number[][]) {
  const n = unit(axis),
    candidate = basis[0].map((v, i) => v - dot(basis[0], n) * n[i]);
  const u = unit(
    Math.hypot(...candidate) > 1e-8 ? candidate : basis[1].map((v, i) => v - dot(basis[1], n) * n[i]),
  );
  return [u, cross(n, u)];
}
export type RotationGesture = {
  centre: number[];
  last: number[];
  plane: number[][];
  projection: number[][];
  previous: number | null;
  angle: number;
  edgeOn: boolean;
};
function pointerAngle(point: number[], g: RotationGesture) {
  const x = point[0] - g.centre[0],
    y = point[1] - g.centre[1];
  if (Math.hypot(x, y) < 6) return null;
  const [[a, b], [c, d]] = g.projection,
    det = a * d - b * c;
  return Math.atan2((-c * x + a * y) / det, (d * x - b * y) / det);
}
export function beginRotationGesture(
  point: number[],
  centre: number[],
  axis: number[],
  basis: number[][],
): RotationGesture {
  const plane = rotationPlane(axis, basis),
    projection = [
      [dot(plane[0], basis[0]), dot(plane[1], basis[0])],
      [-dot(plane[0], basis[1]), -dot(plane[1], basis[1])],
    ];
  const g: RotationGesture = {
    centre: [...centre],
    last: [...point],
    plane,
    projection,
    previous: null,
    angle: 0,
    edgeOn:
      Math.abs(projection[0][0] * projection[1][1] - projection[0][1] * projection[1][0]) <
      rotationEdgeThreshold,
  };
  if (!g.edgeOn) g.previous = pointerAngle(point, g);
  return g;
}
export function updateRotationGesture(g: RotationGesture, point: number[]): RotationGesture {
  if (g.edgeOn) return {...g, last: [...point], angle: g.angle + (point[0] - g.last[0]) / 80};
  const next = pointerAngle(point, g),
    delta =
      next === null || g.previous === null
        ? 0
        : Math.atan2(Math.sin(next - g.previous), Math.cos(next - g.previous));
  return {...g, last: [...point], previous: next, angle: g.angle + delta};
}
