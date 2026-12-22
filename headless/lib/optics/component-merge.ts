import type {SharedTarget} from './node-presentation.ts';
import type {Design, NscComponent} from './model.ts';
import {validateComponents} from './component-parts.ts';
import {
  graphForDesign,
  type GraphNode,
  type GraphInternalConnection,
  type OpticalGraph,
} from './optical-graph-model.ts';
import {validateGraph} from './optical-connections.ts';

export type MergeComponentOptions = {
  name?: string;
  id?: string;
  nodeId?: string;
};
const unique = (prefix: string, used: Set<string>) => {
  let id = prefix,
    n = 2;
  while (used.has(id)) id = `${prefix}-${n++}`;
  used.add(id);
  return id;
};
/** Combine real objects into one rigid, selectable component. This operation only
 * changes component/diagram metadata: no optical records or poses are rewritten.
 * Complete existing components and graph nodes are expanded before combining.
 * Constituent snapshots preserve supplier data; internal connections are retained
 * as inactive local-port records. Undo restores the original independent parts. */
export function mergeComponents(d: Design, selectedObjectIds: number[], options: MergeComponentOptions = {}) {
  const objects = d.objects ?? [],
    inventory = new Set(objects.map(o => o.index));
  if (
    !Array.isArray(selectedObjectIds) ||
    selectedObjectIds.some(id => !Number.isSafeInteger(id) || !inventory.has(id))
  )
    throw new Error('Select existing optical objects to combine.');
  const selected = new Set(selectedObjectIds),
    parts = validateComponents(d),
    graph = graphForDesign(d);
  validateGraph(d, graph);
  let changed = true;
  while (changed) {
    changed = false;
    for (const owned of [...parts, ...graph.nodes])
      if (owned.objects.some(id => selected.has(id)))
        for (const id of owned.objects)
          if (!selected.has(id)) {
            selected.add(id);
            changed = true;
          }
  }
  const nodes = graph.nodes.filter(n => n.objects.some(id => selected.has(id)));
  if (nodes.length < 2) throw new Error('Select at least two independent lens or surface nodes to combine.');
  const selectedObjects = objects.filter(o => selected.has(o.index));
  if (selectedObjects.some(o => o.type === 'NSC_SR2A' || o.type === 'NSC_DETE'))
    throw new Error(
      'Combine lenses and optical surfaces only. Use an assembly to group sources or detectors.',
    );
  if (new Set(nodes.map(n => !!n.fixed)).size > 1)
    throw new Error('Choose the same fixed-position setting for every selected component before combining.');
  const selectedNodes = new Set(nodes.map(n => n.id)),
    assemblyOf = new Map(graph.assemblies.flatMap(a => a.nodes.map(id => [id, a.id] as const)));
  if (new Set(nodes.map(n => assemblyOf.get(n.id) ?? null)).size > 1)
    throw new Error('Ungroup components from different assemblies before combining them.');
  const name = (options.name ?? 'Combined lens').trim();
  if (!name || /[\r\n\0]/.test(name)) throw new Error('Use a nonempty, single-line component name.');
  const partIds = new Set(parts.map(p => p.id)),
    nodeIds = new Set(graph.nodes.map(n => n.id));
  const requested = (value: string | undefined, used: Set<string>, prefix: string) => {
    if (value !== undefined) {
      if (typeof value !== 'string' || !value || used.has(value))
        throw new Error('The combined component needs a new unique identity.');
      used.add(value);
      return value;
    }
    return unique(prefix, used);
  };
  const id = requested(options.id, partIds, 'combined-lens'),
    nodeId = requested(options.nodeId, nodeIds, `part-${id}`),
    mergedObjectIds = selectedObjects.map(o => o.index),
    anchor = nodes[0].anchor;
  // Keep the selected anchor first even if a constituent stores a non-index order.
  const owned = [anchor, ...mergedObjectIds.filter(id => id !== anchor)],
    childIds = new Set<string>();
  const existing = parts.filter(p => p.objects.some(id => selected.has(id))),
    covered = new Set(existing.flatMap(p => p.objects));
  const constituents = existing.map(part => {
    childIds.add(part.id);
    return structuredClone(part);
  });
  for (const o of selectedObjects)
    if (!covered.has(o.index))
      constituents.push({
        id: unique(`object-${o.index}`, childIds),
        name: o.comment || `Object ${o.index}`,
        objects: [o.index],
      });
  const component: NscComponent = {id, name, objects: owned, constituents};
  const portIds = new Map<string, Map<string, string>>(),
    ports: GraphNode['ports'] = [],
    internalConnections: GraphInternalConnection[] = [],
    internalIds = new Set<string>();
  nodes.forEach((node, i) => {
    const map = new Map<string, string>();
    portIds.set(node.id, map);
    node.ports.forEach((p, j) => {
      const id = `p${i + 1}-${j + 1}`;
      map.set(p.id, id);
      ports.push({...structuredClone(p), id});
    });
  });
  const local = (node: string, port: string) => {
    const id = portIds.get(node)?.get(port);
    if (!id) throw new Error('Missing port while combining optical components.');
    return id;
  };
  for (const node of nodes)
    for (const edge of node.internalConnections ?? [])
      internalConnections.push({
        ...structuredClone(edge),
        id: unique(edge.id, internalIds),
        fromPort: local(node.id, edge.fromPort),
        toPort: local(node.id, edge.toPort),
      });
  const connections = graph.connections.flatMap(edge => {
    const from = selectedNodes.has(edge.from.node),
      to = selectedNodes.has(edge.to.node);
    if (from && to) {
      const {from: oldFrom, to: oldTo, ...record} = structuredClone(edge);
      internalConnections.push({
        ...record,
        id: unique(edge.id, internalIds),
        fromPort: local(oldFrom.node, oldFrom.port),
        toPort: local(oldTo.node, oldTo.port),
      });
      return [];
    }
    if (!from && !to) return [edge];
    return [
      {
        ...edge,
        from: from ? {node: nodeId, port: local(edge.from.node, edge.from.port)} : edge.from,
        to: to ? {node: nodeId, port: local(edge.to.node, edge.to.port)} : edge.to,
      },
    ];
  });
  const node: GraphNode = {
    id: nodeId,
    name,
    objects: owned,
    anchor,
    position: [...nodes[0].position],
    kind: 'compound',
    fixed: !!nodes[0].fixed,
    ports,
    ...(internalConnections.length ? {internalConnections} : {}),
  };
  const removedAssemblyIds: string[] = [];
  const assemblies = graph.assemblies.flatMap(assembly => {
    if (!assembly.nodes.some(id => selectedNodes.has(id))) return [assembly];
    const members = assembly.nodes.filter(id => !selectedNodes.has(id));
    if (!members.length) {
      removedAssemblyIds.push(assembly.id);
      return [];
    }
    return [{...assembly, nodes: [...members, nodeId]}];
  });
  const first = graph.nodes.findIndex(n => selectedNodes.has(n.id)),
    kept = graph.nodes.filter(n => !selectedNodes.has(n.id));
  kept.splice(first, 0, node);
  const opticalGraph: OpticalGraph = {
    ...graph,
    nodes: kept,
    connections,
    assemblies: assemblies.map(a => ({...a, exposed: a.exposed?.filter(e => !selectedNodes.has(e.node))})),
    parameters: graph.parameters?.map(p => ({
      ...p,
      targets: p.targets.flatMap<SharedTarget>(t => {
        if ('connection' in t) return connections.some(e => e.id === t.connection) ? [t] : [];
        if (!selectedNodes.has(t.node)) return [t];
        // Internal prescription fields retain the same object; world-pose controls
        // lose their independent meaning when components become a rigid assembly.
        return t.field.startsWith('object:') ? [{...t, node: nodeId}] : [];
      }),
    })),
  };
  const design: Design = {
    ...d,
    nscComponents: [...parts.filter(p => !p.objects.some(id => selected.has(id))), component],
    opticalGraph,
  };
  if (!graph.parameters) delete opticalGraph.parameters;
  for (const a of opticalGraph.assemblies) if (!a.exposed) delete a.exposed;
  validateComponents(design);
  validateGraph(design, opticalGraph);
  return {
    design,
    component,
    nodeId,
    mergedObjectIds,
    removedNodeIds: nodes.map(n => n.id),
    removedAssemblyIds,
    internalConnections,
  };
}
