export type DockPanel = {id: string; type: string};
export type DockGroup = {kind: 'group'; id: string; tabs: string[]; active: string};
export type DockSplit = {
  kind: 'split';
  id: string;
  axis: 'horizontal' | 'vertical';
  ratio: number;
  first: DockNode;
  second: DockNode;
};
export type DockNode = DockGroup | DockSplit;
export type DockLayout = {version: 1; root: DockNode; panels: DockPanel[]};
export type DockEdge = 'left' | 'right' | 'top' | 'bottom' | 'tab';
let sequence = 0;
export const dockId = () => `dock-${Date.now().toString(36)}-${++sequence}`;
const group = (panel: string): DockGroup => ({kind: 'group', id: dockId(), tabs: [panel], active: panel});
export function dockGroups(node: DockNode): DockGroup[] {
  return node.kind === 'group' ? [node] : [...dockGroups(node.first), ...dockGroups(node.second)];
}
export function mapDock(node: DockNode, id: string, fn: (node: DockNode) => DockNode): DockNode {
  return node.id === id
    ? fn(node)
    : node.kind === 'group'
      ? node
      : {...node, first: mapDock(node.first, id, fn), second: mapDock(node.second, id, fn)};
}
function remove(node: DockNode, panel: string): DockNode | null {
  if (node.kind === 'group') {
    const tabs = node.tabs.filter(id => id !== panel);
    return tabs.length ? {...node, tabs, active: tabs.includes(node.active) ? node.active : tabs[0]} : null;
  }
  const first = remove(node.first, panel),
    second = remove(node.second, panel);
  return first && second ? {...node, first, second} : (first ?? second);
}
/** Docking changes only this local presentation tree, never the optical model. */
export function moveDock(layout: DockLayout, panel: string, target: string, edge: DockEdge): DockLayout {
  if (!layout.panels.some(p => p.id === panel)) return layout;
  const destination = target === 'root' ? layout.root : dockGroups(layout.root).find(g => g.id === target);
  if (!destination) return layout;
  if (destination.kind === 'group' && destination.tabs.length === 1 && destination.tabs[0] === panel)
    return layout;
  const stripped = remove(layout.root, panel);
  if (!stripped) return layout;
  const insert = (node: DockNode): DockNode =>
    edge === 'tab' && node.kind === 'group'
      ? {...node, tabs: [...node.tabs, panel], active: panel}
      : {
          kind: 'split',
          id: dockId(),
          axis: edge === 'left' || edge === 'right' ? 'horizontal' : 'vertical',
          ratio: 0.5,
          first: edge === 'left' || edge === 'top' ? group(panel) : node,
          second: edge === 'left' || edge === 'top' ? node : group(panel),
        };
  return {...layout, root: target === 'root' ? insert(stripped) : mapDock(stripped, target, insert)};
}
export function closeDock(layout: DockLayout, panel: string): DockLayout {
  if (layout.panels.length <= 1) return layout;
  const root = remove(layout.root, panel);
  return root ? {...layout, root, panels: layout.panels.filter(p => p.id !== panel)} : layout;
}
export function addDock(
  layout: DockLayout,
  type: string,
  target = 'root',
  edge: DockEdge = 'right',
): DockLayout {
  const panel = {id: dockId(), type};
  const append = (node: DockNode): DockNode =>
    edge === 'tab' && node.kind === 'group'
      ? {...node, tabs: [...node.tabs, panel.id], active: panel.id}
      : {
          kind: 'split',
          id: dockId(),
          axis: edge === 'left' || edge === 'right' ? 'horizontal' : 'vertical',
          ratio: target === 'root' ? 0.7 : 0.5,
          first: edge === 'left' || edge === 'top' ? group(panel.id) : node,
          second: edge === 'left' || edge === 'top' ? node : group(panel.id),
        };
  if (target !== 'root' && !dockGroups(layout.root).some(g => g.id === target)) return layout;
  return {
    ...layout,
    panels: [...layout.panels, panel],
    root: target === 'root' ? append(layout.root) : mapDock(layout.root, target, append),
  };
}
export function presetDock(
  preset: 'graphite' | 'design' | 'studio' | 'analysis' | 'single',
  types = {layout: 'layout', beam: 'beam', surfaces: 'surfaces', controls: 'controls'},
): DockLayout {
  const view: DockGroup = {kind: 'group', id: 'main-view', tabs: ['view'], active: 'view'};
  const layout: DockLayout = {version: 1, root: view, panels: [{id: 'view', type: types.layout}]};
  if (preset === 'graphite') {
    layout.panels.push(
      {id: 'node-editor', type: 'connections'},
      {id: 'build-editor', type: 'build'},
      {id: 'control-editor', type: types.controls},
      {id: 'detector-editor', type: 'detector'},
      {id: 'surface-editor', type: types.surfaces},
      {id: 'motion-editor', type: 'motion'},
    );
    layout.root = {
      kind: 'split',
      id: 'graphite-root',
      axis: 'vertical',
      ratio: 0.81,
      first: {
        kind: 'split',
        id: 'graphite-top',
        axis: 'horizontal',
        ratio: 0.66,
        first: view,
        second: {
          kind: 'split',
          id: 'graphite-right',
          axis: 'vertical',
          ratio: 0.6,
          first: {
            kind: 'group',
            id: 'graphite-inspector',
            tabs: ['node-editor', 'build-editor', 'control-editor'],
            active: 'control-editor',
          },
          second: {
            kind: 'group',
            id: 'graphite-detector',
            tabs: ['detector-editor'],
            active: 'detector-editor',
          },
        },
      },
      second: {
        kind: 'group',
        id: 'graphite-bottom',
        tabs: ['surface-editor', 'motion-editor'],
        active: 'motion-editor',
      },
    };
    return layout;
  }
  if (preset === 'single') return layout;
  if (preset === 'design') {
    layout.panels.push({id: 'control-editor', type: types.controls});
    layout.root = {
      kind: 'split',
      id: 'design-root',
      axis: 'horizontal',
      ratio: 0.76,
      first: view,
      second: {kind: 'group', id: 'control-group', tabs: ['control-editor'], active: 'control-editor'},
    };
    return layout;
  }
  // Deterministic initial IDs keep server rendering and client hydration aligned.
  if (preset === 'analysis') {
    layout.panels.push({id: 'analysis-view', type: types.beam});
    layout.root = {
      kind: 'split',
      id: 'analysis-split',
      axis: 'horizontal',
      ratio: 0.5,
      first: view,
      second: {kind: 'group', id: 'analysis-group', tabs: ['analysis-view'], active: 'analysis-view'},
    };
  }
  layout.panels.push(
    {id: 'surface-editor', type: types.surfaces},
    {id: 'control-editor', type: types.controls},
  );
  layout.root = {
    kind: 'split',
    id: 'studio-root',
    axis: 'horizontal',
    ratio: 0.78,
    first: {
      kind: 'split',
      id: 'studio-main',
      axis: 'vertical',
      ratio: 0.7,
      first: layout.root,
      second: {kind: 'group', id: 'surface-group', tabs: ['surface-editor'], active: 'surface-editor'},
    },
    second: {kind: 'group', id: 'control-group', tabs: ['control-editor'], active: 'control-editor'},
  };
  return layout;
}
/** Reject malformed/old saved arrangements rather than losing access to panels. */
export function parseDock(text: string, types: string[]): DockLayout | null {
  try {
    const v = JSON.parse(text);
    if (v.version !== 1 || !Array.isArray(v.panels) || !v.panels.length || v.panels.length > 128) return null;
    const panels = new Set<string>();
    for (const p of v.panels) {
      if (typeof p.id !== 'string' || panels.has(p.id) || !types.includes(p.type)) return null;
      panels.add(p.id);
    }
    const nodes = new Set<string>(),
      seen = new Set<string>();
    const valid = (n: any, depth = 0): boolean => {
      if (!n || depth > 64 || typeof n.id !== 'string' || nodes.has(n.id)) return false;
      nodes.add(n.id);
      if (n.kind === 'group') {
        if (!Array.isArray(n.tabs) || !n.tabs.length || !n.tabs.includes(n.active)) return false;
        for (const id of n.tabs) {
          if (!panels.has(id) || seen.has(id)) return false;
          seen.add(id);
        }
        return true;
      }
      return (
        n.kind === 'split' &&
        ['horizontal', 'vertical'].includes(n.axis) &&
        Number.isFinite(n.ratio) &&
        n.ratio >= 0.05 &&
        n.ratio <= 0.95 &&
        valid(n.first, depth + 1) &&
        valid(n.second, depth + 1)
      );
    };
    return valid(v.root) && seen.size === panels.size ? v : null;
  } catch {
    return null;
  }
}

/** Choose the initial editor without discarding the user's panel arrangement. */
export function startDockWith(layout: DockLayout, type: string): DockLayout {
  const panel = layout.panels.find(p => p.type === type);
  if (panel) {
    const owner = dockGroups(layout.root).find(g => g.tabs.includes(panel.id))!;
    return {...layout, root: mapDock(layout.root, owner.id, n => ({...n, active: panel.id}) as DockGroup)};
  }
  const main = layout.panels.find(p =>
    ['layout', 'physical', 'connections', 'beam', 'detector'].includes(p.type),
  );
  const owner = main ? dockGroups(layout.root).find(g => g.tabs.includes(main.id)) : undefined;
  return addDock(layout, type, owner?.id ?? 'root', owner ? 'tab' : 'left');
}
