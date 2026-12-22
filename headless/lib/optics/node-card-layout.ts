import type {OpticalGraph, GraphNode} from './optical-graph-model.ts';
import {nodeWidth, nodeBodyHeight} from './node-presentation.ts';
export type CardRect = {x: number; y: number; width: number; height: number};
export function nodeCardRect(n: GraphNode): CardRect {
  return {
    x: n.position[0],
    y: n.position[1],
    width: nodeWidth(n),
    height: 82 + 24 * Math.max(1, n.ports.length) + nodeBodyHeight(n),
  };
}
export const cardsOverlap = (a: CardRect, b: CardRect, gap = 16) =>
  a.x < b.x + b.width + gap &&
  a.x + a.width + gap > b.x &&
  a.y < b.y + b.height + gap &&
  a.y + a.height + gap > b.y;
export function freeCardPosition(
  nodes: GraphNode[],
  position: [number, number],
  width = 320,
  height = 466,
): [number, number] {
  const occupied = nodes.map(nodeCardRect);
  for (let ring = 0; ring < 60; ring++)
    for (let row = -ring; row <= ring; row++)
      for (let col = -ring; col <= ring; col++) {
        if (Math.max(Math.abs(row), Math.abs(col)) !== ring) continue;
        const p: [number, number] = [position[0] + col * (width + 40), position[1] + row * (height + 40)];
        if (!occupied.some(r => cardsOverlap({x: p[0], y: p[1], width, height}, r))) return p;
      }
  return [Math.max(position[0], ...occupied.map(r => r.x + r.width)) + 40, position[1]];
}
/** Explicit diagram tidy keeps the first card in place and moves only overlaps. */
export function tidyNodeCards(g: OpticalGraph): OpticalGraph {
  const nodes: GraphNode[] = [];
  for (const n of g.nodes) {
    const r = nodeCardRect(n);
    nodes.push({...n, position: freeCardPosition(nodes, n.position, r.width, r.height)});
  }
  return {...g, nodes};
}
/** Labels never cover a card's controls. The fixed connection editor remains available. */
export function spacingLabelPosition(mid: number[], occupied: CardRect[]): CardRect | undefined {
  for (const dy of [0, -40, 40, -80, 80, -120, 120])
    for (const dx of [0, -90, 90]) {
      const r = {x: mid[0] - 80 + dx, y: mid[1] - 14 + dy, width: 160, height: 30};
      if (!occupied.some(n => cardsOverlap(r, n, 8))) return r;
    }
}
