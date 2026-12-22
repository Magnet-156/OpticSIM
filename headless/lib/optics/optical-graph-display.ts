import type {GraphEnd} from './optical-graph-model.ts';
export {graphPortSides as diagramPortSides} from './optical-graph-layout.ts';

export type DiagramProjection = 'XY' | 'XZ' | 'YZ';
export type PortSide = 'left' | 'right' | 'top' | 'bottom';
export const sideVector: Record<PortSide, [number, number]> = {
  left: [-1, 0],
  right: [1, 0],
  top: [0, -1],
  bottom: [0, 1],
};
export const endKey = (end: GraphEnd) => JSON.stringify([end.node, end.port]);
/** Both handles leave their own card. Reverse propagation is never forced rightwards. */
export function diagramEdgePath(
  a: number[],
  b: number[],
  from: PortSide,
  to: PortSide,
  obstacles: {x: number; y: number; width: number; height: number}[] = [],
) {
  // A source and a direction-selective return monitor share the same physical
  // axis in a Michelson. Keep the outgoing link visible around the monitor card.
  const sign = from === 'right' && to === 'left' ? 1 : from === 'left' && to === 'right' ? -1 : 0;
  if (sign && sign * (b[0] - a[0]) > 0) {
    const blocked = obstacles.filter(
      r =>
        Math.min(sign * r.x, sign * (r.x + r.width)) > sign * a[0] &&
        Math.max(sign * r.x, sign * (r.x + r.width)) < sign * b[0] &&
        r.y < Math.max(a[1], b[1]) + 8 &&
        r.y + r.height > Math.min(a[1], b[1]) - 8,
    );
    if (blocked.length) {
      const first = Math.min(...blocked.map(r => Math.min(sign * r.x, sign * (r.x + r.width)))),
        last = Math.max(...blocked.map(r => Math.max(sign * r.x, sign * (r.x + r.width)))),
        exit = a[0] + sign * Math.min(24, (first - sign * a[0]) / 2),
        entry = b[0] - sign * Math.min(24, (sign * b[0] - last) / 2),
        lane = Math.min(a[1], b[1], ...blocked.map(r => r.y)) - 32;
      return `M${a} C${exit},${a[1]} ${exit},${a[1]} ${exit},${a[1] - 12} L${exit},${lane + 12} Q${exit},${lane} ${exit + 12 * sign},${lane} L${entry - 12 * sign},${lane} Q${entry},${lane} ${entry},${lane + 12} L${entry},${b[1] - 12} Q${entry},${b[1]} ${b}`;
    }
  }
  const va = sideVector[from],
    vb = sideVector[to];
  const bend = Math.max(38, Math.min(220, Math.hypot(b[0] - a[0], b[1] - a[1]) * 0.38));
  return `M${a} C${a[0] + va[0] * bend},${a[1] + va[1] * bend} ${b[0] + vb[0] * bend},${b[1] + vb[1] * bend} ${b}`;
}
