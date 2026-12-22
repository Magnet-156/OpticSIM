import {NODE_WIDTH, nodeWidth, nodeBodyHeight} from './node-presentation.ts';
import type {Design, NscObject} from './model.ts';
import {
  boundaryPorts,
  type OpticalGraph,
  type GraphNode,
  type GraphPort,
  type GraphEnd,
} from './optical-graph-model.ts';
import {componentFrames} from './component-placement.ts';
import {modelMillimetres} from './detector-edit.ts';
import {validateGraph} from './optical-connections.ts';

export type GraphProjection = 'XY' | 'XZ' | 'YZ';
export type GraphSide = 'left' | 'right' | 'top' | 'bottom';
type P2 = [number, number];
type P3 = [number, number, number];
const WIDTH = NODE_WIDTH,
  GAP = 56;
const thickness: Record<string, number> = {
  NSC_SLEN: 5,
  NSC_EVAS: 2,
  NSC_GRIN9: 2,
  NSC_CYLENS: 3,
  NSC_CBLK: 2,
  NSC_RBLK: 3,
};
const num = (s: string) => Number(s.replace(/[dD]/g, 'e'));
const basename = (s: string) =>
  s.replaceAll('\\', '/').split('/').at(-1)!.replace(/^"|"$/g, '').toLowerCase();
const mean = (p: number[][]): P3 => [0, 1, 2].map(j => p.reduce((sum, v) => sum + v[j], 0) / p.length) as P3;
export function projectionAxes(projection: GraphProjection) {
  if (projection === 'YZ') return {horizontal: 2, vertical: 1};
  if (projection === 'XZ') return {horizontal: 2, vertical: 0};
  if (projection === 'XY') return {horizontal: 0, vertical: 1};
  throw new Error('Choose XY, XZ or YZ for the connection layout.');
}
/** A view filter only. No node, reference, connection or optical record is deleted. */
export function referenceNodeIds(d: Design, g: OpticalGraph): Set<string> {
  const objects = new Map((d.objects ?? []).map(o => [o.index, o]));
  return new Set(
    g.nodes.filter(n => n.objects.every(id => objects.get(id)?.type === 'NSC_NULL')).map(n => n.id),
  );
}
/** Approximate physical centres for diagram positioning, not traced geometry. */
export function graphPhysicalPositions(d: Design, g: OpticalGraph): Map<string, P3> {
  const frames = componentFrames(d),
    objects = new Map(d.objects!.map(o => [o.index, o])),
    unit = modelMillimetres(d);
  function center(o: NscObject): P3 {
    const f = frames.get(o.index);
    if (!f) throw new Error('A graph node refers to a missing component.');
    let local: P3 = [0, 0, 0];
    const p = new Map(o.parameters.map(p => [Number(p.index), num(p.value)]));
    if (thickness[o.type]) {
      const t = (p.get(thickness[o.type]) ?? 0) * unit;
      if (Number.isFinite(t)) local = [0, 0, t / 2];
    }
    if (o.type === 'NSC_POBJ') {
      const deps = (d.dependencies ?? []).filter(
        x => x.kind === 'polygon' && basename(x.name) === basename(o.comment),
      );
      // Vertex bounds locate a drawing only; the physics importer remains responsible
      // for topology, flags and material validation. Missing data uses the saved origin.
      if (deps.length === 1) {
        const vertices = deps[0].text
          .split(/\r\n|\n|\r/)
          .filter(s => /^\s*V\s/i.test(s))
          .slice(0, 10000)
          .map(s => s.trim().split(/\s+/).slice(2).map(num));
        const scale = (p.get(1) ?? 0) * unit;
        if (
          vertices.length &&
          vertices.every(p => p.length === 3 && p.every(Number.isFinite)) &&
          Number.isFinite(scale)
        )
          local = [0, 1, 2].map(
            j => ((Math.min(...vertices.map(p => p[j])) + Math.max(...vertices.map(p => p[j]))) * scale) / 2,
          ) as P3;
      }
    }
    return f.origin.map((v, i) => v + f.rotation[i].reduce((sum, a, j) => sum + a * local[j], 0)) as P3;
  }
  return new Map(
    g.nodes.map(n => {
      const members = n.objects.map(id => objects.get(id)!);
      if (members.some(o => !o)) throw new Error('A graph node refers to a missing component.');
      const physical = members.filter(o => o.type !== 'NSC_NULL');
      return [n.id, mean((physical.length ? physical : members).map(center))];
    }),
  );
}
function chooseProjection(points: P3[]): GraphProjection {
  if (!points.length) return 'YZ';
  const span = [0, 1, 2].map(j => Math.max(...points.map(p => p[j])) - Math.min(...points.map(p => p[j]))),
    max = Math.max(...span);
  if (max === 0) return 'YZ';
  const order: GraphProjection[] = ['YZ', 'XZ', 'XY'];
  let best: GraphProjection = 'YZ',
    area = -1;
  for (const p of order) {
    const a = projectionAxes(p),
      candidate = span[a.horizontal] * span[a.vertical];
    if (candidate > area) {
      area = candidate;
      best = p;
    }
  }
  if (area <= max * max * 1e-12) return span[2] >= Math.max(span[0], span[1]) ? 'YZ' : 'XY';
  return best;
}
export function graphProjection(d: Design, g: OpticalGraph, projection?: GraphProjection): GraphProjection {
  if (projection) {
    projectionAxes(projection);
    return projection;
  }
  const refs = referenceNodeIds(d, g),
    points = graphPhysicalPositions(d, g);
  return chooseProjection(g.nodes.filter(n => !refs.has(n.id)).map(n => points.get(n.id)!));
}
export function graphNodeSize(g: OpticalGraph, n: GraphNode, sides?: Map<string, GraphSide>) {
  const ports = boundaryPorts(g, n);
  const size = sides
    ? cardSize(ports.map(p => sides.get(graphPortKey({node: n.id, port: p.id}))!))
    : cardSize(ports.map(() => 'left'));
  return {...size, width: nodeWidth(n), height: size.height + nodeBodyHeight(n)};
}
function assemblySize(sides: GraphSide[]) {
  const s = cardSize(sides);
  return {...s, height: s.height + 240};
}
function cardSize(sides: GraphSide[]) {
  return {
    width: WIDTH,
    height:
      82 + 24 * Math.max(1, sides.filter(p => p === 'left').length, sides.filter(p => p === 'right').length),
  };
}
/** Projected physical port axes make backward paths attach right-to-left and
 * folded paths attach vertically. End-on ports retain a stable input/output side. */
