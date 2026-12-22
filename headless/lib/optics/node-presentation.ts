import type {GraphNode, OpticalGraph} from './optical-graph-model.ts';
export type NodePresentation = {
  state?: 'collapsed' | 'compact' | 'expanded';
  tab?: 'placement' | 'optics' | 'surfaces' | 'results';
  pins?: string[];
  metric?: 'power' | 'rmsRadius' | 'hits';
  width?: number;
  height?: number;
};
export const NODE_WIDTH = 320;
export const nodeWidth = (n: {ui?: NodePresentation}) => n.ui?.width ?? NODE_WIDTH;
export const nodeBodyHeight = (n: {ui?: NodePresentation; kind?: string}) =>
  n.ui?.state === 'collapsed' ? 0 : (n.ui?.height ?? (n.ui?.state === 'expanded' ? 360 : 240));
export function validateNodePresentation(ui: NodePresentation | undefined) {
  if (ui === undefined) return;
  if (
    ui &&
    ((ui.width !== undefined && (!Number.isFinite(ui.width) || ui.width < 280 || ui.width > 720)) ||
      (ui.height !== undefined && (!Number.isFinite(ui.height) || ui.height < 140 || ui.height > 1600)))
  )
    throw new Error('Invalid saved node dimensions.');
  if (
    !ui ||
    typeof ui !== 'object' ||
    (ui.state !== undefined && !['collapsed', 'compact', 'expanded'].includes(ui.state)) ||
    (ui.tab !== undefined && !['placement', 'optics', 'surfaces', 'results'].includes(ui.tab)) ||
    (ui.metric !== undefined && !['power', 'rmsRadius', 'hits'].includes(ui.metric)) ||
    (ui.pins !== undefined &&
      (!Array.isArray(ui.pins) ||
        ui.pins.length > 32 ||
        ui.pins.some(p => typeof p !== 'string' || p.length > 120)))
  )
    throw new Error('Invalid saved node display settings.');
}
export function remapFieldId(field: string, map: Map<number, number>) {
  return field.replace(/^object:(\d+):/, (_, id) => `object:${map.get(Number(id)) ?? id}:`);
}
export function remapNodePresentation(ui: NodePresentation | undefined, map: Map<number, number>) {
  return ui ? {...ui, pins: ui.pins?.map(p => remapFieldId(p, map))} : undefined;
}
export type SharedTarget = {node: string; field: string} | {connection: string};
export type SharedParameter = {
  id: string;
  name: string;
  position: [number, number];
  value: number;
  unit: string;
  compatibility: string;
  targets: SharedTarget[];
};
export function validateSharedParameters(g: OpticalGraph) {
  const ids = new Set<string>(),
    owned = new Set<string>();
  for (const p of g.parameters ?? []) {
    if (
      !p ||
      typeof p.id !== 'string' ||
      !p.id ||
      ids.has(p.id) ||
      typeof p.name !== 'string' ||
      p.name.length > 120 ||
      !Number.isFinite(p.value) ||
      !Array.isArray(p.position) ||
      p.position.length !== 2 ||
      !p.position.every(Number.isFinite) ||
      typeof p.unit !== 'string' ||
      typeof p.compatibility !== 'string' ||
      !Array.isArray(p.targets) ||
      p.targets.length > 100
    )
      throw new Error('Invalid shared parameter.');
    ids.add(p.id);
    for (const t of p.targets) {
      if (!t || typeof t !== 'object') throw new Error('Invalid parameter target.');
      let key;
      if ('node' in t && 'connection' in t) throw new Error('Choose one parameter target type.');
      if ('node' in t) {
        const node = g.nodes.find(n => n.id === t.node);
        if (!node || typeof t.field !== 'string')
          throw new Error('Shared parameter refers to a missing component.');
        const internal = t.field.match(/^object:(\d+):/);
        if (internal && !node.objects.includes(Number(internal[1])))
          throw new Error('Shared parameter field belongs to another or removed surface.');
        if (
          !internal &&
          !/^world\.(x|y|z|tiltX|tiltY|tiltZ)$|^source\.(power|rays|wavelength)$|^detector\.(width|height|pixelsX|pixelsY)$/.test(
            t.field,
          )
        )
          throw new Error('Unsupported shared parameter field.');
        key = `node:${t.node}:${t.field}`;
      } else {
        if (!g.connections.some(e => e.id === t.connection))
          throw new Error('Shared parameter refers to a missing placement.');
        key = `connection:${t.connection}`;
      }
      if (owned.has(key)) throw new Error('A setting can be driven by only one shared parameter.');
      owned.add(key);
    }
  }
}
export function remapSharedParameters(g: OpticalGraph, map: Map<number, number>) {
  return g.parameters?.map(p => ({
    ...p,
    targets: p.targets
      .filter(t =>
        'node' in t ? g.nodes.some(n => n.id === t.node) : g.connections.some(e => e.id === t.connection),
      )
      .map(t => ('node' in t ? {...t, field: remapFieldId(t.field, map)} : t)),
  }));
}
