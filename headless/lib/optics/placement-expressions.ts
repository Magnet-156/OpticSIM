import type {Design, NscObject} from './model.ts';
import type {ViewFrame} from '../view-frame.ts';

/** Original operations, rather than a rounded world matrix. No object IDs survive. */
export type NscPlacementStep =
  | {kind: 'local'; values: string[]}
  | {kind: 'translation'; from: string[]; to: string[]}
  | {kind: 'world-translation'; offsetMm: string[]};
export type NscPlacementExpression = {units: string; reference: 0; pose: string[]; steps: NscPlacementStep[]};
type WithExpressions = Design & {nscPlacementExpressions?: Record<string, NscPlacementExpression>};
const numeric = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?$/;
const number = (v: string) => Number(v.replace(/[dD]/, 'e'));
const identity = () => [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];
const vector = (a: number[][], v: number[]) => a.map(row => row.reduce((sum, x, i) => sum + x * v[i], 0));
const multiply = (a: number[][], b: number[][]) =>
  a.map(row => [0, 1, 2].map(j => row.reduce((sum, v, k) => sum + v * b[k][j], 0)));
function record(o: NscObject, key: string) {
  const rows = o.raw.filter(l => l.trim().split(/\s+/)[0]?.toUpperCase() === key);
  if (rows.length !== 1) throw new Error(`Object ${o.index}: one ${key} record is required.`);
  return rows[0].trim().split(/\s+/).slice(1);
}
function values(v: unknown, n: number): asserts v is string[] {
  if (
    !Array.isArray(v) ||
    v.length !== n ||
    !v.every(x => typeof x === 'string' && x.length <= 128 && numeric.test(x) && Number.isFinite(number(x)))
  )
    throw new Error('Invalid preserved placement numeric tokens.');
}
function same(a: string, b: string) {
  return Object.is(number(a), number(b));
}
const keys = (v: object, wanted: string[]) =>
  Object.keys(v).length === wanted.length && wanted.every(k => Object.hasOwn(v, k));
