import type {Design} from './model.ts';
import {exampleNscDesign} from './nsc-edit.ts';
import {initializeImportedConnections} from './import-connections.ts';
import {createPlacementRelationship} from './placement-relations.ts';
/** Deliberately authored demo: explicit paths and editable measured spacings.
 * Only diagram metadata changes; the optical prescription remains untouched. */
export function starterSystem(): Design {
  const design = initializeImportedConnections(exampleNscDesign());
  let graph = {
    ...design.opticalGraph!,
    connections: design.opticalGraph!.connections.map(({inference: _inference, ...edge}) => edge),
  };
  const paths = graph.connections;
  for (const edge of paths)
    graph = createPlacementRelationship(design, graph, edge.from, edge.to, `demo-spacing-${edge.id}`);
  const detector = graph.nodes.find(n => n.objects.includes(3))!;
  return {
    ...design,
    opticalGraph: graph,
    opticalAnalysis: {
      version: 1,
      cards: [
        {
          id: 'demo-detector-profile',
          kind: 'detector-profile',
          title: 'Detector profile',
          detectorObject: 3,
          profile: {mode: 'horizontal', method: 'rms'},
          x: detector.position[0] + 400,
          y: detector.position[1],
        },
      ],
    },
  };
}
