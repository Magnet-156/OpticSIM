import {ensureCoherentMichelsonGraph} from './coherent-graph.ts';
import {ensureDetectorPlacementOutputs} from './node-build-ports.ts';
import {freeCardPosition, nodeCardRect} from './node-card-layout.ts';
import {remapNodePresentation, remapSharedParameters} from './node-presentation.ts';
import type {Design} from './model.ts';
import {componentParts} from './component-parts.ts';
export type GraphPort = {
  placementOnly?: boolean;
  face?: number;
  inference?: {method: 'geometry-v1'; evidence: string};
  id: string;
  name: string;
  object: number;
  pointMm: [number, number, number];
  rotation: number[][];
  direction: 'input' | 'output';
  reference?: 'origin' | 'front' | 'rear' | 'custom';
};
export type GraphNode = {
  ui?: import('./node-presentation.ts').NodePresentation;
  id: string;
  name: string;
  objects: number[];
  anchor: number;
  position: [number, number];
  kind?: string;
  fixed?: boolean;
  ports: GraphPort[];
  /** Retained provenance only; these do not constrain movement within the rigid component. */
  internalConnections?: GraphInternalConnection[];
};
export type GraphEnd = {node: string; port: string};
export type GraphConnection = {
  kind?: 'path' | 'placement';
  inference?: {method: 'geometry-v1'; evidence: string};
  id: string;
  from: GraphEnd;
  to: GraphEnd;
  gapMm: number;
  alignment: 'follow' | 'preserve';
  follow: boolean;
};
export type GraphInternalConnection = Omit<GraphConnection, 'from' | 'to'> & {
  fromPort: string;
  toPort: string;
};
export type GraphAssembly = {
  exposed?: {node: string; field: string}[];
  id: string;
  name: string;
  nodes: string[];
  collapsed: boolean;
  position: [number, number];
};
export type OpticalGraph = {
  coherentTopology?: 'michelson-v1';
  parameters?: import('./node-presentation.ts').SharedParameter[];
  version: 1;
  layoutProjection?: 'XY' | 'XZ' | 'YZ';
  nodes: GraphNode[];
  connections: GraphConnection[];
  assemblies: GraphAssembly[];
};
export const graphId = () => crypto.randomUUID();
/** A combined lens exposes boundary ports; its internal ports stay editable. */
export function boundaryPorts(g: OpticalGraph, n: GraphNode): GraphPort[] {
  const internal = new Set((n.internalConnections ?? []).flatMap(e => [e.fromPort, e.toPort]));
  return n.ports.filter(
    p =>
      !internal.has(p.id) ||
      g.connections.some(
        e => (e.from.node === n.id && e.from.port === p.id) || (e.to.node === n.id && e.to.port === p.id),
      ),
  );
}
const identity = () => [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];
/** A diagram representation only: never follows coordinate parents or edits records. */
export function graphForDesign(d: Design): OpticalGraph {
  const saved =
    d.opticalGraph ??
    ({
      version: 1,
      nodes: [],
      connections: [],
      assemblies: [],
    } as OpticalGraph);
  const owned = new Set(saved.nodes.flatMap(n => n.objects)),
    usedIds = new Set(saved.nodes.map(n => n.id));
  const added = componentParts(d)
    .filter(p => !p.objects.some(id => owned.has(id)))
    .map((part, i): GraphNode => {
      const first = d.objects!.find(o => o.index === part.anchor)!,
        last = part.objects.at(-1)!,
        kind = part.fiberBundle
          ? 'fiber-bundle'
          : first.type === 'NSC_SR2A'
            ? 'source'
            : first.type === 'NSC_DETE'
              ? 'detector'
              : first.raw.some(s => /^\s*NSOP\b.*\bMIRROR\s*$/.test(s))
                ? 'mirror'
                : part.objects.length > 1
                  ? 'compound'
                  : 'component';
      const port = (
        id: string,
        object: number,
        direction: 'input' | 'output',
        requested: 'front' | 'rear',
      ): GraphPort => {
        const o = d.objects!.find(o => o.index === object)!,
          thickness: Record<string, number> = {
            NSC_SLEN: 5,
            NSC_EVAS: 2,
            NSC_GRIN9: 2,
            NSC_CYLENS: 3,
            NSC_CBLK: 2,
            NSC_RBLK: 3,
          },
          supported =
            thickness[o.type] &&
            Number(
              (o.parameters.find(p => Number(p.index) === thickness[o.type])?.value ?? '').replace(
                /[dD]/g,
                'e',
              ),
            ) > 0;
        const reference = supported ? requested : 'origin';
        return {
          id,
          name:
            reference === 'front' ? 'Front vertex' : reference === 'rear' ? 'Rear vertex' : 'Object origin',
          object,
          pointMm: [0, 0, 0],
          rotation: identity(),
          direction,
          reference,
        };
      };
      const at = saved.nodes.length + i;
      let id = `part-${part.id}`,
        suffix = 2;
      while (usedIds.has(id)) id = `part-${part.id}-${suffix++}`;
      usedIds.add(id);
      return {
        id,
        name: part.name,
        objects: part.objects,
        anchor: part.anchor,
        kind,
        position: [60 + (at % 4) * 260, 70 + Math.floor(at / 4) * 200],
        ports: part.fiberBundle
          ? [
              {
                id: 'bundle-in',
                name: 'Collected light',
                object: part.anchor,
                pointMm: [0, 0, 0],
                rotation: [
                  [1, 0, 0],
                  [0, -1, 0],
                  [0, 0, -1],
                ],
                direction: 'input',
                reference: 'origin',
              },
              {
                id: 'bundle-out',
                name: 'Emitted light',
                object: part.anchor,
                pointMm: [0, 0, 0],
                rotation: identity(),
                direction: 'output',
                reference: 'origin',
              },
              {
                id: 'bundle-reference',
                name: 'Bundle face reference',
                object: part.anchor,
                pointMm: [0, 0, 0],
                rotation: identity(),
                direction: 'output',
                reference: 'origin',
                placementOnly: true,
              },
            ]
          : [
              ...(kind === 'source' ? [] : [port('in', part.anchor, 'input', 'front')]),
              ...(kind === 'detector' ? [] : [port('out', last, 'output', 'rear')]),
            ],
      };
    });
  if (!added.length) return ensureCoherentMichelsonGraph(d, ensureDetectorPlacementOutputs(d, saved));
  const nodes = [...saved.nodes];
  for (const n of added) {
    const rect = nodeCardRect(n);
    nodes.push({...n, position: freeCardPosition(nodes, n.position, rect.width, rect.height)});
  }
  return ensureCoherentMichelsonGraph(d, ensureDetectorPlacementOutputs(d, {...saved, nodes}));
}
export function remapGraph(g: OpticalGraph | undefined, map: Map<number, number>): OpticalGraph | undefined {
  if (!g) return undefined;
  const nodes = g.nodes
      .filter(n => n.objects.every(id => map.has(id)))
      .map(n => ({
        ...n,
        objects: n.objects.map(id => map.get(id)!),
        anchor: map.get(n.anchor)!,
        ...(n.ui ? {ui: remapNodePresentation(n.ui, map)} : {}),
        ports: n.ports.map(p => ({...p, object: map.get(p.object)!})),
      })),
    ids = new Set(nodes.map(n => n.id));
  const remapped: OpticalGraph = {
    ...g,
    nodes,
    connections: g.connections.filter(e => ids.has(e.from.node) && ids.has(e.to.node)),
    assemblies: g.assemblies
      .map(a => ({...a, nodes: a.nodes.filter(id => ids.has(id))}))
      .filter(a => a.nodes.length),
  };
  if (g.parameters) remapped.parameters = remapSharedParameters(remapped, map);
  remapped.assemblies = remapped.assemblies.map(a =>
    a.exposed
      ? {
          ...a,
          exposed: a.exposed
            .filter(e => ids.has(e.node))
            .map(e => ({...e, field: remapNodePresentation({pins: [e.field]}, map)!.pins![0]})),
        }
      : a,
  );
  return remapped;
}
