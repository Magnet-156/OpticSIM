import type {Design} from './model.ts';
import type {GraphPort, GraphNode, GraphEnd, OpticalGraph} from './optical-graph-model.ts';
import {validateGraph} from './optical-connections.ts';
import {connectionKind} from './placement-relations.ts';
export type BuildPort = GraphPort & {placementOnly?: boolean; face?: number};
export type BuildGraph = Omit<OpticalGraph, 'nodes'> & {
  nodes: (Omit<GraphNode, 'ports'> & {ports: BuildPort[]})[];
};
const identity = () => [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];
const isIdentity = (r: number[][]) => r.every((row, i) => row.every((v, j) => v === (i === j ? 1 : 0)));

/** Idempotent additive metadata migration. Never convert an existing optical
 * port, change detector absorption, create an edge, or alter physical records. */
export function ensureDetectorPlacementOutputs(d: Design, g: BuildGraph): BuildGraph {
  const objects = new Map(d.objects!.map(o => [o.index, o]));
  // Normal drag frames reuse the saved graph; do not revalidate every physical
  // frame merely to discover that its detector references already exist.
  if (
    !g.nodes.some(
      n =>
        n.kind !== 'fiber-bundle' &&
        n.objects.some(
          id =>
            objects.get(id)?.type === 'NSC_DETE' &&
            !n.ports.some(
              p =>
                p.object === id &&
                p.direction === 'output' &&
                p.placementOnly &&
                p.reference === 'origin' &&
                isIdentity(p.rotation),
            ),
        ),
    )
  )
    return g;
  validateGraph(d, g);
  let changed = false;
  const nodes = g.nodes.map(node => {
    if (node.kind === 'fiber-bundle') return node;
    const detectors = node.objects.filter(id => objects.get(id)?.type === 'NSC_DETE');
    if (!detectors.length) return node;
    const ports = [...node.ports],
      ids = new Set(ports.map(p => p.id));
    for (const object of detectors) {
      if (
        ports.some(
          p =>
            p.object === object &&
            p.direction === 'output' &&
            p.placementOnly &&
            p.reference === 'origin' &&
            isIdentity(p.rotation),
        )
      )
        continue;
      const base = detectors.length === 1 ? 'placement-out' : `placement-out-${object}`;
      let id = base,
        index = 2;
      while (ids.has(id)) id = `${base}-${index++}`;
      ids.add(id);
      ports.push({
        id,
        name: detectors.length === 1 ? 'Detector plane reference' : `Detector ${object} plane reference`,
        object,
        pointMm: [0, 0, 0],
        rotation: identity(),
        direction: 'output',
        reference: 'origin',
        placementOnly: true,
      });
    }
    if (ports.length === node.ports.length) return node;
    changed = true;
    return {...node, ports};
  });
  return changed ? {...g, nodes} : g;
}

/** Existing opaque geometry hashes never supply a face number. Support only an
 * explicit face field or an unambiguous `face:3` / `face-3` / `face_3` ID token. */
export function explicitPortFace(p: BuildPort): number | undefined {
  if (Number.isSafeInteger(p.face) && p.face! >= 0) return p.face;
  const match = p.id.match(/(?:^|[:_-])face[:_-](\d+)(?=$|[:_-])/);
  return match && Number.isSafeInteger(Number(match[1])) ? Number(match[1]) : undefined;
}
const generatedNames = new Set([
  'Front vertex',
  'Rear vertex',
  'Object origin',
  'Nominal output',
  'Face input',
  'Front entrance',
  'Rear entrance',
  'Reflected axis',
  'Facet reflection',
  'Prism exit',
  'Detector plane reference',
]);

