import {componentRecords} from './component-parts.ts';
import type {Design} from './model.ts';
import {componentFrames} from './component-placement.ts';
import type {ViewFrame, ViewGeometry} from '../view-frame.ts';

export type GeometrySnapshot = {design: Design; geometry: ViewGeometry[]};
const identity = (d: Design) => d.originalSource ?? d.source;
const numeric = (s: string) => Number(s.replace(/[dD]/, 'e'));
const ignored = new Set([
  'objects',
  'source',
  'originalSource',
  'nscPlacementExpressions',
  'opticalAnalysis',
  'opticalGraph',
  'nscWorkspace',
  'nscComponents',
  'issues',
  'nscSourceSeeds',
  'nscCoatingRestore',
  'motion',
]);
const shapeKeys = new WeakMap<Design, string | null>();
function placementRows(text: string) {
  return text
    .split(/\r\n|\r|\n/)
    .filter(line => /^\s*NSOP(?:\s|$)/i.test(line))
    .map(line => line.trim().split(/\s+/));
}
function stripPose(text: string) {
  return text.replace(
    /^([ \t]*NSOP)\s+([^\r\n]*)/gim,
    (_line, head, rest) => `${head} <pose> ${rest.trim().split(/\s+/).slice(6).join(' ')}`,
  );
}

/** Conservative shape signature: every unknown/global/object record and every
 * dependency content stays in the key. Only the six NSOP pose numbers and
 * explicit nonphysical metadata are excluded. Never infer a primitive shape. */
export function geometryShapeSignature(d: Design): string | null {
  if (shapeKeys.has(d)) return shapeKeys.get(d)!;
  let key: string | null = null;
  try {
    if (d.mode !== 'NSC' || !d.source || !d.objects?.length) throw new Error('NSC source required');
    const sourceRows = placementRows(d.source.text);
    if (sourceRows.length !== d.objects.length) throw new Error('Source/object placement mismatch');
    for (const [i, o] of d.objects.entries()) {
      const rows = placementRows(o.raw.join('\n'));
      if (rows.length !== 1 || rows[0].length < 7 || sourceRows[i].length < 7)
        throw new Error('Invalid placement');
      const a = rows[0].slice(1, 7).map(numeric),
        b = sourceRows[i].slice(1, 7).map(numeric);
      if (!a.every(Number.isFinite) || !b.every(Number.isFinite) || a.some((v, j) => v !== b[j]))
        throw new Error('Source/object pose mismatch');
    }
    const global = Object.fromEntries(Object.entries(d).filter(([k]) => !ignored.has(k)));
    key = JSON.stringify({
      fiber: componentRecords(d.nscComponents ?? []).flatMap(p => (p.fiberBundle ? [p.fiberBundle] : [])),
      global,
      source: {...d.source, text: stripPose(d.source.text)},
      objects: d.objects.map(o => ({...o, raw: o.raw.map(stripPose)})),
    });
  } catch {
    key = null;
  }
  shapeKeys.set(d, key);
  return key;
}
const finite3 = (p: unknown): p is number[] => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite);
const validFrame = (f: Partial<ViewFrame> | undefined): f is ViewFrame =>
  !!f &&
  finite3(f.origin) &&
  Array.isArray(f.rotation) &&
  f.rotation.length === 3 &&
  f.rotation.every(finite3);
const sameFrame = (a: ViewFrame, b: ViewFrame) =>
  a.origin.every((v, i) => Object.is(v, b.origin[i])) &&
  a.rotation.every((row, i) => row.every((v, j) => Object.is(v, b.rotation[i][j])));
const agreesWithModel = (a: ViewFrame, b: ViewFrame) =>
  a.origin.every((v, i) => Math.abs(v - b.origin[i]) <= 1e-9 + Math.abs(v) * 1e-13) &&
  a.rotation.every((row, i) => row.every((v, j) => Math.abs(v - b.rotation[i][j]) <= 1e-11));

/** Same rigid-point transform as SpatialViewport.previewDrawing: measured old
 * world -> old local using R transpose -> requested world using the new R.
 * Keeping imported wire vertices avoids replacing custom volumes by boxes. */
export function rigidGeometryPoint(point: number[], old: ViewFrame, next: ViewFrame): number[] {
  const local = [0, 1, 2].map(a =>
    old.rotation.reduce((sum, row, b) => sum + row[a] * (point[b] - old.origin[b]), 0),
  );
  return next.rotation.map((row, a) => next.origin[a] + row.reduce((sum, v, b) => sum + v * local[b], 0));
}

/** Return null when cached geometry cannot safely describe the current shape.
 * This transports drawings and landmarks only; it never transports optical
 * paths, beam moments, detector values, or a completed physics audit. */
export function rebaseGeometrySnapshot(snapshot: GeometrySnapshot, current: Design): GeometrySnapshot | null {
  const oldKey = geometryShapeSignature(snapshot.design),
    newKey = geometryShapeSignature(current);
  if (!identity(current) || identity(snapshot.design) !== identity(current) || !oldKey || oldKey !== newKey)
    return null;
  try {
    const oldFrames = componentFrames(snapshot.design),
      frames = componentFrames(current),
      seen = new Set<number>();
    for (const g of snapshot.geometry) {
      const old = oldFrames.get(g.object),
        next = frames.get(g.object),
        o = snapshot.design.objects!.find(o => o.index === g.object);
      if (
        seen.has(g.object) ||
        !o ||
        g.type !== o.type ||
        !validFrame(g) ||
        !validFrame(old) ||
        !validFrame(next) ||
        !agreesWithModel(g, old) ||
        g.lines.some(line => line.some(p => !finite3(p))) ||
        g.references?.some(r => !finite3(r.point))
      )
        return null;
      seen.add(g.object);
    }
    if (current === snapshot.design) return snapshot;
    const geometry = snapshot.geometry.map(g => {
      const next = frames.get(g.object)!;
      if (sameFrame(g as ViewFrame, next)) return g;
      const point = (p: number[]) => rigidGeometryPoint(p, g as ViewFrame, next);
      return {
        ...g,
        origin: [...next.origin],
        rotation: next.rotation.map(row => [...row]),
        lines: g.lines.map(line => line.map(point)),
        references: g.references?.map(r => ({...r, point: point(r.point)})),
      };
    });
    return {design: current, geometry};
  } catch {
    return null;
  }
}

/** Keep one accepted geometry snapshot across result/audit invalidation. The
 * per-design weak cache avoids retransforming all vertices on unrelated renders.
 * capture/clear are for accepted-result/inspection handlers, not render effects. */
export function createGeometryContinuityCache() {
  let accepted: GeometrySnapshot | null = null,
    mapped = new WeakMap<Design, GeometrySnapshot | null>();
  return {
    capture(design: Design, geometry: ViewGeometry[]): boolean {
      if (accepted?.design === design && accepted.geometry === geometry) return true;
      const snapshot = {design, geometry};
      if (!geometry.length || !rebaseGeometrySnapshot(snapshot, design)) return false;
      accepted = snapshot;
      mapped = new WeakMap();
      mapped.set(design, snapshot);
      return true;
    },
    forDesign(design: Design): GeometrySnapshot | null {
      if (!accepted) return null;
      if (mapped.has(design)) return mapped.get(design)!;
      const next = rebaseGeometrySnapshot(accepted, design);
      mapped.set(design, next);
      return next;
    },
    clear() {
      accepted = null;
      mapped = new WeakMap();
    },
  };
}
