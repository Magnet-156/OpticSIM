import {connectionKind} from './placement-relations.ts';
import type {Design, NscObject} from './model.ts';
import {
  graphForDesign,
  type OpticalGraph,
  type GraphNode,
  type GraphPort,
  type GraphEnd,
} from './optical-graph-model.ts';
import {validateGraph, portWorld} from './optical-connections.ts';
import {componentFrames} from './component-placement.ts';
import {nscPlacement, nscFaceCoatings} from './nsc-edit.ts';
import {modelMillimetres} from './detector-edit.ts';

type V = number[];
type Frame = {origin: V; rotation: number[][]};
type Facet = {points: V[]; normal: V; face: number; flag: number};
type Item = {
  node: GraphNode;
  object: NscObject;
  frame: Frame;
  p: Map<number, number>;
  kind: 'body' | 'plate' | 'sphere' | 'polygon';
  length: number;
  rx: number;
  ry: number;
  facets?: Facet[];
  terminal: boolean;
  material: string;
};
type Hit = {
  item: Item;
  point: V;
  exit: V;
  normal: V;
  distance: number;
  face: number;
  flag?: number;
  forward: boolean;
  area: number;
};
type PortSeed = {
  face?: number;
  node: string;
  object: number;
  point: V;
  axis: V;
  name: string;
  reference?: GraphPort['reference'];
  existing?: GraphEnd;
  evidence: string;
};
type Step = {port: PortSeed; visited: Set<string>};
const EPS = 1e-8,
  cosLens = Math.cos(Math.PI / 6),
  metadata = (evidence: string) => ({
    method: 'geometry-v1' as const,
    evidence,
  });
const add = (a: V, b: V) => a.map((v, i) => v + b[i]),
  sub = (a: V, b: V) => a.map((v, i) => v - b[i]),
  scale = (a: V, k: number) => a.map(v => v * k),
  dot = (a: V, b: V) => a.reduce((s, v, i) => s + v * b[i], 0),
  cross = (a: V, b: V) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
  norm = (a: V) => Math.hypot(...a),
  unit = (a: V) => scale(a, 1 / norm(a));
const vec = (R: number[][], v: V) => R.map(row => dot(row, v)),
  tr = (R: number[][]) => R[0].map((_, j) => R.map(row => row[j]));
const local = (f: Frame, p: V) => vec(tr(f.rotation), sub(p, f.origin)),
  world = (f: Frame, p: V) => add(f.origin, vec(f.rotation, p));
const number = (s: string) => Number(s.replace(/[dD]/g, 'e')),
  basename = (s: string) => s.replaceAll('\\', '/').split('/').at(-1)!.replace(/^"|"$/g, '').toLowerCase();
