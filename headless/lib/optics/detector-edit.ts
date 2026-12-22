import {addNscObject, editNscObject, nscPlacement, nscRecord} from './nsc-edit.ts';
import {translateObjectPositions, translateObjectPosition} from './placement-request.mjs';
import type {Design, NscObject} from './model.ts';
import type {ViewGeometry} from '../view-frame.ts';
export const modelMillimetres = (d: Design) =>
  ({MM: 1, CM: 10, M: 1000, IN: 25.4, INCH: 25.4})[d.units.toUpperCase()] ?? NaN;
export function componentCanMove(o: NscObject) {
  return nscRecord(o, 'NSOW').every(v => Number(v) === 0) && nscRecord(o, 'NSOO').every(v => Number(v) === 0);
}
export function componentWorldPosition(d: Design, o: NscObject, world: number[], geometry: ViewGeometry[]) {
  if (!componentCanMove(o)) throw new Error('Resolve the component placement pickups before moving it.');
  if (world.length !== 3 || !world.every(Number.isFinite)) throw new Error('Use three finite coordinates.');
  const p = nscPlacement(o),
    ref = p.reference < 0 ? o.index + p.reference : p.reference,
    s = modelMillimetres(d);
  if (!Number.isFinite(s)) throw new Error('Component placement requires supported model units.');
  const frame = geometry.find(g => g.object === ref);
  if (ref && (!frame?.origin || !frame.rotation))
    throw new Error('Wait for the component reference geometry to finish loading.');
  const local = ref
    ? [0, 1, 2].map(
        a => frame!.rotation!.reduce((sum, row, i) => sum + row[a] * (world[i] - frame!.origin![i]), 0) / s,
      )
    : world.map(v => v / s);
  try {
    return translateObjectPosition(d, o.index, local);
  } catch {
    // Imported record spellings outside the optional fast path still use the
    // established editor and full preparation, with the same requested pose.
    return editNscObject(d, o, {position: [...local, ...p.position.slice(3, 6)]});
  }
}

