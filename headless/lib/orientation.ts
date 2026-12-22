export type WorldPlane = 'XY' | 'XZ' | 'YZ';
export type CubeFace = '+X' | '-X' | '+Y' | '-Y' | '+Z' | '-Z';
export type Orientation = {projection: [number, number]; angles: [number, number]};
export const worldPlanes: WorldPlane[] = ['XY', 'XZ', 'YZ'];
const projections: Record<WorldPlane, [number, number]> = {XY: [0, 1], XZ: [2, 0], YZ: [2, 1]};
export function worldPlaneOrientation(plane: WorldPlane): Orientation {
  return {projection: [...projections[plane]], angles: [0, 0]};
}
/** Positive face means viewing the cube from that positive world axis. */
export function faceOrientation(face: CubeFace): Orientation {
  const plane: WorldPlane = face.endsWith('X') ? 'YZ' : face.endsWith('Y') ? 'XZ' : 'XY';
  const view = worldPlaneOrientation(plane),
    baseSign = plane === 'YZ' ? '-' : '+';
  if (face[0] !== baseSign) view.angles[0] = Math.PI;
  return view;
}
export function orbitAngles(start: readonly number[], dx: number, dy: number): [number, number] {
  return [start[0] + dx * 0.006, start[1] + dy * 0.006];
}
export function alignedWorldPlane(basis: readonly (readonly number[])[]): WorldPlane | null {
  const depth = cross(basis[0], basis[1]),
    axis = depth.findIndex(n => Math.abs(n) > 1 - 1e-8);
  return axis < 0 ? null : (['YZ', 'XZ', 'XY'] as const)[axis];
}
const dot = (a: readonly number[], b: readonly number[]) => a.reduce((s, v, i) => s + v * b[i], 0);
const cross = (a: readonly number[], b: readonly number[]) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
/** Project real world cube geometry through the SAME basis as the optical scene. */
export function cubeFaces(basis: readonly (readonly number[])[]) {
  const normal = cross(basis[0], basis[1]);
  return [0, 1, 2]
    .flatMap(axis =>
      ([-1, 1] as const).flatMap(sign => {
        const facing = normal[axis] * sign;
        if (facing <= 1e-8) return [];
        const other = [0, 1, 2].filter(n => n !== axis),
          centre = [0, 0, 0];
        centre[axis] = sign;
        const points = [
          [-1, -1],
          [1, -1],
          [1, 1],
          [-1, 1],
        ].map(pair => {
          const p = [...centre];
          other.forEach((n, i) => (p[n] = pair[i]));
          return [48 + dot(p, basis[0]) * 24, 45 - dot(p, basis[1]) * 24];
        });
        return [
          {
            face: `${sign > 0 ? '+' : '-'}${'XYZ'[axis]}` as CubeFace,
            axis,
            points,
            label: [48 + dot(centre, basis[0]) * 24, 45 - dot(centre, basis[1]) * 24],
            depth: facing,
          },
        ];
      }),
    )
    .sort((a, b) => a.depth - b.depth);
}
