import type {OpticalGraph} from './optical-graph-model.ts';

/** Disconnect one relationship without changing any component pose or card.
 * A shared parameter keeps its other targets and remains available if empty.
 * Commit the returned graph in one history transaction; clear edge selection in UI.
 */
export function removeGraphConnection(graph: OpticalGraph, id: string): OpticalGraph {
  if (!graph.connections.some(edge => edge.id === id)) return graph;
  return {
    ...graph,
    connections: graph.connections.filter(edge => edge.id !== id),
    ...(graph.parameters
      ? {
          parameters: graph.parameters.map(parameter => {
            const targets = parameter.targets.filter(
              target => !('connection' in target) || target.connection !== id,
            );
            return targets.length === parameter.targets.length ? parameter : {...parameter, targets};
          }),
        }
      : {}),
  };
}
