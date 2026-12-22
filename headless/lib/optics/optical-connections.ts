import {validateNodePresentation, validateSharedParameters} from './node-presentation.ts';
import type {Design} from './model.ts';
import {componentFrames, placeComponents} from './component-placement.ts';
import {nscPlacement} from './nsc-edit.ts';
import {validateComponents} from './component-parts.ts';
import {modelMillimetres} from './detector-edit.ts';

import type {GraphNode, GraphPort, GraphEnd, GraphConnection, OpticalGraph} from './optical-graph-model.ts';
export type {GraphNode, GraphPort, GraphEnd, GraphConnection, OpticalGraph} from './optical-graph-model.ts';
type GraphEndpoint = GraphEnd;
type Frame = {origin: number[]; rotation: number[][]};
const transpose = (a: number[][]) => a[0].map((_, j) => a.map(row => row[j]));
const vector = (a: number[][], v: number[]) => a.map(row => row.reduce((s, x, j) => s + x * v[j], 0));
const multiply = (a: number[][], b: number[][]) =>
  a.map(row => [0, 1, 2].map(j => row.reduce((s, x, k) => s + x * b[k][j], 0)));
const finite = (v: unknown, n: number): v is number[] =>
  Array.isArray(v) && v.length === n && v.every(Number.isFinite);
const sameFrame = (a: Frame, b: Frame) =>
  a.origin.every((v, i) => Math.abs(v - b.origin[i]) <= 1e-9 + 1e-13 * Math.abs(v)) &&
  a.rotation.every((r, i) => r.every((v, j) => Math.abs(v - b.rotation[i][j]) <= 1e-11));
const exactFrame = (a: Frame, b: Frame) =>
  a.origin.every((v, i) => Object.is(v, b.origin[i])) &&
  a.rotation.every((r, i) => r.every((v, j) => Object.is(v, b.rotation[i][j])));
function requireRotation(R: unknown) {
  if (!Array.isArray(R) || R.length !== 3 || !R.every(row => finite(row, 3)))
    throw new Error('A port requires three finite right-handed axes.');
  const RtR = multiply(transpose(R), R);
  if (RtR.some((row, i) => row.some((v, j) => Math.abs(v - (i === j ? 1 : 0)) > 1e-10)))
    throw new Error('Port axes must be orthonormal.');
  const det =
    R[0][0] * (R[1][1] * R[2][2] - R[1][2] * R[2][1]) -
    R[0][1] * (R[1][0] * R[2][2] - R[1][2] * R[2][0]) +
    R[0][2] * (R[1][0] * R[2][1] - R[1][1] * R[2][0]);
  if (Math.abs(det - 1) > 1e-10) throw new Error('Port axes must form a right-handed frame.');
}
const portKey = (e: GraphEndpoint) => JSON.stringify([e.node, e.port]);
function validateInference(value: GraphPort['inference']) {
  if (value !== undefined && (!value || value.method !== 'geometry-v1' || typeof value.evidence !== 'string'))
    throw new Error('Invalid connection suggestion metadata.');
}
/** Validate placement ownership only. Intended optical cycles are allowed when
 * they do not create circular movement constraints; rays ignore this graph.
 */
