import type {Design} from './model.ts';

/** Saved sampling offsets are independent of NSC row numbers. They identify
 * random streams only; no source positions, rays or propagated results are cached. */
export function sourceSeedOffsets(d: Design): Record<string, number> {
  const ids = (d.objects ?? []).filter(o => o.type === 'NSC_SR2A').map(o => o.index);
  if (ids.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(ids).size !== ids.length)
    throw new Error('Source objects require unique positive integer identities.');
  const raw = d.nscSourceSeeds,
    output: Record<string, number> = {},
    used = new Set<number>(),
    inventory = new Set(ids);
  if (raw !== undefined) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
      throw new Error('Saved source sampling identities must be an object.');
    for (const [key, value] of Object.entries(raw)) {
      if (!/^[1-9]\d*$/.test(key) || !Number.isSafeInteger(Number(key)) || !inventory.has(Number(key)))
        throw new Error(`Saved source sampling identity ${key} does not belong to an existing source.`);
      if (!Number.isSafeInteger(value) || value < 0 || used.has(value))
        throw new Error('Saved source sampling offsets must be unique nonnegative safe integers.');
      output[key] = value === 0 ? 0 : value;
      used.add(value);
    }
  }
  let next = 0;
  for (const id of ids) next = Math.max(next, id);
  for (const value of used) next = Math.max(next, value);
  for (const id of ids)
    if (!Object.hasOwn(output, String(id))) {
      let value = id;
      if (used.has(value)) {
        do {
          next++;
          if (!Number.isSafeInteger(next))
            throw new Error('No exact source sampling identity remains available.');
        } while (used.has(next));
        value = next;
      }
      output[id] = value;
      used.add(value);
    }
  return output;
}

/** Validate and complete an explicit saved map. Legacy files retain their exact
 * seed+row convention and need no new metadata until a row identity changes. */
export function normalizeNscSourceSeeds(d: Design): Design {
  const offsets = sourceSeedOffsets(d);
  if (d.nscSourceSeeds === undefined) return d;
  const keys = Object.keys(offsets),
    prior = Object.keys(d.nscSourceSeeds);
  return keys.length === prior.length && keys.every(k => Object.is(offsets[k], d.nscSourceSeeds![k]))
    ? d
    : {...d, nscSourceSeeds: offsets};
}

/** Carry surviving source identities through an edit. Supply the old-to-new row
 * map when rows are renumbered. Appended copies/new sources get unused streams. */
export function carryNscSourceSeeds(before: Design, after: Design, indexMap?: Map<number, number>): Design {
  const old = sourceSeedOffsets(before),
    present = new Set((after.objects ?? []).filter(o => o.type === 'NSC_SR2A').map(o => o.index)),
    saved: Record<string, number> = {};
  for (const [key, value] of Object.entries(old)) {
    const id = indexMap ? indexMap.get(Number(key)) : Number(key);
    if (id !== undefined && present.has(id)) {
      if (Object.hasOwn(saved, String(id))) throw new Error('Source row remapping is not one-to-one.');
      saved[id] = value;
    }
  }
  const offsets = sourceSeedOffsets({...after, nscSourceSeeds: saved});
  if (
    before.nscSourceSeeds === undefined &&
    after.nscSourceSeeds === undefined &&
    Object.entries(offsets).every(([key, value]) => Number(key) === value)
  )
    return after;
  return {...after, nscSourceSeeds: offsets};
}

export function nscSourceTraceSeed(d: Design, object: number, seed: number): number {
  if (!Number.isSafeInteger(seed) || seed < 0 || seed >= 2 ** 32) throw new Error('Invalid trace seed.');
  const offsets = sourceSeedOffsets(d);
  if (!Object.hasOwn(offsets, String(object))) throw new Error('Choose an existing source.');
  const combined = seed + offsets[object];
  if (!Number.isSafeInteger(combined))
    throw new Error('The source and trace seeds exceed exact integer transport.');
  return combined;
}
