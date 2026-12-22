import type {Design, NscObject} from './model.ts';
import {nscPlacement} from './nsc-edit.ts';
import {unitScale} from './model.ts';

type Face = {
  radius: number;
  conic: number;
  clear: number;
  edge: number;
  asphere: number[];
};
type Lens = {
  object: NscObject;
  name: string;
  stem: string;
  front: Face;
  back: Face;
  thickness: number;
  parent: number;
  position: number[];
};
const sameFace = (a: Face, b: Face) =>
  a.radius === b.radius &&
  a.conic === b.conic &&
  a.clear === b.clear &&
  a.edge === b.edge &&
  a.asphere.every((v, i) => v === b.asphere[i]);
function lens(o: NscObject): Lens | undefined {
  if (!['NSC_SLEN', 'NSC_EVAS'].includes(o.type)) return;
  const name = o.comment.trim(),
    stem = name.replace(/\.\d+$/, '').trim();
  if (!stem || !/\p{L}/u.test(stem) || /^(?:standard\s+lens|even\s+asphere\s+lens)(?:\s+\d+)?$/i.test(stem))
    return;
  const p = new Map<number, number>();
  for (const entry of o.parameters) {
    const i = Number(entry.index),
      v = Number(entry.value.replace(/[dD]/g, 'e'));
    if (!Number.isInteger(i) || p.has(i) || !Number.isFinite(v)) return;
    p.set(i, v);
  }
  const get = (i: number) => p.get(i) ?? NaN;
  const surface = (back: boolean): Face =>
    o.type === 'NSC_SLEN'
      ? {
          radius: get(back ? 6 : 1),
          conic: get(back ? 7 : 2),
          clear: get(back ? 8 : 3),
          edge: get(back ? 9 : 4),
          asphere: Array(8).fill(0),
        }
      : {
          radius: get(back ? 15 : 5),
          conic: get(back ? 16 : 6),
          clear: get(back ? 26 : 1),
          edge: get(back ? 27 : 25),
          asphere: Array.from({length: 8}, (_, j) => get((back ? 17 : 7) + j)),
        };
  const front = surface(false),
    back = surface(true),
    thickness = get(o.type === 'NSC_SLEN' ? 5 : 2),
    placement = nscPlacement(o),
    parent = placement.reference < 0 ? o.index + placement.reference : placement.reference;
  if (
    !Number.isInteger(parent) ||
    parent < 0 ||
    parent >= o.index ||
    placement.position.length !== 6 ||
    !placement.position.every(Number.isFinite) ||
    !Number.isFinite(thickness) ||
    thickness <= 0 ||
    ['', 'AIR', 'MIRROR', 'ABSORB'].includes(placement.material.toUpperCase())
  )
    return;
  if (
    [front, back].some(
      f =>
        ![f.radius, f.conic, f.clear, f.edge, ...f.asphere].every(Number.isFinite) ||
        f.clear <= 0 ||
        f.edge < f.clear,
    )
  )
    return;
  return {
    object: o,
    name,
    stem,
    front,
    back,
    thickness,
    parent,
    position: placement.position,
  };
}
/** Fresh raw NSC import only. Recognize contact-linked, consistently named lens
 * chains as editing metadata; never rewrite/merge surfaces, media or references.
 * Saved graphs and even explicitly empty component metadata are user-owned.
 */
export function recognizeImportedComponents(d: Design): Design {
  if (
    d.mode !== 'NSC' ||
    !d.objects?.length ||
    d.opticalGraph !== undefined ||
    Object.hasOwn(d, 'nscComponents') ||
    !unitScale[d.units]
  )
    return d;
  const lenses = d.objects.map(lens).filter((x): x is Lens => !!x),
    byId = new Map(lenses.map(v => [v.object.index, v])),
    children = new Map<number, Lens[]>(),
    parents = new Map<number, number>();
  const tol = 1e-9 / unitScale[d.units];
  for (const child of lenses) {
    const parent = byId.get(child.parent);
    if (
      !parent ||
      parent.object.surface !== child.object.surface ||
      parent.stem.toUpperCase() !== child.stem.toUpperCase() ||
      !sameFace(parent.back, child.front)
    )
      continue;
    const p = child.position;
    if (
      Math.abs(p[0]) > tol ||
      Math.abs(p[1]) > tol ||
      Math.abs(p[2] - parent.thickness) > tol ||
      p.slice(3).some(a => Math.abs(a % 360) > 1e-12)
    )
      continue;
    const list = children.get(parent.object.index) ?? [];
    list.push(child);
    children.set(parent.object.index, list);
    parents.set(child.object.index, parent.object.index);
  }
  const groups: NonNullable<Design['nscComponents']> = [];
  for (const start of lenses) {
    if (parents.has(start.object.index) || !children.has(start.object.index)) continue;
    const members: Lens[] = [],
      pending = [start];
    let ambiguous = false;
    while (pending.length) {
      const current = pending.pop()!;
      members.push(current);
      const next = children.get(current.object.index) ?? [];
      if (next.length > 1) ambiguous = true;
      pending.push(...next);
    }
    if (ambiguous || members.length < 2) continue;
    groups.push({
      id: `recognized-lens-${start.object.surface}-${start.object.index}-${members.at(-1)!.object.index}`,
      name: start.stem,
      objects: members.map(v => v.object.index),
    });
  }
  return groups.length ? {...d, nscComponents: groups} : d;
}