export function validateGraph(d: Design, g: OpticalGraph) {
  if (
    !g ||
    g.version !== 1 ||
    !Array.isArray(g.nodes) ||
    !Array.isArray(g.connections) ||
    !Array.isArray(g.assemblies)
  )
    throw new Error('Invalid optical graph.');
  if (g.layoutProjection !== undefined && !['XY', 'XZ', 'YZ'].includes(g.layoutProjection))
    throw new Error('Invalid diagram projection.');
  const frames = componentFrames(d),
    nodes = new Map<string, GraphNode>(),
    ports = new Map<string, GraphPort>(),
    connections = new Map<string, GraphConnection>(),
    owner = new Map<number, string>(),
    incoming = new Map<string, GraphConnection>();
  for (const n of g.nodes) {
    if (
      !n ||
      typeof n.id !== 'string' ||
      !n.id ||
      nodes.has(n.id) ||
      typeof n.name !== 'string' ||
      !Array.isArray(n.objects) ||
      !n.objects.length ||
      !n.objects.includes(n.anchor) ||
      !finite(n.position, 2) ||
      !Array.isArray(n.ports) ||
      (n.fixed !== undefined && typeof n.fixed !== 'boolean')
    )
      throw new Error('Each optical node needs a unique identity and an owned anchor.');
    validateNodePresentation(n.ui);
    nodes.set(n.id, n);
    for (const id of n.objects) {
      if (!Number.isSafeInteger(id) || !frames.has(id) || owner.has(id))
        throw new Error('Each physical object must belong to one optical node.');
      owner.set(id, n.id);
    }
  }
  // Imported compounds retain their complete physical object set in one node.
  for (const part of validateComponents(d)) {
    const owners = part.objects.map(id => owner.get(id));
    if (owners.some(Boolean) && (owners.some(id => !id) || new Set(owners).size !== 1))
      throw new Error(`Imported component ${part.name} must stay together in one optical node.`);
  }
  for (const n of g.nodes)
    for (const p of n.ports) {
      const key = portKey({node: n.id, port: p?.id});
      if (
        !p ||
        typeof p.id !== 'string' ||
        !p.id ||
        typeof p.name !== 'string' ||
        owner.get(p.object) !== n.id ||
        ports.has(key) ||
        !finite(p.pointMm, 3) ||
        !['input', 'output'].includes(p.direction) ||
        (p.placementOnly !== undefined && typeof p.placementOnly !== 'boolean') ||
        (p.face !== undefined && (!Number.isSafeInteger(p.face) || p.face < 0)) ||
        (p.reference !== undefined && !['origin', 'front', 'rear', 'custom'].includes(p.reference))
      )
        throw new Error('Each port requires an owned object and a unique local reference.');
      requireRotation(p.rotation);
      validateInference(p.inference);
      localPortPoint(d, p);
      ports.set(key, p);
    }
  // Internal connection records retain original optical intent without following
  // independent poses inside a rigid component. Their ports remain live references.
  for (const n of g.nodes) {
    if (n.internalConnections === undefined) continue;
    if (!Array.isArray(n.internalConnections)) throw new Error('Invalid internal optical connections.');
    const ids = new Set<string>();
    for (const e of n.internalConnections) {
      const from = ports.get(portKey({node: n.id, port: e?.fromPort})),
        to = ports.get(portKey({node: n.id, port: e?.toPort}));
      if (
        !e ||
        typeof e.id !== 'string' ||
        !e.id ||
        ids.has(e.id) ||
        typeof e.fromPort !== 'string' ||
        typeof e.toPort !== 'string' ||
        !from ||
        !to ||
        from.direction !== 'output' ||
        to.direction !== 'input' ||
        !Number.isFinite(e.gapMm) ||
        !['follow', 'preserve'].includes(e.alignment) ||
        typeof e.follow !== 'boolean'
      )
        throw new Error('Invalid internal optical connection.');
      if (
        (e.kind ?? (e.follow ? 'placement' : 'path')) === 'path' &&
        (from.placementOnly || to.placementOnly)
      )
        throw new Error('A positioning reference cannot carry a light-path connection.');
      validateInference(e.inference);
      ids.add(e.id);
    }
  }
  for (const e of g.connections) {
    if (
      !e ||
      typeof e.id !== 'string' ||
      !e.id ||
      connections.has(e.id) ||
      !e.from ||
      !e.to ||
      !ports.has(portKey(e.from)) ||
      !ports.has(portKey(e.to)) ||
      !Number.isFinite(e.gapMm) ||
      !['follow', 'preserve'].includes(e.alignment) ||
      typeof e.follow !== 'boolean'
    )
      throw new Error('Invalid optical connection.');
    if (
      (e.kind ?? (e.follow ? 'placement' : 'path')) === 'path' &&
      (ports.get(portKey(e.from))!.placementOnly || ports.get(portKey(e.to))!.placementOnly)
    )
      throw new Error('This is a positioning reference. Choose spacing to connect it.');
    if (e.kind !== undefined && !['path', 'placement'].includes(e.kind))
      throw new Error('Choose an optical path or placement relationship.');
    if (e.kind === 'path' && e.follow)
      throw new Error('Use a placement relationship to maintain a distance.');
    validateInference(e.inference);
    if (ports.get(portKey(e.from))!.direction !== 'output' || ports.get(portKey(e.to))!.direction !== 'input')
      throw new Error('Connect a nominal output port to a nominal input port.');
    connections.set(e.id, e);
    if (e.follow) {
      if (e.from.node === e.to.node) throw new Error('A component cannot follow itself.');
      if (incoming.has(e.to.node))
        throw new Error('A downstream component can have only one move-with-upstream owner.');
      incoming.set(e.to.node, e);
    }
  }
  validateSharedParameters(g);
  const order: string[] = [],
    state = new Map<string, number>();
  const visit = (id: string) => {
    if (state.get(id) === 1) throw new Error('Circular move-with-upstream constraints.');
    if (state.get(id) === 2) return;
    state.set(id, 1);
    const e = incoming.get(id);
    if (e) visit(e.from.node);
    state.set(id, 2);
    order.push(id);
  };
  for (const id of nodes.keys()) visit(id);
  for (const a of g.assemblies)
    if (
      a.exposed !== undefined &&
      (!Array.isArray(a.exposed) ||
        a.exposed.some(e => !e || !a.nodes.includes(e.node) || typeof e.field !== 'string'))
    )
      throw new Error('An exposed setting must belong to its assembly.');
  const assemblyIds = new Set<string>(),
    grouped = new Set<string>();
  for (const a of g.assemblies) {
    if (
      !a ||
      typeof a.id !== 'string' ||
      !a.id ||
      assemblyIds.has(a.id) ||
      typeof a.name !== 'string' ||
      !Array.isArray(a.nodes) ||
      !a.nodes.length ||
      typeof a.collapsed !== 'boolean' ||
      !finite(a.position, 2)
    )
      throw new Error('Invalid graph assembly.');
    assemblyIds.add(a.id);
    for (const id of a.nodes) {
      if (!nodes.has(id) || grouped.has(id))
        throw new Error('An atomic node may belong to one graph assembly.');
      grouped.add(id);
    }
  }
  return {frames, nodes, ports, connections, owner, incoming, order};
}
const thicknessParameter: Record<string, number> = {
  NSC_SLEN: 5,
  NSC_EVAS: 2,
  NSC_GRIN9: 2,
  NSC_CYLENS: 3,
  NSC_CBLK: 2,
  NSC_RBLK: 3,
};
/** Dynamic landmarks derive from saved geometry, never a stale traced mesh. */
function localPortPoint(d: Design, p: GraphPort): number[] {
  if (!p.reference || p.reference === 'custom') return p.pointMm;
  if (p.reference === 'origin') return [0, 0, 0];
  const object = d.objects!.find(o => o.index === p.object)!;
  if (['NSC_NULL', 'NSC_SR2A', 'NSC_DETE', 'NSC_ELLI'].includes(object.type)) return [0, 0, 0];
  if (!thicknessParameter[object.type])
    throw new Error(`Object ${p.object}: choose an explicit custom port for this geometry.`);
  if (p.reference === 'front') return [0, 0, 0];
  const record = object.parameters.filter(v => Number(v.index) === thicknessParameter[object.type]);
  if (record.length !== 1) throw new Error(`Object ${p.object}: the rear port needs an explicit thickness.`);
  const mm = Number(record[0].value.replace(/[dD]/g, 'e')) * modelMillimetres(d);
  if (!Number.isFinite(mm) || mm <= 0)
    throw new Error(`Object ${p.object}: the rear port requires a positive finite thickness.`);
  return [0, 0, mm];
}
function portAt(d: Design, checked: ReturnType<typeof validateGraph>, end: GraphEndpoint): Frame {
  const p = checked.ports.get(portKey(end));
  if (!p) throw new Error('Choose an available optical port.');
  const f = checked.frames.get(p.object)!,
    offset = vector(f.rotation, localPortPoint(d, p));
  return {
    origin: f.origin.map((v, i) => v + offset[i]),
    rotation: multiply(f.rotation, p.rotation),
  };
}
export function portWorld(d: Design, g: OpticalGraph, end: GraphEndpoint): Frame {
  return portAt(d, validateGraph(d, g), end);
}
/** Geometric spacing, never a claim of ray reachability or power. */
export function measureGaps(d: Design, g: OpticalGraph) {
  const c = validateGraph(d, g);
  return new Map(g.connections.map(e => [e.id, measureChecked(d, c, e)]));
}
function measureChecked(d: Design, c: ReturnType<typeof validateGraph>, e: GraphConnection) {
  const from = portAt(d, c, e.from),
    to = portAt(d, c, e.to),
    v = to.origin.map((x, i) => x - from.origin[i]),
    z = from.rotation.map(row => row[2]),
    gapMm = v.reduce((sum, x, i) => sum + x * z[i], 0),
    transverseMm = Math.hypot(...v.map((x, i) => x - gapMm * z[i]));
  return {from, to, gapMm, transverseMm};
}
export function measureGap(d: Design, g: OpticalGraph, edgeId: string) {
  const c = validateGraph(d, g),
    e = c.connections.get(edgeId);
  if (!e) throw new Error('Choose an optical connection.');
  return measureChecked(d, c, e);
}

