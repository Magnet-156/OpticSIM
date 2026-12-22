import type {OpticalGraph} from './optical-graph-model.ts';

/** Preserve a selected group when starting a drag, and keep the clicked node
 * last so the inspector and physical editor agree about the active component. */
export function graphPointerSelection(current: string[], hit: string[], additive = false): string[] {
  const prior = [...new Set(current)],
    clicked = [...new Set(hit)],
    chosen = new Set(clicked);
  if (!clicked.length) return prior;
  const allSelected = clicked.every(id => prior.includes(id)),
    others = prior.filter(id => !chosen.has(id));
  if (additive && allSelected) return others.length ? others : prior;
  if (additive || allSelected) return [...others, ...clicked];
  return clicked;
}
/** Convert selection in click order, never in node inventory order. */
export function graphNodesForObjects(graph: OpticalGraph, objects: number[]): string[] {
  const owners = new Map(graph.nodes.flatMap(node => node.objects.map(id => [id, node.id] as const)));
  return [...new Set(objects.flatMap(id => (owners.has(id) ? [owners.get(id)!] : [])))];
}
export function graphObjectsForNodes(graph: OpticalGraph, ids: string[]): number[] {
  const nodes = new Map(graph.nodes.map(n => [n.id, n]));
  return [...new Set(ids.flatMap(id => nodes.get(id)?.objects ?? []))];
}