export function graphPortSides(
  d: Design,
  g: OpticalGraph,
  projection: GraphProjection = graphProjection(d, g),
): Map<string, GraphSide> {
  const frames = componentFrames(d),
    a = projectionAxes(projection),
    result = new Map<string, GraphSide>();
  for (const n of g.nodes)
    for (const p of n.ports) {
      const R = frames.get(p.object)!.rotation,
        z = R.map(row => row.reduce((sum, v, j) => sum + v * p.rotation[j][2], 0)),
        sign = p.direction === 'input' ? -1 : 1,
        x = sign * z[a.horizontal],
        y = -sign * z[a.vertical];
      result.set(
        JSON.stringify([n.id, p.id]),
        Math.hypot(x, y) < 1e-10
          ? p.direction === 'input'
            ? 'left'
            : 'right'
          : Math.abs(x) >= Math.abs(y)
            ? x >= 0
              ? 'right'
              : 'left'
            : y >= 0
              ? 'bottom'
              : 'top',
      );
    }
  return result;
}
export const graphPortKey = (end: GraphEnd) => JSON.stringify([end.node, end.port]);
type Card = {id: string; physical: P2; size: {width: number; height: number}; center: P2};
/** A monotone spacing map expands close physical clusters more than large gaps. */
function warp(values: number[], scale: number) {
  const x = [...new Set(values)].sort((a, b) => a - b),
    y = [0];
  for (let j = 1; j < x.length; j++)
    y.push(y[j - 1] + 8 * Math.pow(Math.max(0, (x[j] - x[j - 1]) * scale), 0.65));
  return (v: number) => {
    if (!x.length) return 0;
    if (x.length === 1) return (v - x[0]) * scale;
    let j = 0;
    while (j < x.length - 2 && v > x[j + 1]) j++;
    const q = (v - x[j]) / (x[j + 1] - x[j]);
    return y[j] + q * (y[j + 1] - y[j]);
  };
}
function avoidOverlap(cards: Card[]) {
  if (cards.length < 2) return;
  const original = cards.map(c => [...c.center] as P2),
    orders = [0, 1].map(axis =>
      cards
        .map((_, j) => j)
        .sort(
          (i, j) =>
            cards[i].physical[axis] - cards[j].physical[axis] ||
            cards[i].physical[1 - axis] - cards[j].physical[1 - axis] ||
            cards[i].id.localeCompare(cards[j].id),
        ),
    ),
    ranks = orders.map(order => new Map(order.map((j, i) => [j, i]))),
    constraints = [
      new Map<string, {from: number; to: number; distance: number}>(),
      new Map<string, {from: number; to: number; distance: number}>(),
    ];
  const overlaps = (a: Card, b: Card) =>
    Math.abs(a.center[0] - b.center[0]) < (a.size.width + b.size.width) / 2 + GAP - 1e-7 &&
    Math.abs(a.center[1] - b.center[1]) < (a.size.height + b.size.height) / 2 + GAP - 1e-7;
  function separate(i: number, j: number, axis: number) {
    const [from, to] = ranks[axis].get(i)! < ranks[axis].get(j)! ? [i, j] : [j, i],
      dimension = axis === 0 ? 'width' : 'height';
    constraints[axis].set(`${from}:${to}`, {
      from,
      to,
      distance: (cards[from].size[dimension] + cards[to].size[dimension]) / 2 + GAP,
    });
  }
  function solve() {
    for (const axis of [0, 1]) {
      const incoming = new Map<number, {from: number; distance: number}[]>();
      for (const {from, to, distance} of constraints[axis].values())
        incoming.set(to, [...(incoming.get(to) ?? []), {from, distance}]);
      const groups: number[][] = [];
      for (const j of orders[axis]) {
        const group = groups.at(-1);
        if (group && cards[group[0]].physical[axis] === cards[j].physical[axis]) group.push(j);
        else groups.push([j]);
      }
      let prior: number[] = [];
      for (const group of groups) {
        const own = new Set(group);
        let shift = 0;
        for (const j of group) {
          for (const before of prior)
            shift = Math.max(
              shift,
              cards[before].center[axis] +
                Math.max(0, original[j][axis] - original[before][axis]) -
                original[j][axis],
            );
          for (const c of incoming.get(j) ?? [])
            if (!own.has(c.from))
              shift = Math.max(shift, cards[c.from].center[axis] + c.distance - original[j][axis]);
        }
        // Cross-row constraints move the shared row; exact coincident cards can fan
        // apart inside their row without dragging unrelated components with them.
        for (const j of group) {
          let v = original[j][axis] + shift;
          for (const c of incoming.get(j) ?? [])
            if (own.has(c.from)) v = Math.max(v, cards[c.from].center[axis] + c.distance);
          cards[j].center[axis] = v;
        }
        prior = group;
      }
    }
  }
  for (let pass = 0; pass <= cards.length + 1; pass++) {
    let found = false;
    for (let i = 0; i < cards.length; i++)
      for (let j = i + 1; j < cards.length; j++)
        if (overlaps(cards[i], cards[j])) {
          found = true;
          const dx = Math.abs(original[i][0] - original[j][0]),
            dy = Math.abs(original[i][1] - original[j][1]);
          let axis =
            dx === 0
              ? 1
              : dy === 0
                ? 0
                : dx / ((cards[i].size.width + cards[j].size.width) / 2 + GAP) >=
                    dy / ((cards[i].size.height + cards[j].size.height) / 2 + GAP)
                  ? 0
                  : 1;
          if (pass === cards.length + 1) axis = 0;
          separate(i, j, axis);
        }
    if (!found) return;
    solve();
  }
  // A bounded pathological fallback preserves horizontal physical order. Ordinary
  // optical rows/folds resolve above; this never reorders geometry into a grid.
  if (cards.some((a, i) => cards.some((b, j) => j > i && overlaps(a, b)))) {
    for (let j = 1; j < orders[0].length; j++) separate(orders[0][j - 1], orders[0][j], 0);
    solve();
  }
}
/** Explicit arrange/fresh-import operation. Only diagram positions are returned;
 * calling code must not invoke this on ordinary edits or overwrite saved layouts. */
