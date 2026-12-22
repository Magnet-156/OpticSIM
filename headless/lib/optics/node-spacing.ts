import {buildPortLabel} from './node-build-ports.ts';
import type {Design} from './model.ts';
import {
  boundaryPorts,
  type GraphEnd,
  type GraphNode,
  type GraphPort,
  type OpticalGraph,
} from './optical-graph-model.ts';
import {validateGraph} from './optical-connections.ts';
import {connectionKind, createPlacementRelationship, applyPlacementValue} from './placement-relations.ts';

export type SpacingChoice = {
  key: string;
  from: GraphEnd;
  to: GraphEnd;
  existingId?: string;
  label: string;
  /** Unconfirmed candidate: inferred path or another component selected manually. */
  suggested: boolean;
};

const endpointKey = (from: GraphEnd, to: GraphEnd) =>
  JSON.stringify([from.node, from.port, to.node, to.port]);
const sameEnds = (a: {from: GraphEnd; to: GraphEnd}, b: {from: GraphEnd; to: GraphEnd}) =>
  endpointKey(a.from, a.to) === endpointKey(b.from, b.to);
export const existingPlacement = (g: OpticalGraph, ends: {from: GraphEnd; to: GraphEnd}) => {
  const matching = g.connections.filter(e => connectionKind(e) === 'placement' && sameEnds(e, ends));
  return matching.find(e => e.follow) ?? matching[0];
};

function preferredPort(g: OpticalGraph, n: GraphNode, direction: 'input' | 'output'): GraphPort | undefined {
  const exposed = boundaryPorts(g, n).filter(p => p.direction === direction);
  const ports = exposed.length ? exposed : n.ports.filter(p => p.direction === direction);
  const reference = direction === 'input' ? 'front' : 'rear';
  return (
    ports.find(p => p.reference === reference) ??
    ports.find(p => p.id === (direction === 'input' ? 'in' : 'out')) ??
    ports.find(p => !p.inference) ??
    ports[0]
  );
}

/** Named relative-spacing choices. Incoming paths lead the list; automatic choice
 * is a separate, conservative decision. No pose or graph metadata is modified. */
export function spacingChoices(d: Design, g: OpticalGraph, targetNodeId: string): SpacingChoice[] {
  const checked = validateGraph(d, g),
    target = checked.nodes.get(targetNodeId);
  if (!target) throw new Error('Choose an existing component to position.');
  const choices = new Map<string, SpacingChoice>();
  const add = (from: GraphEnd, to: GraphEnd, suggested: boolean) => {
    const upstream = checked.nodes.get(from.node)!,
      sourcePort = upstream.ports.find(p => p.id === from.port)!,
      targetPort = target.ports.find(p => p.id === to.port)!;
    const key = endpointKey(from, to),
      existing = existingPlacement(g, {from, to});
    const previous = choices.get(key);
    choices.set(key, {
      key,
      from: {...from},
      to: {...to},
      ...(existing ? {existingId: existing.id} : {}),
      label: `${upstream.name} · ${buildPortLabel(d, upstream, sourcePort, 'placement')} → ${target.name} · ${buildPortLabel(d, target, targetPort, 'placement')}`,
      suggested: existing ? false : previous ? previous.suggested && suggested : suggested,
    });
  };
  const incoming = g.connections.filter(e => e.to.node === targetNodeId && e.from.node !== targetNodeId);
  for (const e of incoming.filter(e => connectionKind(e) === 'path')) add(e.from, e.to, !!e.inference);
  for (const e of incoming.filter(e => connectionKind(e) === 'placement')) add(e.from, e.to, false);
  const input = preferredPort(g, target, 'input');
  if (input)
    for (const upstream of g.nodes) {
      if (
        upstream.id === targetNodeId ||
        upstream.objects.every(id => d.objects?.find(o => o.index === id)?.type === 'NSC_NULL')
      )
        continue;
      const output = preferredPort(g, upstream, 'output');
      if (output) add({node: upstream.id, port: output.id}, {node: targetNodeId, port: input.id}, true);
    }
  return [...choices.values()];
}

/** Exactly one existing/confirmed named reference may be preselected. */
export function defaultSpacingChoice(choices: readonly SpacingChoice[]): SpacingChoice | undefined {
  const confirmed = choices.filter(choice => !!choice.existingId || !choice.suggested);
  return confirmed.length === 1 ? confirmed[0] : undefined;
}

/** Selecting a reference only records the current measured spacing. */
export function withSpacingReference(d: Design, g: OpticalGraph, choice: SpacingChoice): OpticalGraph {
  validateGraph(d, g);
  if (choice.existingId) {
    const edge = g.connections.find(e => e.id === choice.existingId);
    if (!edge || connectionKind(edge) !== 'placement' || !sameEnds(edge, choice))
      throw new Error('This spacing reference changed. Choose it again.');
  }
  if (existingPlacement(g, choice)) return g;
  return createPlacementRelationship(d, g, choice.from, choice.to);
}

/** gapMm is the requested absolute axial gap. A “Change by” control supplies
 * current measured gap + delta. Existing followers/owners retain their semantics. */
export function applySpacingChange(d: Design, g: OpticalGraph, choice: SpacingChoice, gapMm: number): Design {
  const next = withSpacingReference(d, g, choice),
    edge = existingPlacement(next, choice)!;
  return applyPlacementValue(d, next, edge.id, gapMm);
}

/** Names the union of independently edited shared targets and their placement followers. */
export function spacingMovementNames(g: OpticalGraph, target: string, edgeId?: string): string[] {
  const ids = new Set([target]);
  const shared = g.parameters?.find(p => p.targets.some(t => 'connection' in t && t.connection === edgeId));
  for (const t of shared?.targets ?? []) {
    if ('node' in t) ids.add(t.node);
    else {
      const e = g.connections.find(e => e.id === t.connection);
      if (e) ids.add(e.to.node);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const e of g.connections)
      if (e.follow && ids.has(e.from.node) && !ids.has(e.to.node)) {
        ids.add(e.to.node);
        changed = true;
      }
  }
  return g.nodes.filter(n => ids.has(n.id)).map(n => n.name);
}
