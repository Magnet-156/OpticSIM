import type {Design} from './model.ts';
import type {OpticalGraph} from './optical-graph-model.ts';
import {applyConnection, measureGap, validateGraph} from './optical-connections.ts';
import {connectionKind, refreshPlacementMeasurements} from './placement-relations.ts';
import {applySharedParameter} from './shared-parameters.ts';

export type SpacingAlignmentAction = 'center' | 'surface' | 'orient';

/** Explicit, one-time port alignment. Keep the relationship's future follow and
 * rotation modes unchanged. As with applySharedParameter, the caller applies
 * reconcileSharedParameters(before, result) at its common commit boundary.
 */
export function alignSpacingReference(
  design: Design,
  graph: OpticalGraph,
  edgeId: string,
  action: SpacingAlignmentAction,
): Design {
  if (!['center', 'surface', 'orient'].includes(action))
    throw new Error('Choose center, surface, or orientation alignment.');
  validateGraph(design, graph);
  const edge = graph.connections.find(e => e.id === edgeId);
  if (!edge || connectionKind(edge) !== 'placement') throw new Error('Choose a placement relationship.');

  let next: Design = {...design, opticalGraph: graph};
  const shared =
    action === 'surface'
      ? graph.parameters?.find(p => p.targets.some(t => 'connection' in t && t.connection === edgeId))
      : undefined;
  // A shared spacing is an authored constraint: every bound gap must become
  // zero together before this one target is centered on its reference port.
  if (shared) next = applySharedParameter(next, graph, shared.id, 0);

  const currentGraph = next.opticalGraph!;
  const gapMm = action === 'surface' ? 0 : measureGap(next, currentGraph, edgeId).gapMm;
  const savedGraph: OpticalGraph = {
    ...currentGraph,
    connections: currentGraph.connections.map(e => (e.id === edgeId ? {...e, kind: 'placement', gapMm} : e)),
  };
  const movementGraph: OpticalGraph = {
    ...savedGraph,
    connections: savedGraph.connections.map(e =>
      e.id === edgeId ? {...e, alignment: action === 'orient' ? 'follow' : 'preserve'} : e,
    ),
  };
  // Existing engine enforces fixed nodes, one maintained owner, cycles, and
  // follower movement; its rotation works in the named port's world frame.
  const aligned = applyConnection(next, movementGraph, edgeId);
  return refreshPlacementMeasurements(aligned, savedGraph);
}
