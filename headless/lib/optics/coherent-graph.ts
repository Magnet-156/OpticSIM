import type {Design} from './model.ts';
import type {OpticalGraph, GraphNode, GraphPort} from './optical-graph-model.ts';
import {componentFrames} from './component-placement.ts';
import {validateCoherentSettings} from './coherent-model.ts';
import {validateGraph, measureGaps} from './optical-connections.ts';
import {layoutGraphByPosition} from './optical-graph-layout.ts';
import {nodeCardRect, freeCardPosition} from './node-card-layout.ts';

type CoherentGraph = OpticalGraph & {coherentTopology?: 'michelson-v1'};
const dot = (a: number[], b: number[]) => a.reduce((s, v, i) => s + v * b[i], 0);
const cross = (a: number[], b: number[]) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const unit = (a: number[]) => {
  const n = Math.hypot(...a);
  if (!Number.isFinite(n) || n < 1e-12) throw new Error('Invalid coherent diagram direction.');
  return a.map(v => v / n);
};
const negate = (a: number[]) => a.map(v => -v);
const reflect = (a: number[], n: number[]) => unit(a.map((v, i) => v - 2 * dot(a, n) * n[i]));
const I = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];
const identity = (r: number[][]) => r.every((row, i) => row.every((v, j) => v === I[i][j]));
const generic = (p: GraphPort) =>
  ['in', 'out'].includes(p.id) &&
  ['Front vertex', 'Rear vertex', 'Object origin'].includes(p.name) &&
  p.pointMm.every(v => v === 0) &&
  identity(p.rotation) &&
  !p.inference &&
  p.face === undefined;

/** Recognize precisely the old generated zero-edge grid, never an arbitrary saved arrangement.
 * Replay original placement BEFORE automatic detector positioning-output addition. */
export function legacyCoherentGrid(g: OpticalGraph): boolean {
  if (g.connections.length || g.assemblies.length || g.parameters?.length || g.layoutProjection) return false;
  const placed: GraphNode[] = [];
  for (const [index, n] of g.nodes.entries()) {
    if (
      n.ui ||
      n.internalConnections?.length ||
      n.objects.length !== 1 ||
      n.id !== `part-object-${n.anchor}` ||
      n.ports.some(p => !generic(p) && !p.placementOnly)
    )
      return false;
    const plain = {...n, ports: n.ports.filter(p => !p.placementOnly)},
      r = nodeCardRect(plain),
      position: [number, number] = [60 + (index % 4) * 260, 70 + Math.floor(index / 4) * 200],
      expected = freeCardPosition(placed, position, r.width, r.height);
    if (expected.some((v, i) => v !== n.position[i])) return false;
    placed.push({...plain, position: expected});
  }
  return true;
}

/** Complete ONLY a missing/unconnected coherent diagram. Connected user graphs and
 * already-migrated graphs (even after deliberate edge deletion) stay authoritative.
 * Call after generic graph construction + detector-placement-output normalization.
 * Runtime imports do not call graphForDesign; all circular graph/layout imports are lazy functions. */