const bare = (s: string) => ['', '_NONE_', 'NONE', 'AIR'].includes(s.toUpperCase());
const thick: Record<string, number> = {
  NSC_SLEN: 5,
  NSC_EVAS: 2,
  NSC_GRIN9: 2,
  NSC_CYLENS: 3,
  NSC_CBLK: 2,
  NSC_RBLK: 3,
};
function axes(z: V) {
  z = unit(z);
  const guide = Math.abs(z[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0],
    x = unit(cross(guide, z)),
    y = cross(z, x);
  return [0, 1, 2].map(i => [x[i], y[i], z[i]]);
}
function signature(values: unknown) {
  const text = JSON.stringify(values, (_k, v) => (typeof v === 'number' ? Math.round(v * 1e8) / 1e8 : v));
  let h = 2166136261;
  for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return (h >>> 0).toString(36);
}
function faceMode(o: NscObject, face: number, flag = 0) {
  let result = flag === 1 ? 'mirror' : flag === -1 ? 'absorb' : 'default';
  for (const line of o.raw) {
    const a = line.trim().split(/\s+/);
    if (a[0].toUpperCase() !== 'NSCS' || a[1] !== '2') continue;
    const v = a.slice(2).map(number);
    if (v.length === 9 && v[0] === face && [0, 1, 2].includes(v[7]))
      result = ['default', 'mirror', 'absorb'][v[7]];
  }
  const mat = nscPlacement(o).material.toUpperCase();
  return result === 'default'
    ? mat === 'MIRROR'
      ? 'mirror'
      : mat === 'ABSORB'
        ? 'absorb'
        : 'default'
    : result;
}
function hasOptics(o: NscObject) {
  return (
    !bare(nscPlacement(o).material) ||
    nscFaceCoatings(o).some(f => !bare(f.name)) ||
    o.raw.some(line => {
      const a = line.trim().split(/\s+/);
      return a[0].toUpperCase() === 'NSCS' && a[1] === '2' && [1, 2].includes(number(a[9] ?? ''));
    })
  );
}
/** Convex POB facet geometry only. No file directives are executed and no optical
 * material or coating is substituted. Unsupported polygon definitions abstain.
 */
function polygon(d: Design, o: NscObject, s: number): Facet[] {
  const matches = (d.dependencies ?? []).filter(
    x => x.kind === 'polygon' && basename(x.name) === basename(o.comment),
  );
  if (matches.length !== 1) throw new Error('matching polygon data is unavailable or ambiguous');
  const vertices = new Map<number, V>(),
    faces: {ids: number[]; face: number; flag: number}[] = [],
    edges = new Map<string, number>();
  for (const line of matches[0].text.split(/\r\n|\r|\n/)) {
    const a = line.trim().split(/\s+/),
      key = a[0].toUpperCase();
    if (!key || key.startsWith('!') || key === 'C' || key === 'I') continue;
    if (key === 'V') {
      const id = number(a[1]),
        v = a.slice(2).map(number);
      if (a.length !== 5 || !Number.isInteger(id) || vertices.has(id) || v.some(x => !Number.isFinite(x)))
        throw new Error('invalid polygon vertex');
      vertices.set(id, scale(v, s));
      continue;
    }
    if (key !== 'T' && key !== 'R') throw new Error('unsupported polygon record');
    const n = key === 'T' ? 3 : 4,
      ids = a.slice(1, n + 1).map(number),
      flag = number(a[n + 1]),
      face = a.length === n + 3 ? number(a[n + 2]) : 0;
    if (
      ![n + 2, n + 3].includes(a.length) ||
      new Set(ids).size !== n ||
      ids.some(id => !vertices.has(id)) ||
      ![-1, 0, 1].includes(flag) ||
      !Number.isSafeInteger(face) ||
      face < 0
    )
      throw new Error('invalid polygon facet');
    for (let j = 0; j < n; j++) {
      const edge = [ids[j], ids[(j + 1) % n]].sort((a, b) => a - b).join(':');
      edges.set(edge, (edges.get(edge) ?? 0) + 1);
    }
    faces.push({ids, face, flag});
  }
  if (vertices.size < 4 || faces.length < 4 || faces.length > 2000 || [...edges.values()].some(v => v !== 2))
    throw new Error('polygon is not a bounded closed volume');
  const points = [...vertices.values()],
    center = scale(
      points.reduce((a, b) => add(a, b), [0, 0, 0]),
      1 / points.length,
    ),
    extent = Math.max(
      ...[0, 1, 2].map(i => Math.max(...points.map(p => p[i])) - Math.min(...points.map(p => p[i]))),
    );
  return faces.map(f => {
    const p = f.ids.map(id => vertices.get(id)!),
      raw = cross(sub(p[1], p[0]), sub(p[2], p[0]));
    if (norm(raw) < 1e-12 * Math.max(extent * extent, 1e-6)) throw new Error('degenerate polygon facet');
    let normal = unit(raw);
    if (dot(normal, sub(center, p[0])) > 0) normal = scale(normal, -1);
    if (
      p.some(q => Math.abs(dot(normal, sub(q, p[0]))) > EPS * Math.max(extent, 1)) ||
      points.some(q => dot(normal, sub(q, p[0])) > EPS * Math.max(extent, 1))
    )
      throw new Error('nonplanar or nonconvex polygon');
    return {points: p, normal, face: f.face, flag: f.flag};
  });
}
function insideFace(p: V, f: Facet) {
  let sign = 0;
  for (let i = 0; i < f.points.length; i++) {
    const v = dot(
      cross(sub(f.points[(i + 1) % f.points.length], f.points[i]), sub(p, f.points[i])),
      f.normal,
    );
    if (Math.abs(v) < EPS) continue;
    const next = Math.sign(v);
    if (sign && next !== sign) return false;
    sign = next;
  }
  return true;
}
function aperture(item: Item, p: V) {
  return item.object.type === 'NSC_RBLK' ||
    item.object.type === 'NSC_CYLENS' ||
    item.object.type === 'NSC_DETE'
    ? Math.abs(p[0]) <= item.rx + EPS && Math.abs(p[1]) <= item.ry + EPS
    : (p[0] / item.rx) ** 2 + (p[1] / item.ry) ** 2 <= 1 + EPS;
}
function hit(item: Item, origin: V, direction: V): Hit | undefined {
  const p = local(item.frame, origin),
    u = vec(tr(item.frame.rotation), direction),
    type = item.object.type;
  if (item.kind === 'polygon') {
    let best: Hit | undefined;
    for (const f of item.facets!) {
      const denominator = dot(u, f.normal);
      if (Math.abs(denominator) < 1e-10) continue;
      const t = dot(sub(f.points[0], p), f.normal) / denominator;
      if (t <= EPS) continue;
      const q = add(p, scale(u, t));
      if (!insideFace(q, f) || (best && t >= best.distance)) continue;
      best = {
        item,
        point: world(item.frame, q),
        exit: world(item.frame, q),
        normal: vec(item.frame.rotation, f.normal),
        distance: t,
        face: f.face,
        flag: f.flag,
        forward: denominator < 0,
        area: 1,
      };
    }
    return best;
  }
  if (type === 'NSC_RBLK') {
    let near = -Infinity,
      far = Infinity,
      nearAxis = 2,
      farAxis = 2,
      nearSign = -1,
      farSign = 1;
    const lo = [-item.rx, -item.ry, 0],
      hi = [item.rx, item.ry, item.length];
    for (let j = 0; j < 3; j++) {
      if (Math.abs(u[j]) < 1e-14) {
        if (p[j] < lo[j] - EPS || p[j] > hi[j] + EPS) return;
        continue;
      }
      const t0 = (lo[j] - p[j]) / u[j],
        t1 = (hi[j] - p[j]) / u[j],
        a = Math.min(t0, t1),
        b = Math.max(t0, t1),
        as = t0 <= t1 ? -1 : 1;
      if (a > near) {
        near = a;
        nearAxis = j;
        nearSign = as;
      }
      if (b < far) {
        far = b;
        farAxis = j;
        farSign = -as;
      }
    }
    if (near > far || far <= EPS) return;
    const inside = near <= EPS,
      t = inside ? far : near,
      j = inside ? farAxis : nearAxis,
      sign = inside ? farSign : nearSign,
      n = [0, 0, 0];
    n[j] = sign;
    return {
      item,
      point: world(item.frame, add(p, scale(u, t))),
      exit: world(item.frame, add(p, scale(u, far))),
      normal: vec(item.frame.rotation, n),
      distance: t,
      face: j === 2 ? (sign < 0 ? 1 : 2) : 0,
      forward: u[2] >= 0,
      area: item.rx * item.ry,
    };
  }
  if (item.kind === 'sphere') {
    const b = dot(p, u),
      c = dot(p, p) - item.rx ** 2,
      disc = b * b - c;
    if (disc < 0) return;
    const a = -b - Math.sqrt(disc),
      z = -b + Math.sqrt(disc);
    if (z <= EPS) return;
    const t = Math.max(0, a),
      q = add(p, scale(u, a)),
      exit = add(p, scale(u, z));
    return {
      item,
      point: world(item.frame, q),
      exit: world(item.frame, exit),
      normal: vec(item.frame.rotation, unit(q)),
      distance: t,
      face: 0,
      forward: true,
      area: item.rx ** 2,
    };
  }
  if (Math.abs(u[2]) < 1e-10 || (item.kind === 'body' && type !== 'NSC_CBLK' && Math.abs(u[2]) < cosLens))
    return;
  const forward = u[2] > 0,
    start = forward ? 0 : item.length,
    end = forward ? item.length : 0,
    t = (start - p[2]) / u[2],
    exitT = (end - p[2]) / u[2];
  if (
    (item.length === 0 && t <= EPS) ||
    (item.length > 0 && (exitT <= EPS || (t < -EPS && (p[2] < -EPS || p[2] > item.length + EPS))))
  )
    return;
  const point = add(p, scale(u, t)),
    exit = add(p, scale(u, exitT));
  if (!aperture(item, point) || !aperture(item, exit)) return;
  return {
    item,
    point: world(item.frame, point),
    exit: world(item.frame, exit),
    normal: vec(item.frame.rotation, [0, 0, forward ? -1 : 1]),
    distance: Math.max(0, t),
    face: item.length === 0 ? 0 : forward ? 1 : 2,
    forward,
    area: item.rx * item.ry,
  };
}
export type InferenceResult = {
  graph: OpticalGraph;
  addedConnectionIds: string[];
  warnings: string[];
  unconnectedNodeIds: string[];
};
/** Suggestions are immutable diagram metadata. This is a bounded nominal-axis
 * geometry heuristic, not a ray trace: no indices, refraction, powers, loss,
 * reachability or coating efficiencies are calculated or promised here.
 */
export function suggestOpticalConnections(
  d: Design,
  options: {graph?: OpticalGraph; newNodeIds?: string[]} = {},
): InferenceResult {
  const initial = options.graph ?? graphForDesign(d);
  validateGraph(d, initial);
  const graph: OpticalGraph = {
      ...initial,
      nodes: initial.nodes.map(n => ({...n, ports: [...n.ports]})),
      connections: [...initial.connections],
    },
    frames = componentFrames(d),
    s = modelMillimetres(d),
    warnings = new Set<string>(),
    items: Item[] = [],
    byNode = new Map(graph.nodes.map(n => [n.id, n])),
    added: string[] = [];
  const restrict = options.newNodeIds ? new Set(options.newNodeIds) : undefined;
  if (restrict && [...restrict].some(id => !byNode.has(id)))
    throw new Error('New connection nodes must belong to the current graph.');
  const portCache = new WeakMap<GraphPort, ReturnType<typeof portWorld>>();
  const savedFrame = (node: GraphNode, p: GraphPort) => {
    let f = portCache.get(p);
    if (!f) {
      f = portWorld(d, graph, {node: node.id, port: p.id});
      portCache.set(p, f);
    }
    return f;
  };
  const warning = (node: GraphNode, text: string) => warnings.add(`${node.name}: ${text}.`);
  for (const node of graph.nodes)
    for (const id of node.objects) {
      const object = d.objects!.find(o => o.index === id)!,
        type = object.type,
        p = new Map(object.parameters.map(v => [Number(v.index), number(v.value)])),
        material = nscPlacement(object).material.toUpperCase();
      if (type === 'NSC_NULL' || type === 'NSC_SR2A') continue;
      if (type === 'NSC_CBLK' && !hasOptics(object)) continue;
      if (
        type === 'NSC_RBLK' &&
        ([6, 7, 8, 9].some(j => (p.get(j) ?? 0) !== 0) || p.get(1) !== p.get(4) || p.get(2) !== p.get(5))
      ) {
        warning(node, 'sloped or tapered box requires a custom port');
        continue;
      }
      const data = {
        node,
        object,
        frame: frames.get(id)!,
        p,
        material,
        terminal: type === 'NSC_DETE' || material === 'ABSORB',
        length: (p.get(thick[type]) ?? 0) * s,
        rx: 1,
        ry: 1,
        kind: 'body' as Item['kind'],
      };
      if (type === 'NSC_SLEN') data.rx = data.ry = Math.min(p.get(3) ?? 0, p.get(8) ?? 0) * s;
      else if (type === 'NSC_EVAS' || type === 'NSC_GRIN9' || type === 'NSC_CBLK')
        data.rx = data.ry = (p.get(1) ?? 0) * s;
      else if (['NSC_RBLK', 'NSC_CYLENS', 'NSC_DETE', 'NSC_ELLI'].includes(type)) {
        data.rx = (p.get(1) ?? 0) * s;
        data.ry = (p.get(2) ?? 0) * s;
        if (type === 'NSC_RBLK' || type === 'NSC_DETE' || type === 'NSC_ELLI') data.kind = 'plate';
      } else if (type === 'NSC_SPHE') {
        data.rx = data.ry = (p.get(1) ?? 0) * s;
        data.kind = 'sphere';
      } else if (type === 'NSC_POBJ') {
        try {
          items.push({
            ...data,
            kind: 'polygon',
            facets: polygon(d, object, (p.get(1) ?? 0) * s),
          });
        } catch (e) {
          warning(node, `no polygon suggestion: ${e instanceof Error ? e.message : String(e)}`);
        }
        continue;
      } else {
        warning(node, `no inference for ${type}`);
        continue;
      }
      if (
        !Number.isFinite(data.length) ||
        data.length < 0 ||
        !Number.isFinite(data.rx) ||
        !Number.isFinite(data.ry) ||
        data.rx <= 0 ||
        data.ry <= 0
      ) {
        warning(node, 'invalid or unavailable reference aperture');
        continue;
      }
      items.push(data);
    }
  const queue: Step[] = [],
    seen = new Set<string>(),
    maxSteps = Math.min(2048, Math.max(32, graph.nodes.length * 24));
  const seedExisting = (node: GraphNode, p: GraphPort, visited = new Set<string>()) => {
    if (p.placementOnly) return;
    const end = {node: node.id, port: p.id},
      f = savedFrame(node, p);
    queue.push({
      port: {
        node: node.id,
        object: p.object,
        point: f.origin,
        axis: f.rotation.map(r => r[2]),
        existing: end,
        name: p.name,
        evidence: 'Saved nominal output port',
      },
      visited,
    });
  };
  for (const node of graph.nodes) {
    const source = node.objects.some(id => d.objects!.find(o => o.index === id)!.type === 'NSC_SR2A');
    if (source)
      node.ports
        .filter(p => !p.placementOnly && p.direction === 'output')
        .forEach(p => seedExisting(node, p));
    else
      node.ports
        .filter(
          p =>
            !p.placementOnly &&
            p.direction === 'output' &&
            (!p.reference || p.reference === 'custom') &&
            !p.inference,
        )
        .forEach(p => seedExisting(node, p));
  }
  function ensurePort(seed: PortSeed, direction: 'input' | 'output'): GraphEnd {
    if (seed.existing) {
      if (byNode.get(seed.existing.node)?.ports.find(p => p.id === seed.existing!.port)?.placementOnly)
        throw new Error('Positioning references do not seed light paths.');
      return seed.existing;
    }
    const node = byNode.get(seed.node)!,
      f = frames.get(seed.object)!,
      p = local(f, seed.point),
      axis = vec(tr(f.rotation), unit(seed.axis));
    // Reuse an exact saved nominal port, but never rewrite manual definitions.
    for (const candidate of node.ports) {
      if (candidate.placementOnly || candidate.direction !== direction || candidate.object !== seed.object)
        continue;
      const frame = savedFrame(node, candidate);
      if (
        norm(sub(frame.origin, seed.point)) < EPS &&
        dot(
          frame.rotation.map(r => r[2]),
          unit(seed.axis),
        ) >
          1 - 1e-10
      )
        return {node: node.id, port: candidate.id};
    }
    const base = `suggest-${direction}-${signature([seed.object, p, axis])}`;
    let id = base,
      count = 2;
    while (node.ports.some(v => v.id === id)) id = `${base}-${count++}`;
    if (node.ports.filter(p => p.inference?.method === 'geometry-v1').length >= 16)
      throw new Error(`Suggestion port bound reached on ${node.name}.`);
    node.ports.push({
      id,
      name: seed.name,
      ...(seed.face === undefined ? {} : {face: seed.face}),
      object: seed.object,
      pointMm: p as [number, number, number],
      rotation: axes(axis),
      direction,
      reference: seed.reference ?? 'custom',
      inference: metadata(seed.evidence),
    });
    return {node: node.id, port: id};
  }
  function successors(h: Hit, direction: V, visited: Set<string>) {
    const {item} = h,
      node = item.node,
      manual = node.ports.filter(
        p =>
          !p.placementOnly &&
          p.direction === 'output' &&
          (!p.reference || p.reference === 'custom') &&
          !p.inference,
      );
    if (item.terminal || faceMode(item.object, h.face, h.flag) === 'absorb') return;
    if (manual.length) {
      manual.slice(0, 8).forEach(p => seedExisting(node, p, visited));
      return;
    }
    const mode = faceMode(item.object, h.face, h.flag),
      coated = nscFaceCoatings(item.object).some(f => f.face === h.face && !bare(f.name));
    if (mode === 'mirror' && item.kind === 'body') {
      const radiusParameter =
        item.object.type === 'NSC_SLEN'
          ? h.forward
            ? 1
            : 6
          : item.object.type === 'NSC_EVAS'
            ? h.forward
              ? 5
              : 15
            : item.object.type === 'NSC_CYLENS'
              ? h.forward
                ? 4
                : 6
              : 0;
      if (radiusParameter && (item.p.get(radiusParameter) ?? 0) !== 0) {
        warning(node, 'curved reflecting surface requires a custom output port or traced direction');
        return;
      }
    }
    const reflecting =
      mode === 'mirror' ||
      ((coated || !bare(item.material)) && item.kind === 'plate') ||
      (coated && item.kind === 'polygon');
    if (reflecting) {
      const axis = sub(direction, scale(h.normal, 2 * dot(direction, h.normal)));
      queue.push({
        port: {
          node: node.id,
          object: item.object.index,
          point: h.point,
          face: h.face,
          axis,
          name: 'Reflected axis',
          evidence:
            mode === 'mirror'
              ? 'Specular direction from an explicitly reflective saved face'
              : coated
                ? 'Possible specular branch from a saved coated planar face; its optical response is not evaluated'
                : 'Possible Fresnel-reflection branch from a saved dielectric planar face; power is not evaluated',
        },
        visited,
      });
    }
    if (mode === 'mirror') return;
    if (item.kind === 'polygon') {
      if (!bare(item.material)) {
        warning(
          node,
          'refracting polygon needs a saved custom output port or traced path; no internal direction was guessed',
        );
        return;
      }
      // Geometry-only straight continuation to the next external face. Refraction
      // is deliberately not fabricated; a refracting prism needs traced review.
      const inner = add(h.point, scale(direction, EPS * 2)),
        exit = hit(item, inner, direction);
      if (!exit) return;
      if (faceMode(item.object, exit.face, exit.flag) === 'mirror') {
        const axis = sub(direction, scale(exit.normal, 2 * dot(direction, exit.normal)));
        queue.push({
          port: {
            node: node.id,
            object: item.object.index,
            point: exit.point,
            face: exit.face,
            axis,
            name: 'Facet reflection',
            evidence:
              'Specular direction from an explicitly reflective internal facet; nominal geometry only',
          },
          visited,
        });
        return;
      }
      queue.push({
        port: {
          node: node.id,
          object: item.object.index,
          point: exit.point,
          face: exit.face,
          axis: direction,
          name: 'Prism exit',
          evidence: 'Straight geometric continuation through a polygon; refraction is not evaluated',
        },
        visited,
      });
      return;
    }
    let point = h.exit,
      axis = direction,
      object = item.object.index,
      reference: GraphPort['reference'] | undefined;
    if (item.kind === 'body') {
      axis = vec(item.frame.rotation, [0, 0, h.forward ? 1 : -1]);
      point = world(item.frame, [0, 0, h.forward ? item.length : 0]);
      reference = h.forward ? 'rear' : 'front';
      // Compound node: retain every actual object, choose the downstream saved
      // vertex; this does not substitute an ideal focal-length element.
      let distance = dot(sub(point, h.point), axis);
      for (const other of items.filter(i => i.node.id === node.id && i.kind === 'body')) {
        const z = vec(other.frame.rotation, [0, 0, 1]),
          forward = dot(z, axis) > 0;
        if (Math.abs(dot(z, axis)) < cosLens) continue;
        const endpoint = world(other.frame, [0, 0, forward ? other.length : 0]),
          t = dot(sub(endpoint, h.point), axis);
        if (
          t > distance &&
          norm(sub(sub(endpoint, h.point), scale(axis, t))) <= Math.min(other.rx, other.ry) + EPS
        ) {
          distance = t;
          point = endpoint;
          object = other.object.index;
          reference = forward ? 'rear' : 'front';
        }
      }
    }
    queue.push({
      port: {
        node: node.id,
        object,
        point,
        axis,
        reference,
        name: 'Nominal output',
        evidence:
          item.kind === 'body'
            ? 'Saved component optical axis and actual end vertex'
            : 'Straight continuation through saved reference planes; refraction is not evaluated',
      },
      visited,
    });
  }
  function process() {
    let steps = 0;
    while (queue.length && steps++ < maxSteps) {
      const {port, visited} = queue.shift()!,
        key = signature([port.node, port.object, port.point, port.axis]);
      if (seen.has(key)) continue;
      seen.add(key);
      const path = new Set([...visited, port.node]);
      const candidates = items
        .filter(i => !path.has(i.node.id))
        .map(i => hit(i, port.point, unit(port.axis)))
        .filter((h): h is Hit => !!h)
        .sort(
          (a, b) => a.distance - b.distance || a.area - b.area || a.item.object.index - b.item.object.index,
        );
      if (!candidates.length) continue;
      const h = candidates[0],
        ties = candidates.filter(
          x =>
            Math.abs(x.distance - h.distance) < EPS &&
            x.item.node.id !== h.item.node.id &&
            Math.abs(x.area - h.area) < EPS,
        );
      if (ties.length) {
        warning(byNode.get(port.node)!, 'ambiguous coincident targets left unconnected');
        continue;
      }
      const existingPort = port.existing,
        manual = existingPort
          ? graph.connections.filter(
              e =>
                connectionKind(e) === 'path' &&
                e.from.node === existingPort.node &&
                e.from.port === existingPort.port &&
                !e.inference,
            )
          : [];
      if (manual.length && !manual.some(e => e.to.node === h.item.node.id)) {
        continue;
      }
      // Incremental imports may traverse old optics but must not restore a
      // previously dismissed old-to-old suggestion or add unused ports.
      if (restrict && !restrict.has(port.node) && !restrict.has(h.item.node.id)) {
        successors(h, unit(port.axis), path);
        continue;
      }
      const from = ensurePort(port, 'output'),
        normalAxis =
          h.item.kind === 'body' ? vec(h.item.frame.rotation, [0, 0, h.forward ? 1 : -1]) : unit(port.axis),
        reference = h.item.kind === 'body' ? (h.forward ? 'front' : 'rear') : undefined;
      const inputPoint = reference ? world(h.item.frame, [0, 0, h.forward ? 0 : h.item.length]) : h.point;
      const to = ensurePort(
        {
          node: h.item.node.id,
          object: h.item.object.index,
          point: inputPoint,
          ...(reference ? {} : {face: h.face}),
          axis: normalAxis,
          reference,
          name:
            reference === 'rear' ? 'Rear entrance' : reference === 'front' ? 'Front entrance' : 'Face input',
          evidence: 'Nominal forward axis intersects this saved aperture or facet',
        },
        'input',
      );
      const existing = graph.connections.some(
        e =>
          connectionKind(e) === 'path' &&
          e.from.node === from.node &&
          e.to.node === to.node &&
          ((e.from.port === from.port && e.to.port === to.port) || !e.inference),
      );
      if (!existing && (!restrict || restrict.has(from.node) || restrict.has(to.node))) {
        let id = `suggest-${signature([from, to])}`,
          suffix = 2;
        while (graph.connections.some(e => e.id === id)) id = `suggest-${signature([from, to])}-${suffix++}`;
        const gapMm = dot(sub(inputPoint, port.point), unit(port.axis));
        graph.connections.push({
          kind: 'path',
          id,
          from,
          to,
          gapMm,
          alignment: 'preserve',
          follow: false,
          inference: metadata(
            `${port.evidence}. Nearest forward saved aperture/facet; nominal geometry only, not traced reachability.`,
          ),
        });
        added.push(id);
      }
      successors(h, unit(port.axis), path);
    }
    if (queue.length) {
      warnings.add('Suggestion work bound reached; remaining connections require review.');
      queue.length = 0;
    }
  }
  try {
    process();
    // Conservative disconnected-lens fallback: seed their saved axis only. No
    // proximity-only or object-order link is added when that axis misses targets.
    const connected = new Set(graph.connections.flatMap(e => [e.from.node, e.to.node]));
    for (const node of graph.nodes)
      if (!connected.has(node.id) && items.some(i => i.node.id === node.id && i.kind === 'body'))
        node.ports
          .filter(p => !p.placementOnly && p.direction === 'output' && !p.inference)
          .slice(0, 2)
          .forEach(p => seedExisting(node, p));
    process();
  } catch (e) {
    warnings.add(e instanceof Error ? e.message : String(e));
  }
  validateGraph(d, graph);
  const connected = new Set(graph.connections.flatMap(e => [e.from.node, e.to.node]));
  const unconnectedNodeIds = graph.nodes.filter(n => !connected.has(n.id)).map(n => n.id);
  return {
    graph,
    addedConnectionIds: added,
    warnings: [...warnings],
    unconnectedNodeIds,
  };
}
