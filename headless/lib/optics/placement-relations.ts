import type {Design} from './model.ts';
import type {GraphConnection, GraphEnd, OpticalGraph} from './optical-graph-model.ts';
import {
  applyConnection,
  measureGap,
  measureGaps,
  propagateFollowers,
  validateGraph,
} from './optical-connections.ts';
import {placeComponents} from './component-placement.ts';

// On integration, these two aliases disappear into the existing model types.
export type Relationship = GraphConnection & {kind?: 'path' | 'placement'};
export type RelationshipGraph = Omit<OpticalGraph, 'connections'> & {connections: Relationship[]};
export type PlacementMode = 'measure' | 'maintain';

/** Preserve the movement meaning of legacy untyped follow links. */
export const connectionKind = (edge: Relationship): 'path' | 'placement' =>
  edge.kind ?? (edge.follow ? 'placement' : 'path');
export const placementMode = (edge: Relationship): PlacementMode => (edge.follow ? 'maintain' : 'measure');

export function validateRelationships(design: Design, graph: RelationshipGraph) {
  for (const edge of graph.connections) {
    if (edge.kind !== undefined && edge.kind !== 'path' && edge.kind !== 'placement')
      throw new Error('Choose an optical path or placement relationship.');
    if (edge.kind === 'path' && edge.follow)
      throw new Error('Optical paths cannot control component placement.');
  }
  return validateGraph(design, graph);
}

function placementEdge(design: Design, graph: RelationshipGraph, id: string) {
  const checked = validateRelationships(design, graph),
    edge = graph.connections.find(e => e.id === id);
  if (!edge || connectionKind(edge) !== 'placement') throw new Error('Choose a placement relationship.');
  return {checked, edge};
}

/** Metadata migration only: retain ids, saved values, offsets, and source records. */
export function migrateRelationshipKinds(design: Design, graph: RelationshipGraph): RelationshipGraph {
  validateRelationships(design, graph);
  if (graph.connections.every(edge => edge.kind !== undefined)) return graph;
  return {
    ...graph,
    connections: graph.connections.map(edge => (edge.kind ? edge : {...edge, kind: connectionKind(edge)})),
  };
}

/** The user explicitly chooses named endpoints. Creating a link never moves objects. */
export function createPlacementRelationship(
  design: Design,
  graph: RelationshipGraph,
  from: GraphEnd,
  to: GraphEnd,
  id = crypto.randomUUID(),
): RelationshipGraph {
  if (from.node === to.node) throw new Error('Choose ports on different components.');
  const edge: Relationship = {
    id,
    kind: 'placement',
    from: {...from},
    to: {...to},
    gapMm: 0,
    alignment: 'preserve',
    follow: false,
  };
  const next = {...graph, connections: [...graph.connections, edge]};
  validateRelationships(design, next);
  const gapMm = measureGap(design, next, id).gapMm;
  return {...next, connections: next.connections.map(e => (e.id === id ? {...e, gapMm} : e))};
}

/** Changing mode adopts the current spacing. It does not apply or align anything. */
export function setPlacementMode(
  design: Design,
  graph: RelationshipGraph,
  id: string,
  mode: PlacementMode,
): Design {
  const {edge} = placementEdge(design, graph, id);
  if (mode !== 'measure' && mode !== 'maintain') throw new Error('Choose measure or maintain mode.');
  const gapMm = measureGap(design, graph, id).gapMm;
  const next = {
    ...graph,
    connections: graph.connections.map(e =>
      e.id === id ? {...edge, kind: 'placement' as const, follow: mode === 'maintain', gapMm} : e,
    ),
  };
  validateRelationships(design, next);
  return {...design, opticalGraph: next};
}

/** Refresh live measurements after the FINAL compensated pose, never before it.
 * Rebase named maintained links too only after an explicit independent/isolate edit.
 */
export function refreshPlacementMeasurements(
  design: Design,
  graph: RelationshipGraph,
  rebaseMaintainedIds: readonly string[] = [],
): Design {
  validateRelationships(design, graph);
  const rebase = new Set(rebaseMaintainedIds);
  let changed = false;
  const measurements = measureGaps(design, graph);
  const connections = graph.connections.map(edge => {
    if (connectionKind(edge) !== 'placement' || (edge.follow && !rebase.has(edge.id))) return edge;
    const gapMm = measurements.get(edge.id)!.gapMm;
    if (Object.is(gapMm, edge.gapMm)) return edge;
    changed = true;
    return {...edge, gapMm};
  });
  const next = changed ? {...graph, connections} : graph;
  return design.opticalGraph === next ? design : {...design, opticalGraph: next};
}

/** Numeric spacing changes move the target parallel to upstream Z while retaining
 * its actual transverse offset and orientation. Its downstream followers move too.
 * This is intentionally different from explicit axis alignment via applyConnection.
 */
export function applyPlacementValue(
  design: Design,
  graph: RelationshipGraph,
  id: string,
  gapMm: number,
): Design {
  if (!Number.isFinite(gapMm)) throw new Error('Use a finite placement gap.');
  const {checked, edge} = placementEdge(design, graph, id);
  if (edge.from.node === edge.to.node) throw new Error('A component cannot place itself.');
  const owner = checked.incoming.get(edge.to.node);
  if (owner && owner.id !== id) throw new Error('This component follows another placement relationship.');
  let ancestor = checked.incoming.get(edge.from.node);
  while (ancestor) {
    if (ancestor.from.node === edge.to.node)
      throw new Error('Placement conflicts with an upstream follower chain.');
    ancestor = checked.incoming.get(ancestor.from.node);
  }
  const measured = measureGap(design, graph, id),
    delta = gapMm - measured.gapMm;
  const target = {
    origin: measured.to.origin.map((value, i) => value + delta * measured.from.rotation[i][2]),
    rotation: measured.to.rotation,
  };
  const candidate = placeComponents(design, checked.nodes.get(edge.to.node)!.objects, measured.to, target);
  // Permit this explicitly authored child edit without changing its saved mode.
  const movementGraph = {
    ...graph,
    connections: graph.connections.map(e => (e.id === id ? {...e, follow: false} : e)),
  };
  const placed = propagateFollowers(design, candidate, movementGraph, [edge.to.node]);
  const next = {
    ...graph,
    connections: graph.connections.map(e => (e.id === id ? {...e, kind: 'placement' as const, gapMm} : e)),
  };
  return refreshPlacementMeasurements(placed, next);
}

/** Explicit axis alignment retains the existing engine semantics, and saves graph metadata. */
export function alignPlacementToAxis(design: Design, graph: RelationshipGraph, id: string): Design {
  placementEdge(design, graph, id);
  return refreshPlacementMeasurements(applyConnection(design, graph, id), graph);
}
