import {remapFieldId, remapNodePresentation} from './node-presentation.ts';
import type {Design} from './model.ts';
import {graphId, type OpticalGraph} from './optical-graph-model.ts';
import {validateGraph} from './optical-connections.ts';
import {duplicateObjects} from './component-duplicate.ts';
export function groupGraph(g: OpticalGraph, ids: string[], name = 'Optical arm'): OpticalGraph {
  const chosen = new Set(ids);
  if (chosen.size < 2) throw new Error('Select at least two components to group.');
  if (g.assemblies.some(a => a.nodes.some(id => chosen.has(id))))
    throw new Error('Ungroup existing assemblies before regrouping these components.');
  const nodes = g.nodes.filter(n => chosen.has(n.id));
  if (nodes.length !== chosen.size) throw new Error('Choose existing nodes.');
  return {
    ...g,
    assemblies: [
      ...g.assemblies,
      {
        id: graphId(),
        name,
        nodes: [...chosen],
        collapsed: false,
        position: [
          Math.min(...nodes.map(n => n.position[0])) - 20,
          Math.min(...nodes.map(n => n.position[1])) - 45,
        ],
      },
    ],
  };
}
export function duplicateGraph(d: Design, g: OpticalGraph, ids: string[], offsetMm: number[]) {
  validateGraph(d, g);
  const chosen = new Set(ids),
    originals = g.nodes.filter(n => chosen.has(n.id));
  if (!originals.length || originals.length !== chosen.size)
    throw new Error('Select existing components to duplicate.');
  const copy = duplicateObjects(
      d,
      originals.flatMap(n => n.objects),
      offsetMm,
    ),
    nodeIds = new Map(originals.map(n => [n.id, graphId()]));
  const nodes = originals.map(n => ({
    ...structuredClone(n),
    id: nodeIds.get(n.id)!,
    name: n.name + ' copy',
    fixed: false,
    ...(n.ui ? {ui: remapNodePresentation(n.ui, copy.indexMap)} : {}),
    objects: n.objects.map(id => copy.indexMap.get(id)!),
    anchor: copy.indexMap.get(n.anchor)!,
    position: [n.position[0] + 40, n.position[1] + 250] as [number, number],
    ports: n.ports.map(p => ({
      ...structuredClone(p),
      object: copy.indexMap.get(p.object)!,
    })),
  }));
  const edgeIds = new Map(
    g.connections.filter(e => chosen.has(e.from.node) && chosen.has(e.to.node)).map(e => [e.id, graphId()]),
  );
  const connections = g.connections
    .filter(e => chosen.has(e.from.node) && chosen.has(e.to.node))
    .map(e => ({
      ...structuredClone(e),
      id: edgeIds.get(e.id)!,
      from: {...e.from, node: nodeIds.get(e.from.node)!},
      to: {...e.to, node: nodeIds.get(e.to.node)!},
    }));
  const assemblies = g.assemblies
    .filter(a => a.nodes.every(id => chosen.has(id)))
    .map(a => ({
      ...structuredClone(a),
      id: graphId(),
      name: a.name + ' copy',
      nodes: a.nodes.map(id => nodeIds.get(id)!),
      ...(a.exposed
        ? {
            exposed: a.exposed.map(e => ({
              node: nodeIds.get(e.node)!,
              field: remapFieldId(e.field, copy.indexMap),
            })),
          }
        : {}),
      position: [a.position[0] + 40, a.position[1] + 250] as [number, number],
    }));
  const graph: OpticalGraph = {
    ...g,
    nodes: [...g.nodes, ...nodes],
    connections: [...g.connections, ...connections],
    assemblies: [...g.assemblies, ...assemblies],
    ...(g.parameters
      ? {
          parameters: [
            ...g.parameters,
            ...g.parameters
              .filter(
                p =>
                  p.targets.length &&
                  p.targets.every(t => ('node' in t ? nodeIds.has(t.node) : edgeIds.has(t.connection))),
              )
              .map(p => ({
                ...structuredClone(p),
                id: graphId(),
                name: p.name + ' copy',
                value:
                  p.value +
                  (/^world\.[xyz]$/.test(p.compatibility)
                    ? offsetMm['xyz'.indexOf(p.compatibility.slice(-1))]
                    : 0),
                position: [p.position[0] + 40, p.position[1] + 250] as [number, number],
                targets: p.targets.map(t =>
                  'node' in t
                    ? {node: nodeIds.get(t.node)!, field: remapFieldId(t.field, copy.indexMap)}
                    : {connection: edgeIds.get(t.connection)!},
                ),
              })),
          ],
        }
      : {}),
  };
  const design = {...copy.design, opticalGraph: graph};
  validateGraph(design, graph);
  return {design, nodeIds: [...nodeIds.values()], objectIds: copy.newIds};
}