/** Mode-specific presentation only; preserve saved names and named custom ports. */
export function buildPortLabel(d: Design, node: GraphNode, p: BuildPort, mode: 'path' | 'placement'): string {
  const object = d.objects?.find(o => o.index === p.object),
    face = explicitPortFace(p);
  if (!generatedNames.has(p.name) && !/^Detector \d+ plane reference$/.test(p.name)) return p.name;
  if (p.placementOnly) return p.name;
  const suffix = p.direction === 'input' ? 'in' : 'out';
  if (mode === 'path') {
    if (p.name === 'Reflected axis' || p.name === 'Facet reflection')
      return face === undefined ? 'Reflected direction' : `Face ${face} · reflection`;
    if (object?.type === 'NSC_SR2A') return 'Light output';
    if (object?.type === 'NSC_DETE') return 'Detector input';
    if (face !== undefined) return `Face ${face} · light ${suffix}`;
    if (p.reference === 'front' || p.reference === 'rear')
      return `${p.reference === 'front' ? 'Front' : 'Rear'} · light ${suffix}`;
    if (p.name === 'Prism exit') return 'Exit direction';
    return object?.type === 'NSC_NULL' ? `Route ${suffix}` : `Light ${suffix}`;
  }
  if (object?.type === 'NSC_DETE') return 'Detector plane';
  if (object?.type === 'NSC_SR2A') return 'Source plane';
  if (face !== undefined) return `Face ${face} reference`;
  if (p.name === 'Reflected axis' || p.name === 'Facet reflection') return 'Reflection point';
  if (p.reference === 'front') return 'Front surface';
  if (p.reference === 'rear') return 'Rear surface';
  if (p.name === 'Prism exit') return 'Exit point';
  if (p.name === 'Face input') return 'Entry point';
  return object?.type === 'NSC_NULL' ? 'Reference origin' : 'Object origin';
}

export type PortConnectionCheck = {ok: true} | {ok: false; reason: string};
/** Port compatibility only. Placement ownership/cycles/fixed-pose checks stay in
 * the existing placement operation when the user applies an actual movement. */
export function canConnectPorts(
  g: BuildGraph,
  from: GraphEnd,
  to: GraphEnd,
  kind: 'path' | 'placement',
): PortConnectionCheck {
  const source = g.nodes.find(n => n.id === from.node)?.ports.find(p => p.id === from.port),
    target = g.nodes.find(n => n.id === to.node)?.ports.find(p => p.id === to.port);
  if (kind !== 'path' && kind !== 'placement') return {ok: false, reason: 'Choose light path or spacing.'};
  if (!source || !target) return {ok: false, reason: 'Choose two existing ports.'};
  if (from.node === to.node) return {ok: false, reason: 'Choose ports on different components.'};
  if (source.direction !== 'output' || target.direction !== 'input')
    return {ok: false, reason: 'Start at a reference/output port and finish at a target/input port.'};
  if (kind === 'path' && (source.placementOnly || target.placementOnly))
    return {ok: false, reason: 'This is a positioning reference. Choose spacing to connect it.'};
  return {ok: true};
}

/** Prototype of the exact capability guard to integrate into validateGraph. */
export function validateNodeBuildGraph(d: Design, g: BuildGraph) {
  validateGraph(d, g);
  for (const n of g.nodes)
    for (const p of n.ports) {
      if (p.placementOnly !== undefined && typeof p.placementOnly !== 'boolean')
        throw new Error('Invalid positioning-port metadata.');
      if (p.face !== undefined && (!Number.isSafeInteger(p.face) || p.face < 0))
        throw new Error('Invalid explicit port face.');
    }
  for (const e of g.connections) {
    const result = canConnectPorts(g, e.from, e.to, connectionKind(e));
    if (!result.ok) throw new Error(result.reason);
  }
  for (const n of g.nodes)
    for (const e of n.internalConnections ?? []) {
      if ((e.kind ?? (e.follow ? 'placement' : 'path')) !== 'path') continue;
      if (n.ports.some(p => p.placementOnly && (p.id === e.fromPort || p.id === e.toPort)))
        throw new Error('Internal light paths cannot use positioning-only ports.');
    }
}
