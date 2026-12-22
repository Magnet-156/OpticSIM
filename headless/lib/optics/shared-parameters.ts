import type {Design} from './model.ts';
import type {OpticalGraph} from './optical-graph-model.ts';
import {graphId} from './optical-graph-model.ts';
import type {SharedTarget, SharedParameter} from './node-presentation.ts';
import {describeNodeFields, applyNodeField, type NodeFieldId} from './node-fields.ts';
import {connectionKind, applyPlacementValue, refreshPlacementMeasurements} from './placement-relations.ts';
import {measureGap, validateGraph, propagateFollowers} from './optical-connections.ts';
export function parameterTarget(d: Design, g: OpticalGraph, t: SharedTarget, requireEditable = false) {
  if ('connection' in t) {
    const e = g.connections.find(e => e.id === t.connection);
    if (!e || connectionKind(e) !== 'placement') throw new Error('Choose a placement relationship.');
    return {name: 'Spacing', value: measureGap(d, g, e.id).gapMm, unit: 'mm', compatibility: 'placement.gap'};
  }
  const n = g.nodes.find(n => n.id === t.node);
  if (!n) throw new Error('Component removed.');
  const f = describeNodeFields(d, n).find(f => f.id === t.field);
  if (
    !f ||
    (requireEditable && !f.available) ||
    !f.shareable ||
    typeof f.value !== 'number' ||
    !Number.isFinite(f.value)
  )
    throw new Error('Choose an editable numeric setting.');
  return {name: f.label, value: f.value, unit: f.unit, compatibility: f.compatibilityKey};
}
export function bindSharedParameter(
  d: Design,
  g: OpticalGraph,
  target: SharedTarget,
  parameterId?: string,
): Design {
  const info = parameterTarget(d, g, target, true);
  let parameters = g.parameters ?? [],
    p = parameters.find(p => p.id === parameterId);
  if (parameterId && !p) throw new Error('Shared parameter removed.');
  if ((p && p.compatibility !== info.compatibility) || (p && p.unit !== info.unit))
    throw new Error('Connect settings with matching meaning and units.');
  if (!p) {
    p = {
      id: graphId(),
      name: info.name,
      position: [60, Math.max(70, ...g.nodes.map(n => n.position[1] + 600))],
      value: info.value,
      unit: info.unit,
      compatibility: info.compatibility,
      targets: [],
    };
    parameters = [...parameters, p];
  }
  const key = JSON.stringify(target);
  if (parameters.some(q => q.targets.some(t => JSON.stringify(t) === key)))
    throw new Error('This setting already has a shared parameter.');
  const next = {
    ...g,
    parameters: parameters.map(q => (q.id === p!.id ? {...q, targets: [...q.targets, target]} : q)),
  };
  validateGraph(d, next);
  return applySharedParameter(d, next, p.id, p.value);
}
export function applySharedParameter(d: Design, g: OpticalGraph, id: string, value: number): Design {
  if (!Number.isFinite(value)) throw new Error('Enter a finite parameter value.');
  const p = g.parameters?.find(p => p.id === id);
  if (!p) throw new Error('Shared parameter removed.');
  let next: Design = {...d, opticalGraph: g};
  const rank = new Map<string, number>(),
    visiting = new Set<string>();
  const dependencies = g.connections.filter(
    e => e.follow || p.targets.some(t => 'connection' in t && t.connection === e.id),
  );
  const depth = (node: string): number => {
    if (rank.has(node)) return rank.get(node)!;
    if (visiting.has(node)) throw new Error('Shared placement constraints form a loop.');
    visiting.add(node);
    const value =
      1 + Math.max(0, ...dependencies.filter(e => e.to.node === node).map(e => depth(e.from.node)));
    visiting.delete(node);
    rank.set(node, value);
    return value;
  };
  for (const n of g.nodes) depth(n.id);
  const targets = [...p.targets].sort(
    (a, b) =>
      ('connection' in a
        ? rank.get(g.connections.find(e => e.id === a.connection)!.to.node)!
        : rank.get(a.node)!) -
      ('connection' in b
        ? rank.get(g.connections.find(e => e.id === b.connection)!.to.node)!
        : rank.get(b.node)!),
  );
  for (const t of targets) {
    const currentGraph = next.opticalGraph!,
      info = parameterTarget(next, currentGraph, t);
    if (info.compatibility !== p.compatibility || info.unit !== p.unit)
      throw new Error('A linked setting changed its type or units. Reconnect it.');
    if ('connection' in t) next = applyPlacementValue(next, currentGraph, t.connection, value);
    else {
      const node = currentGraph.nodes.find(n => n.id === t.node)!;
      if (Math.abs(info.value - value) <= 1e-12) continue;
      const changed = applyNodeField(next, node, t.field as NodeFieldId, value);
      next = propagateFollowers(next, changed, currentGraph, [node.id]);
    }
  }
  for (const t of targets) {
    const actual = parameterTarget(next, next.opticalGraph!, t).value;
    if (Math.abs(actual - value) > 1e-9 + Math.abs(value) * 1e-11)
      throw new Error('These shared settings conflict after placement. Use separate values.');
  }
  next = refreshPlacementMeasurements(next, next.opticalGraph!);
  next = {
    ...next,
    opticalGraph: {
      ...next.opticalGraph!,
      parameters: next.opticalGraph!.parameters!.map(q => (q.id === id ? {...q, value} : q)),
    },
  };
  validateGraph(next, next.opticalGraph!);
  return next;
}