export function placementPoseTokens(o: NscObject): string[] {
  const p = record(o, 'NSOP').slice(0, 6);
  values(p, 6);
  return p;
}
/** Validate saved metadata even when a changed pose makes an entry inactive. */
export function validatePlacementExpressions(d: Design): void {
  const map = (d as WithExpressions).nscPlacementExpressions;
  if (map === undefined) return;
  if (!map || typeof map !== 'object' || Array.isArray(map) || d.mode !== 'NSC')
    throw new Error('Invalid preserved placement map.');
  const ids = new Set(d.objects?.map(o => o.index));
  let count = 0;
  for (const [id, e] of Object.entries(map)) {
    if (
      !/^[1-9]\d*$/.test(id) ||
      !Number.isSafeInteger(Number(id)) ||
      !ids.has(Number(id)) ||
      !e ||
      typeof e !== 'object' ||
      Array.isArray(e) ||
      !keys(e, ['units', 'reference', 'pose', 'steps']) ||
      typeof e.units !== 'string' ||
      !['MM', 'CM', 'M', 'IN', 'INCH'].includes(e.units) ||
      e.reference !== 0
    )
      throw new Error('Invalid preserved placement identity or units.');
    values(e.pose, 6);
    if (!Array.isArray(e.steps) || !e.steps.length || e.steps.length > 4096)
      throw new Error('Invalid preserved placement expression length.');
    for (const s of e.steps) {
      if (++count > 65536 || !s || typeof s !== 'object' || Array.isArray(s))
        throw new Error('Invalid preserved placement expression.');
      if (s.kind === 'local' && keys(s, ['kind', 'values'])) values(s.values, 6);
      else if (s.kind === 'translation' && keys(s, ['kind', 'from', 'to'])) {
        values(s.from, 3);
        values(s.to, 3);
      } else if (s.kind === 'world-translation' && keys(s, ['kind', 'offsetMm'])) values(s.offsetMm, 3);
      else throw new Error('Unknown preserved placement operation.');
    }
  }
}
/** Called after validatePlacementExpressions. XYZ may change; rotation/ref/units may not. */
export function activePlacementExpression(d: Design, o: NscObject): NscPlacementExpression | undefined {
  const e = (d as WithExpressions).nscPlacementExpressions?.[String(o.index)];
  if (!e) return;
  const h = record(o, 'NSOH'),
    pose = placementPoseTokens(o);
  if (
    d.units.toUpperCase() !== e.units ||
    number(h[1]) !== 0 ||
    !pose.slice(3).every((v, i) => same(v, e.pose[i + 3]))
  )
    return;
  return e;
}
function translate(frame: ViewFrame, from: string[], to: string[], scale: number): ViewFrame {
  const delta = to.map((v, i) => (number(v) - number(from[i])) * scale);
  // Avoid even a signed-zero addition for an unchanged saved placement.
  return delta.every(v => v === 0)
    ? frame
    : {origin: frame.origin.map((v, i) => v + delta[i]), rotation: frame.rotation};
}
/** Use exactly the host's original local rotation construction and operation order. */
export function evaluatePlacementExpression(
  e: NscPlacementExpression,
  currentPose: string[],
  scale: number,
  rotation: (tilts: number[]) => number[][],
): ViewFrame {
  let frame: ViewFrame = {origin: [0, 0, 0], rotation: identity()};
  for (const s of e.steps) {
    if (s.kind === 'world-translation') {
      const delta = s.offsetMm.map(number);
      if (delta.some(v => v !== 0))
        frame = {origin: frame.origin.map((v, i) => v + delta[i]), rotation: frame.rotation};
      continue;
    }
    if (s.kind === 'translation') {
      frame = translate(frame, s.from, s.to, scale);
      continue;
    }
    const p = s.values.map(number),
      offset = vector(
        frame.rotation,
        p.slice(0, 3).map(v => v * scale),
      );
    frame = {
      origin: frame.origin.map((v, i) => v + offset[i]),
      rotation: multiply(frame.rotation, rotation(p.slice(3))),
    };
  }
  frame = translate(frame, e.pose.slice(0, 3), currentPose.slice(0, 3), scale);
  if (!frame.origin.every(Number.isFinite) || !frame.rotation.every(row => row.every(Number.isFinite)))
    throw new Error('Preserved placement produced a nonfinite frame.');
  return frame;
}
/** Capture the current ordered chain, including a previously flattened ancestor. */
export function capturePlacementExpression(d: Design, id: number): NscPlacementStep[] {
  validatePlacementExpressions(d);
  const byId = new Map(d.objects?.map(o => [o.index, o])),
    seen = new Set<number>();
  function visit(index: number): NscPlacementStep[] {
    if (index === 0) return [];
    const o = byId.get(index);
    if (!o || seen.has(index)) throw new Error('Invalid preserved placement reference chain.');
    seen.add(index);
    const pose = placementPoseTokens(o),
      e = activePlacementExpression(d, o);
    let result: NscPlacementStep[];
    if (e) {
      result = e.steps.map(s =>
        s.kind === 'local'
          ? {kind: 'local', values: [...s.values]}
          : s.kind === 'translation'
            ? {kind: 'translation', from: [...s.from], to: [...s.to]}
            : {kind: 'world-translation', offsetMm: [...s.offsetMm]},
      );
      if (pose.slice(0, 3).some((v, i) => !same(v, e.pose[i])))
        result.push({kind: 'translation', from: e.pose.slice(0, 3), to: pose.slice(0, 3)});
    } else {
      const reference = number(record(o, 'NSOH')[1]),
        ref = reference < 0 ? index + reference : reference;
      if (!Number.isSafeInteger(ref) || ref < 0 || ref >= index)
        throw new Error('Invalid preserved placement reference chain.');
      result = [...visit(ref), {kind: 'local', values: pose}];
    }
    if (result.length > 4096) throw new Error('Preserved placement expression is too long.');
    return result;
  }
  return visit(id);
}