export function ensureCoherentMichelsonGraph(
  d: Design,
  g: CoherentGraph,
  options: {arrange?: boolean} = {},
): CoherentGraph {
  if (!d.coherent || g.coherentTopology === 'michelson-v1' || g.connections.length) return g;
  try {
    validateCoherentSettings(d.coherent);
  } catch {
    return g;
  }
  const c = d.coherent,
    frames = componentFrames(d),
    objects = new Map(d.objects?.map(o => [o.index, o])),
    roles = [c.source, c.splitter, ...c.mirrors, ...c.detectors];
  const owner = new Map<number, GraphNode>();
  for (const n of g.nodes) for (const id of n.objects) owner.set(id, n);
  if (
    roles.some(id => !owner.has(id) || !frames.has(id)) ||
    new Set(roles.map(id => owner.get(id)!.id)).size !== roles.length
  )
    return g;
  if (
    objects.get(c.source)?.type !== 'NSC_SR2A' ||
    [c.splitter, ...c.mirrors].some(id => objects.get(id)?.type !== 'NSC_RBLK') ||
    c.detectors.some(id => objects.get(id)?.type !== 'NSC_DETE')
  )
    return g;
  const axis = (id: number) => frames.get(id)!.rotation.map(r => r[2]),
    incoming = axis(c.source),
    armA = incoming,
    armB = reflect(incoming, axis(c.splitter)),
    returnA = reflect(armA, axis(c.mirrors[0])),
    returnB = reflect(armB, axis(c.mirrors[1]));
  const sourceOutput = negate(armA),
    sideOutput = negate(armB),
    add = new Map<number, GraphPort[]>();
  const port = (
    object: number,
    id: string,
    name: string,
    direction: 'input' | 'output',
    worldZ: number[],
  ) => {
    const z = unit(worldZ),
      up = Math.abs(z[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0],
      x = unit(cross(up, z)),
      y = cross(z, x),
      world = [0, 1, 2].map(i => [x[i], y[i], z[i]]),
      R = frames.get(object)!.rotation;
    // Rlocal=Robject^T Rdesired: world port propagation z is exactly worldZ.
    const rotation = [0, 1, 2].map(i =>
      [0, 1, 2].map(j => R.reduce((s, row, k) => s + row[i] * world[k][j], 0)),
    );
    const value: GraphPort = {
      id: `coherent-${id}`,
      name,
      object,
      direction,
      reference: 'custom',
      pointMm: [0, 0, 0],
      rotation,
    };
    add.set(object, [...(add.get(object) ?? []), value]);
    return {node: owner.get(object)!.id, port: value.id};
  };
  const source = port(c.source, 'source-out', 'Coherent light', 'output', incoming),
    splitIn = port(c.splitter, 'source-in', 'Source input', 'input', incoming);
  const aOut = port(c.splitter, 'arm-a-out', 'To mirror A', 'output', armA),
    aIn = port(c.mirrors[0], 'arm-in', 'Incident light', 'input', armA),
    aBack = port(c.mirrors[0], 'return', 'Reflected return', 'output', returnA),
    aReceive = port(c.splitter, 'arm-a-return', 'From mirror A', 'input', returnA);
  const bOut = port(c.splitter, 'arm-b-out', 'To mirror B', 'output', armB),
    bIn = port(c.mirrors[1], 'arm-in', 'Incident light', 'input', armB),
    bBack = port(c.mirrors[1], 'return', 'Reflected return', 'output', returnB),
    bReceive = port(c.splitter, 'arm-b-return', 'From mirror B', 'input', returnB);
  const pairs = [
    ['source', source, splitIn],
    ['arm-a-out', aOut, aIn],
    ['arm-a-return', aBack, aReceive],
    ['arm-b-out', bOut, bIn],
    ['arm-b-return', bBack, bReceive],
  ] as const;
  const connections: OpticalGraph['connections'] = pairs.map(([id, from, to]) => ({
    id: `coherent-${id}`,
    from,
    to,
    kind: 'path',
    follow: false,
    alignment: 'preserve',
    gapMm: 0,
  }));
  const outputKinds = new Set<boolean>();
  for (const detector of c.detectors) {
    const sourcePort =
      Math.abs(dot(axis(detector), sourceOutput)) >= Math.abs(dot(axis(detector), sideOutput));
    if (outputKinds.has(sourcePort)) return g;
    outputKinds.add(sourcePort);
    const kind = sourcePort ? 'source-return' : 'interference',
      direction = sourcePort ? sourceOutput : sideOutput,
      from = port(
        c.splitter,
        `${kind}-out`,
        sourcePort ? 'Return output' : 'Interference output',
        'output',
        direction,
      ),
      to = port(
        detector,
        'detector-in',
        sourcePort ? 'Returning light' : 'Interference input',
        'input',
        direction,
      );
    connections.push({
      id: `coherent-${kind}`,
      from,
      to,
      kind: 'path',
      follow: false,
      alignment: 'preserve',
      gapMm: 0,
    });
  }
  // Preserve user-authored ports rather than guessing through an ambiguous namespace collision.
  if (
    g.nodes.some(n => {
      const ids = new Set((add.get(n.anchor) ?? []).map(p => p.id));
      return n.ports.some(p => !generic(p) && ids.has(p.id));
    })
  )
    return g;
  const nodes = g.nodes.map(n => {
    const ports = add.get(n.anchor);
    return ports
      ? {
          ...n,
          kind:
            n.anchor === c.source
              ? 'source'
              : n.anchor === c.splitter
                ? 'splitter'
                : c.mirrors.includes(n.anchor)
                  ? 'mirror'
                  : 'detector',
          ports: [...n.ports.filter(p => !generic(p)), ...ports],
        }
      : n;
  });
  let next: CoherentGraph = {...g, nodes, connections, coherentTopology: 'michelson-v1'};
  validateGraph(d, next);
  const gaps = measureGaps(d, next);
  next = {...next, connections: next.connections.map(e => ({...e, gapMm: gaps.get(e.id)!.gapMm}))};
  if (options.arrange ?? (!d.opticalGraph || legacyCoherentGrid(g))) {
    const roomy = {...next, nodes: next.nodes.map(n => ({...n, ui: {...n.ui, state: 'expanded' as const}}))};
    const arranged = layoutGraphByPosition(d, roomy, {projection: next.layoutProjection ?? 'XZ'}),
      positions = new Map(arranged.nodes.map(n => [n.id, n.position]));
    next = {
      ...next,
      layoutProjection: arranged.layoutProjection,
      nodes: next.nodes.map(n => ({...n, position: positions.get(n.id)!})),
      assemblies: arranged.assemblies,
    };
  }
  return next;
}