export function validateSharedParameterDefinitions(d: Design, g: OpticalGraph) {
  for (const p of g.parameters ?? [])
    for (const t of p.targets) {
      const field = parameterTarget(d, g, t);
      if (field.unit !== p.unit || field.compatibility !== p.compatibility)
        throw new Error(`Shared parameter “${p.name}” has incompatible field meaning or units.`);
      if (Math.abs(field.value - p.value) > 1e-9 + Math.abs(p.value) * 1e-11)
        throw new Error(`Shared parameter “${p.name}” does not match its saved settings.`);
    }
}

/** Route edits from every physical editor through the same shared controls.
 * Resolve a single changed value per parameter before applying any transaction;
 * contradictory edits are rejected rather than silently choosing a winner. */
export function reconcileSharedParameters(before: Design, after: Design, isolate = false): Design {
  const graph = after.opticalGraph;
  if (!graph?.parameters?.length || !before.opticalGraph) return after;
  const close = (a: number, b: number) =>
    Math.abs(a - b) <= 1e-9 + Math.max(Math.abs(a), Math.abs(b)) * 1e-11;
  const changes: {id: string; value: number}[] = [];
  for (const p of graph.parameters) {
    const old = before.opticalGraph.parameters?.find(q => q.id === p.id);
    if (!old) continue;
    const values = p.targets.map(t => parameterTarget(after, graph, t).value);
    if (values.every(v => close(v, p.value))) continue;
    const changed = p.targets.flatMap((t, i) => {
      if (!old.targets.some(q => JSON.stringify(q) === JSON.stringify(t))) return [];
      let prior: number;
      try {
        prior = parameterTarget(before, before.opticalGraph!, t).value;
      } catch {
        return [];
      }
      return close(prior, values[i]) ? [] : [values[i]];
    });
    if (!changed.length || changed.some(v => !close(v, changed[0])))
      throw new Error(
        `Shared value “${p.name}” has conflicting edits. Change its value in Nodes or unlink the setting.`,
      );
    if (
      isolate &&
      (p.compatibility.startsWith('world.') || p.compatibility === 'placement.gap') &&
      values.some(v => !close(v, changed[0]))
    )
      throw new Error(`Unlink “${p.name}” before moving this component in isolation.`);
    changes.push({id: p.id, value: changed[0]});
  }
  let next = after;
  for (const change of changes)
    next = applySharedParameter(next, next.opticalGraph!, change.id, change.value);
  for (const p of next.opticalGraph!.parameters ?? [])
    for (const t of p.targets) {
      if (!close(parameterTarget(next, next.opticalGraph!, t).value, p.value))
        throw new Error(`Shared value “${p.name}” conflicts with another placement. Use separate values.`);
    }
  return next;
}