function followTarget(
  oldFrom: Frame,
  newFrom: Frame,
  oldTo: Frame,
  alignment: GraphConnection['alignment'],
): Frame {
  if (exactFrame(oldFrom, newFrom)) return oldTo;
  const Q = multiply(newFrom.rotation, transpose(oldFrom.rotation)),
    offset = vector(
      Q,
      oldTo.origin.map((v, i) => v - oldFrom.origin[i]),
    );
  return {
    origin: newFrom.origin.map((v, i) => v + offset[i]),
    rotation: alignment === 'follow' ? multiply(Q, oldTo.rotation) : oldTo.rotation,
  };
}
/** Explicit gap application also moves the target's graph followers. */
export function applyConnection(d: Design, g: OpticalGraph, edgeId: string): Design {
  const c = validateGraph(d, g),
    e = c.connections.get(edgeId);
  if (!e) throw new Error('Choose an optical connection.');
  if (e.from.node === e.to.node) throw new Error('A connection cannot place its own upstream component.');
  const owner = c.incoming.get(e.to.node);
  if (owner && owner.id !== e.id)
    throw new Error(
      'This component follows another connection. Disable that owner before applying this placement.',
    );
  let ancestor = c.incoming.get(e.from.node);
  while (ancestor) {
    if (ancestor.from.node === e.to.node)
      throw new Error('Placement conflicts with an upstream follower chain.');
    ancestor = c.incoming.get(ancestor.from.node);
  }
  const from = portAt(d, c, e.from),
    to = portAt(d, c, e.to),
    target = {
      origin: from.origin.map((x, i) => x + e.gapMm * from.rotation[i][2]),
      rotation: e.alignment === 'follow' ? from.rotation : to.rotation,
    };
  if (c.nodes.get(e.to.node)!.fixed && !sameFrame(to, target))
    throw new Error('The downstream component is fixed.');
  const next = placeComponents(d, c.nodes.get(e.to.node)!.objects, to, target);
  return propagate(d, next, g, [e.to.node], e.id);
}
/** Following retains actual offsets and misalignment. Only Apply gap snaps to
 * the nominal axis. Incidental parent movement is compensated first.
 */