export function layoutGraphByPosition(
  d: Design,
  g: OpticalGraph,
  options: {projection?: GraphProjection} = {},
): OpticalGraph {
  validateGraph(d, g);
  if (!g.nodes.length) return g;
  const world = graphPhysicalPositions(d, g),
    refs = referenceNodeIds(d, g),
    projection =
      options.projection ?? chooseProjection(g.nodes.filter(n => !refs.has(n.id)).map(n => world.get(n.id)!)),
    axes = projectionAxes(projection),
    physical = new Map(
      g.nodes.map(n => {
        const p = world.get(n.id)!;
        return [n.id, [p[axes.horizontal], -p[axes.vertical]] as P2];
      }),
    ),
    real = g.nodes.filter(n => !refs.has(n.id)),
    points = (real.length ? real : g.nodes).map(n => physical.get(n.id)!),
    spans = [0, 1].map(j => Math.max(...points.map(p => p[j])) - Math.min(...points.map(p => p[j]))),
    span = Math.max(...spans),
    scale = span > 0 ? 600 / span : 1;
  // Physical centres a fraction of an aperture apart are one diagram row. This
  // prevents tiny trigonometric noise or thickness-centre offsets from becoming
  // large artificial vertical steps. Horizontal physical order remains exact.
  for (const axis of [0, 1]) {
    const tolerance = Math.max(span * 1e-10, axis === 1 && spans[0] > 2 * spans[1] ? spans[1] * 0.025 : 0);
    const sorted = [...points].sort((a, b) => a[axis] - b[axis]);
    let start = sorted[0]?.[axis] ?? 0;
    for (const p of sorted) {
      if (p[axis] - start > tolerance) start = p[axis];
      p[axis] = start;
    }
  }
  const maps = [0, 1].map(j =>
      warp(
        points.map(p => p[j]),
        scale,
      ),
    ),
    sides = graphPortSides(d, g, projection);
  const initial = (id: string): P2 => physical.get(id)!.map((v, j) => maps[j](v)) as P2;
  const atomic: Card[] = real.map(n => ({
    id: n.id,
    physical: physical.get(n.id)!,
    center: initial(n.id),
    size: graphNodeSize(g, n, sides),
  }));
  avoidOverlap(atomic);
  const atomicCenters = new Map(atomic.map(c => [c.id, c.center])),
    hidden = new Set(g.assemblies.filter(a => a.collapsed).flatMap(a => a.nodes)),
    visible = atomic.filter(c => !hidden.has(c.id)).map(c => ({...c, center: [...c.center] as P2}));
  for (const a of g.assemblies.filter(a => a.collapsed)) {
    const members = real.filter(n => a.nodes.includes(n.id));
    if (!members.length) continue;
    const ports = members.flatMap(n =>
      boundaryPorts(g, n).filter(p => {
        const uses = g.connections.filter(
          e => (e.from.node === n.id && e.from.port === p.id) || (e.to.node === n.id && e.to.port === p.id),
        );
        return !uses.length || uses.some(e => !a.nodes.includes(e.from.node) || !a.nodes.includes(e.to.node));
      }),
    );
    const points = members.map(n => physical.get(n.id)!);
    visible.push({
      id: `assembly:${a.id}`,
      physical: [0, 1].map(j => points.reduce((sum, p) => sum + p[j], 0) / points.length) as P2,
      center: [0, 1].map(
        j => members.reduce((sum, n) => sum + atomicCenters.get(n.id)![j], 0) / members.length,
      ) as P2,
      size: assemblySize(
        members.flatMap(n =>
          boundaryPorts(g, n)
            .filter(p => ports.includes(p))
            .map(p => sides.get(graphPortKey({node: n.id, port: p.id}))!),
        ),
      ),
    });
  }
  if (g.assemblies.some(a => a.collapsed)) avoidOverlap(visible);
  const displayed = new Map(visible.map(c => [c.id, c])),
    all = visible.length ? visible : atomic,
    minX = all.length ? Math.min(...all.map(c => c.center[0] - c.size.width / 2)) : 0,
    minY = all.length ? Math.min(...all.map(c => c.center[1] - c.size.height / 2)) : 0,
    offset: P2 = [60 - minX, 70 - minY];
  const nodes = g.nodes.map(n => {
    const c = displayed.get(n.id),
      size = graphNodeSize(g, n, sides);
    let center = c?.center ?? atomicCenters.get(n.id) ?? initial(n.id);
    // Hidden references do not distort the useful layout. Keep their annotations
    // near the nearest physical optic if the optional reference view is enabled.
    if (refs.has(n.id) && atomic.length) {
      const p = physical.get(n.id)!,
        nearest = atomic.reduce((a, b) =>
          Math.hypot(a.physical[0] - p[0], a.physical[1] - p[1]) <=
          Math.hypot(b.physical[0] - p[0], b.physical[1] - p[1])
            ? a
            : b,
        ),
        anchor = displayed.get(nearest.id)?.center ?? nearest.center;
      center = [0, 1].map(j => center[j] + anchor[j] - initial(nearest.id)[j]) as P2;
    }
    return {
      ...n,
      position: [center[0] + offset[0] - size.width / 2, center[1] + offset[1] - size.height / 2] as P2,
    };
  });
  const assemblies = g.assemblies.map(a => {
    const c = displayed.get(`assembly:${a.id}`),
      members = nodes.filter(n => a.nodes.includes(n.id));
    return {
      ...a,
      position: c
        ? ([c.center[0] + offset[0] - c.size.width / 2, c.center[1] + offset[1] - c.size.height / 2] as P2)
        : members.length
          ? ([
              Math.min(...members.map(n => n.position[0])) - 18,
              Math.min(...members.map(n => n.position[1])) - 38,
            ] as P2)
          : a.position,
    };
  });
  return {...g, nodes, assemblies, layoutProjection: projection};
}
