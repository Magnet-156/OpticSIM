import type {Design, NscComponent} from './model.ts';
import {validateFiberBundle} from './fiber-bundle-layout.ts';
import {nscPlacement, nscTypes, nscFaceCoatings} from './nsc-edit.ts';

/** Active top-level groups own objects. Nested records are scoped provenance
 * snapshots, so their supplier IDs may repeat in different branches/copies. */
export function componentRecords(components: NscComponent[]): NscComponent[] {
  if (!Array.isArray(components)) throw new Error('Invalid component groups.');
  const records: NscComponent[] = [],
    path = new Set<NscComponent>();
  const visit = (part: NscComponent, depth: number) => {
    if (!part || typeof part !== 'object' || depth > 32 || path.has(part))
      throw new Error('Invalid or excessively nested component provenance.');
    records.push(part);
    path.add(part);
    if (part.constituents !== undefined) {
      if (!Array.isArray(part.constituents) || !part.constituents.length)
        throw new Error('Invalid component constituents.');
      for (const child of part.constituents) visit(child, depth + 1);
    }
    path.delete(part);
  };
  for (const part of components) visit(part, 0);
  return records;
}
export function validateComponents(d: Design): NscComponent[] {
  const components = d.nscComponents ?? [],
    records = componentRecords(components);
  const objects = new Set(d.objects?.map(o => o.index));
  for (const part of records) {
    if (
      typeof part.id !== 'string' ||
      !part.id ||
      typeof part.name !== 'string' ||
      !Array.isArray(part.objects) ||
      !part.objects.length
    )
      throw new Error('Invalid component group.');
    const owned = new Set<number>();
    for (const id of part.objects) {
      if (!Number.isSafeInteger(id) || !objects.has(id) || owned.has(id))
        throw new Error('Each component object must belong to one valid group.');
      owned.add(id);
    }
    if (part.fiberBundle) {
      const f = part.fiberBundle;
      validateFiberBundle(f.spec);
      if (
        f.anchor !== part.objects[0] ||
        d.objects?.find(o => o.index === f.anchor)?.type !== 'NSC_NULL' ||
        !f.coreObjects ||
        Object.keys(f.coreObjects).length !== f.spec.cores.length
      )
        throw new Error('Invalid fiber bundle anchor or core map.');
      const coreIds = f.spec.cores.map(c => f.coreObjects[c.id]);
      if (
        new Set(coreIds).size !== coreIds.length ||
        coreIds.some(id => id === f.anchor || !owned.has(id)) ||
        owned.size !== coreIds.length + 1
      )
        throw new Error('Fiber cores must map to distinct owned objects.');
      for (const c of f.spec.cores) {
        const type = d.objects?.find(o => o.index === f.coreObjects[c.id])?.type;
        if (type !== (c.role === 'emitter' ? 'NSC_SR2A' : c.role === 'collector' ? 'NSC_DETE' : 'NSC_NULL'))
          throw new Error('Fiber core role and object type disagree. Use the bundle editor to change roles.');
      }
    }
    if (part.constituents) {
      const covered = new Set<number>(),
        ids = new Set<string>();
      for (const child of part.constituents) {
        if (ids.has(child.id)) throw new Error('Component constituents need distinct local identities.');
        ids.add(child.id);
        if (!Array.isArray(child.objects)) throw new Error('Invalid component constituents.');
        for (const id of child.objects) {
          if (!owned.has(id) || covered.has(id))
            throw new Error('Component constituents must partition their parent objects.');
          covered.add(id);
        }
      }
      if (covered.size !== owned.size)
        throw new Error('Component constituents must partition their parent objects.');
    }
  }
  const used = new Set<number>(),
    ids = new Set<string>();
  for (const part of components) {
    if (ids.has(part.id)) throw new Error('Invalid component group.');
    ids.add(part.id);
    for (const id of part.objects) {
      if (used.has(id)) throw new Error('Each component object must belong to one valid group.');
      used.add(id);
    }
  }
  return components;
}
/** Rewrite every live object reference while preserving scoped supplier identities. */
export function remapComponentObjects(part: NscComponent, map: Map<number, number>): NscComponent {
  const objects = part.objects.map(id => {
    const next = map.get(id);
    if (next === undefined) throw new Error('Missing object while remapping component provenance.');
    return next;
  });
  return {
    ...part,
    objects,
    ...(part.fiberBundle
      ? {
          fiberBundle: {
            ...part.fiberBundle,
            anchor: map.get(part.fiberBundle.anchor)!,
            coreObjects: Object.fromEntries(
              Object.entries(part.fiberBundle.coreObjects).map(([id, o]) => [id, map.get(o)!]),
            ),
          },
        }
      : {}),
    ...(part.constituents
      ? {constituents: part.constituents.map(child => remapComponentObjects(child, map))}
      : {}),
  };
}
export type ComponentPart = NscComponent & {anchor: number; uncoated?: boolean};
export function componentParts(d: Design): ComponentPart[] {
  const groups = validateComponents(d),
    used = new Set(groups.flatMap(c => c.objects));
  return [
    ...groups.map(c => ({
      ...c,
      anchor: c.objects[0],
      uncoated:
        componentRecords([c]).some(p => p.coatingMode === 'uncoated') &&
        (d.objects ?? [])
          .filter(o => c.objects.includes(o.index))
          .flatMap(nscFaceCoatings)
          .every(f => ['NONE', '_NONE_', ''].includes(f.name.toUpperCase())),
    })),
    ...(d.objects ?? [])
      .filter(o => !used.has(o.index))
      .map(o => ({
        id: `object-${o.index}`,
        name: o.comment || `${nscTypes[o.type] ?? o.type} ${o.index}`,
        objects: [o.index],
        anchor: o.index,
      })),
  ].sort((a, b) => a.anchor - b.anchor);
}
export function selectPart(current: number[], part: number[], additive = false) {
  if (!additive) return [...part];
  if (part.every(id => current.includes(id))) {
    const next = current.filter(id => !part.includes(id));
    return next.length ? next : current;
  }
  return [...current.filter(id => !part.includes(id)), ...part];
}
/** Include inherited descendants when reference-linked movement is enabled. */
export function movementObjects(d: Design, selected: number[], isolate: boolean) {
  const ids = new Set(selected);
  if (isolate) return [...ids];
  for (const o of d.objects ?? []) {
    const p = nscPlacement(o),
      ref = p.reference < 0 ? o.index + p.reference : p.reference;
    if (ids.has(ref)) ids.add(o.index);
  }
  return [...ids];
}