export function propagateFollowers(
  before: Design,
  candidate: Design,
  g: OpticalGraph,
  explicitRootIds?: string[],
): Design {
  return propagate(before, candidate, g, explicitRootIds);
}
function propagate(
  before: Design,
  candidate: Design,
  g: OpticalGraph,
  explicitRootIds?: string[],
  allowedOwner?: string,
): Design {
  const old = validateGraph(before, g),
    fresh = validateGraph(candidate, g);
  if (
    before.units !== candidate.units ||
    before.objects!.length !== candidate.objects!.length ||
    before.objects!.some(
      (o, i) =>
        o.index !== candidate.objects![i].index ||
        o.surface !== candidate.objects![i].surface ||
        o.type !== candidate.objects![i].type,
    )
  )
    throw new Error('Follower movement requires unchanged component topology and units.');
  // Evaluate the same saved port definition against both physical models.
  // This catches changed rear-vertex thickness without treating diagram edits
  // or changed custom port metadata as physical movement.
  const dynamicPortChanged = (n: GraphNode) =>
    n.ports.some(p => {
      if (p.reference !== 'rear') return false;
      const a = localPortPoint(before, p),
        b = localPortPoint(candidate, p);
      return a.some((v, i) => !Object.is(v, b[i]));
    });
  const roots = new Set(
    explicitRootIds ??
      g.nodes
        .filter(
          n =>
            dynamicPortChanged(n) ||
            n.objects.some(id => {
              const a = before.objects!.find(o => o.index === id)!,
                b = candidate.objects!.find(o => o.index === id)!;
              return (
                nscPlacement(a).position.some((v, j) => !Object.is(v, nscPlacement(b).position[j])) &&
                !sameFrame(old.frames.get(id)!, fresh.frames.get(id)!)
              );
            }),
        )
        .map(n => n.id),
  );
  if ([...roots].some(id => !old.nodes.has(id))) throw new Error('Choose existing moved components.');
  for (const id of roots) {
    const n = old.nodes.get(id)!;
    if (n.fixed && n.objects.some(object => !sameFrame(old.frames.get(object)!, fresh.frames.get(object)!)))
      throw new Error(`Component ${n.name} is fixed.`);
  }
  let next = candidate;
  // Compensate every non-root world pose, including objects without graph nodes.
  // placeComponents retains all other poses and all NSOH coordinate references.
  for (const object of before.objects!) {
    if (roots.has(old.owner.get(object.index) ?? '')) continue;
    const now = componentFrames(next).get(object.index)!,
      target = old.frames.get(object.index)!;
    if (!sameFrame(now, target)) next = placeComponents(next, [object.index], now, target);
  }
  const changed = new Set(roots);
  for (const id of old.order) {
    const e = old.incoming.get(id);
    if (!e) continue;
    const direct = roots.has(id),
      parentChanged = changed.has(e.from.node);
    if (!parentChanged) {
      if (
        direct &&
        e.id !== allowedOwner &&
        old.nodes
          .get(id)!
          .objects.some(object => !sameFrame(old.frames.get(object)!, componentFrames(next).get(object)!))
      )
        throw new Error(
          'This component has a move-with-upstream owner. Disable it before moving independently.',
        );
      continue;
    }
    const oldFrom = portAt(before, old, e.from),
      oldTo = portAt(before, old, e.to),
      now = validateGraph(next, g),
      newFrom = portAt(next, now, e.from),
      to = portAt(next, now, e.to),
      target = followTarget(oldFrom, newFrom, oldTo, e.alignment);
    if (direct) {
      if (e.id !== allowedOwner && !sameFrame(to, target))
        throw new Error('Conflicting direct moves and move-with-upstream placement.');
      continue;
    }
    if (old.nodes.get(id)!.fixed && !sameFrame(to, target))
      throw new Error(`Component ${old.nodes.get(id)!.name} is fixed.`);
    next = placeComponents(next, old.nodes.get(id)!.objects, to, target);
    changed.add(id);
  }
  // Verify precision after all compensation, rather than masking a bad backsolve.
  const result = componentFrames(next);
  for (const object of before.objects!) {
    const node = old.owner.get(object.index);
    if (node && changed.has(node)) continue;
    if (!sameFrame(old.frames.get(object.index)!, result.get(object.index)!))
      throw new Error(
        `Component ${object.index} could not remain fixed to the required placement precision.`,
      );
  }
  return next;
}