/** One rigid world translation. Isolated movement holds all unselected origins fixed. */
export function translateComponents(
  d: Design,
  selectedIds: number[],
  delta: number[],
  geometry: ViewGeometry[],
  isolate: boolean,
): Design {
  if (
    !Array.isArray(delta) ||
    delta.length !== 3 ||
    ![0, 1, 2].every(i => Number.isFinite(delta[i])) ||
    typeof isolate !== 'boolean'
  )
    throw new Error('Use a finite world translation and an isolation mode.');
  if (!Array.isArray(selectedIds)) throw new Error('Select components to move.');
  if (!selectedIds.length) return d;
  if (d.mode !== 'NSC' || !d.objects?.length)
    throw new Error('Group movement requires a non-sequential model.');
  const objects = d.objects,
    byId = new Map(objects.map(o => [o.index, o])),
    selected = new Set(selectedIds),
    scale = modelMillimetres(d);
  if (
    byId.size !== objects.length ||
    objects.some(o => !Number.isSafeInteger(o.index) || o.index < 1) ||
    selectedIds.some(id => !Number.isSafeInteger(id) || !byId.has(id))
  )
    throw new Error('Select valid, uniquely identified components.');
  if (!Number.isFinite(scale)) throw new Error('Component placement requires supported model units.');
  if (delta.every(v => v === 0)) return d;
  const shifts = new Map<number, boolean>([[0, false]]),
    positions: {object: number; xyz: [number, number, number]}[] = [],
    changed: {object: NscObject; xyz: [number, number, number]; tilts: number[]}[] = [];
  const rotations = new Map<number, number[][]>();
  const referenceRotation = (id: number) => {
    const cached = rotations.get(id);
    if (cached) return cached;
    const frames = geometry.filter(g => g.object === id),
      R = frames[0]?.rotation;
    if (
      frames.length !== 1 ||
      !R ||
      R.length !== 3 ||
      !R.every(row => Array.isArray(row) && row.length === 3 && [0, 1, 2].every(i => Number.isFinite(row[i])))
    )
      throw new Error(`Wait for component ${id}'s reference geometry to finish loading.`);
    for (let a = 0; a < 3; a++)
      for (let b = 0; b < 3; b++)
        if (Math.abs(R.reduce((sum, row) => sum + row[a] * row[b], 0) - (a === b ? 1 : 0)) > 1e-10)
          throw new Error(`Component ${id} has an invalid reference rotation.`);
    rotations.set(id, R);
    return R;
  };
  // Preflight every edge before editing anything. An isolated unselected child
  // can require compensation, while selected parent+child must not move twice.
  for (const object of objects) {
    const p = nscPlacement(object),
      ref = p.reference < 0 ? object.index + p.reference : p.reference;
    if (
      !Number.isInteger(p.reference) ||
      ref < 0 ||
      ref >= object.index ||
      !shifts.has(ref) ||
      p.position.length !== 6 ||
      !p.position.every(Number.isFinite)
    )
      throw new Error(`Component ${object.index} has an invalid placement or reference.`);
    const parentMoves = shifts.get(ref)!,
      moves = selected.has(object.index) || (!isolate && parentMoves);
    shifts.set(object.index, moves);
    let xyz = p.position.slice(0, 3) as [number, number, number];
    if (moves !== parentMoves) {
      const sign = moves ? 1 : -1,
        R = ref ? referenceRotation(ref) : null;
      // Equivalent to backsolving against the parent's target world frame, without
      // subtracting large origins. Zero relative shifts preserve local XYZ exactly.
      const offset = [0, 1, 2].map(
        a => (sign * (R ? R.reduce((sum, row, i) => sum + row[a] * delta[i], 0) : delta[a])) / scale,
      );
      xyz = xyz.map((v, a) => (offset[a] === 0 ? v : v + offset[a])) as [number, number, number];
      if (!xyz.every(Number.isFinite))
        throw new Error('The translated component coordinates are not finite.');
      if (xyz.some((v, a) => !Object.is(v, p.position[a]))) {
        if (!componentCanMove(object))
          throw new Error(
            `Resolve component ${object.index}'s placement pickups before moving this selection.`,
          );
        changed.push({object, xyz, tilts: p.position.slice(3, 6)});
      }
    }
    positions.push({object: object.index, xyz});
  }
  if (!changed.length) return d;
  let next: Design;
  try {
    next = translateObjectPositions(d, positions);
  } catch (error) {
    // The strict transport path accepts canonical NSOP spelling. Preserve the
    // established full-editor route for lowercase/mixed-case imported records.
    const noncanonical = objects.some(o =>
      o.raw.some(line => {
        const key = line.trim().split(/\s+/, 1)[0];
        return key?.toUpperCase() === 'NSOP' && key !== 'NSOP';
      }),
    );
    if (!noncanonical) throw error;
    next = d;
    for (const item of changed)
      next = editNscObject(next, item.object, {position: [...item.xyz, ...item.tilts]});
  }
  return next;
}
export function addDetector(d: Design, world = [0, 0, 0]) {
  const s = modelMillimetres(d);
  if (!Number.isFinite(s) || world.length !== 3 || !world.every(Number.isFinite))
    throw new Error('Use three finite detector coordinates in supported model units.');
  let next = addNscObject(d, 'NSC_DETE');
  const object = next.objects!.at(-1)!;
  next = editNscObject(next, object, {position: [...world.map(v => v / s), 0, 0, 0]});
  for (const index of ['1', '2']) next = editNscObject(next, object, {parameter: {index, value: 2.5 / s}});
  return next;
}
/** Orthographic dragging changes the two visible coordinates and retains depth. */
export function moveInView(origin: number[], delta: number[], basis: number[][]) {
  return origin.map((v, i) => v + delta[0] * basis[0][i] + delta[1] * basis[1][i]);
}

export function detectorCanMove(o: NscObject) {
  return o.type === 'NSC_DETE' && componentCanMove(o);
}
export const detectorWorldPosition = componentWorldPosition;

/** Editing frames follow current translations, independently of the last traced snapshot. */
export function componentEditingFrames(d: Design, baseline: Design, geometry: ViewGeometry[]) {
  if (d.units !== baseline.units || d.objects?.length !== baseline.objects?.length) return [];
  const scale = modelMillimetres(d),
    frames = new Map<number, ViewGeometry>();
  if (!Number.isFinite(scale)) return [];
  for (let i = 0; i < (d.objects?.length ?? 0); i++) {
    const o = d.objects![i],
      old = baseline.objects![i],
      p = nscPlacement(o),
      q = nscPlacement(old);
    if (
      o.index !== old.index ||
      o.surface !== old.surface ||
      p.reference !== q.reference ||
      p.position.slice(3).some((v, a) => v !== q.position[a + 3])
    )
      return [];
    const measured = geometry.find(g => g.object === o.index);
    if (!measured?.rotation) return [];
    const ref = p.reference < 0 ? o.index + p.reference : p.reference,
      parent = frames.get(ref);
    if (ref && !parent?.rotation) return [];
    const local = p.position.slice(0, 3).map(v => v * scale);
    const origin = ref
      ? parent!.rotation!.map(
          (row, a) => row.reduce((sum, v, b) => sum + v * local[b], 0) + parent!.origin![a],
        )
      : local;
    frames.set(o.index, {...measured, origin});
  }
  return [...frames.values()];
}
