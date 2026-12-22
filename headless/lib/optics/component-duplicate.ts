import {copyPlacementExpressions} from './placement-expression-carry.ts';
import {parseZmx} from './files.ts';
import {carryNscSourceSeeds} from './source-seeds.ts';
import {nscPlacement, nscRecord, nscFaceCoatings, nscTypes} from './nsc-edit.ts';
import {componentFrames, placementAngles} from './component-placement.ts';
import {validateComponents, remapComponentObjects} from './component-parts.ts';
import {modelMillimetres} from './detector-edit.ts';
import {nscWorkspaceSettings} from './nsc-workspace.ts';
import type {Design, NscObject} from './model.ts';

const num = (s: string) => Number(s.replace(/[dD]/g, 'e'));
const words = (line: string) => line.trim().split(/\s+/);
const fixed = (extra: string[]) =>
  !extra.length ||
  (extra.length === 6 &&
    extra[5] === '""' &&
    extra.slice(0, 5).every((v, i) => num(v) === [0, 0, 1, 0, 0][i]));
const allowedRecords = new Set('NSOH NSOP NSOV NSOW NSOS NSOO NSOD NSCS NSOQ NSOA NSOU NSOF'.split(' '));
// Same index-bearing record gates as deletion. Appending can make a formerly
// absent relative/last-object target exist, so unknown routing anywhere blocks.
function requireNoHiddenReferences(o: NscObject) {
  if (!nscTypes[o.type])
    throw new Error(`Object ${o.index}: its object-reference parameters need support before duplication.`);
  if (
    nscRecord(o, 'NSOW').some(v => num(v) !== 0) ||
    nscRecord(o, 'NSOO').some(v => num(v) !== 0) ||
    nscRecord(o, 'NSOQ').some(v => v !== '""') ||
    o.parameters.some(p => !fixed(p.extra))
  )
    throw new Error(`Object ${o.index}: resolve pickups or expressions before duplication.`);
  const u = nscRecord(o, 'NSOU');
  if (u.length && (u.length !== 12 || [...u.slice(0, 7), ...u.slice(10)].some(v => num(v) !== 0)))
    throw new Error(`Object ${o.index}: resolve placement or material solves before duplication.`);
  for (const line of o.raw) {
    const a = words(line),
      key = a[0].toUpperCase();
    if (!allowedRecords.has(key))
      throw new Error(
        `Object ${o.index}: ${key} may contain object references; duplication requires a verified mapping.`,
      );
    if (key !== 'NSCS') continue;
    const code = num(a[1]),
      tail = a.slice(2),
      v = tail.map(num);
    const nonref = [1, 2, 4, 6, 7, 8, 10, 11, 22].includes(code);
    const emptyRouting =
      ([20, 23].includes(code) && !tail.length) || (code === 21 && v.length === 10 && v.every(n => n === 0));
    const inactiveImportance =
      code === 24 &&
      ((v.length === 2 && v.every(n => n === 0)) ||
        (v.length === 4 &&
          Number.isInteger(v[0]) &&
          v[0] >= 1 &&
          v[0] <= 6 &&
          v[1] === 0 &&
          v[2] === 0 &&
          v[3] === 1));
    if (!nonref && !emptyRouting && !inactiveImportance)
      throw new Error(
        `Object ${o.index}: active or unknown routing NSCS ${code} needs explicit remapping before duplication.`,
      );
  }
}
function replaceTokens(line: string, changes: Map<number, string>) {
  const spans = [...line.matchAll(/\S+/g)];
  for (const [i, value] of [...changes].sort((a, b) => b[0] - a[0])) {
    const p = spans[i];
    if (!p) throw new Error('Incomplete object placement record.');
    if (p[0] !== value) line = line.slice(0, p.index) + value + line.slice(p.index! + p[0].length);
  }
  return line;
}
const format = (n: number) => {
  if (!Number.isFinite(n)) throw new Error('Duplicated placement is not finite.');
  return Object.is(n, -0) ? '-0' : String(n);
};

/** Expand partial imported-part selection; graph assemblies are supplied as IDs. */
export function componentDuplicationIds(d: Design, selected: number[]): number[] {
  if (
    !Array.isArray(selected) ||
    selected.some(id => !Number.isSafeInteger(id) || !d.objects?.some(o => o.index === id))
  )
    throw new Error('Select existing component objects.');
  const ids = new Set(selected);
  for (const part of validateComponents(d))
    if (part.objects.some(id => ids.has(id))) part.objects.forEach(id => ids.add(id));
  return [...ids].sort((a, b) => a - b);
}

/** Append exact object records, remapping internal references. External coordinate
 * parents detach to world at the same pose; no original object is moved or edited.
 * A nonzero external containing-object link requires its container in the copy.
 * The caller owns graph cloning, one undo commit, and trace invalidation.
 */
export function duplicateObjects(d: Design, selected: number[], offsetMm: number[] = [0, 0, 0]) {
  if (!Array.isArray(offsetMm) || offsetMm.length !== 3 || !offsetMm.every(Number.isFinite))
    throw new Error('Use a finite three-coordinate duplication offset in millimetres.');
  const ids = componentDuplicationIds(d, selected),
    indexMap = new Map<number, number>(),
    componentIdMap = new Map<string, string>();
  if (!ids.length) return {design: d, indexMap, componentIdMap, newIds: [] as number[]};
  if (d.mode !== 'NSC' || !d.source || !d.objects?.length)
    throw new Error('Duplicate components in a pure non-sequential system.');
  const objects = d.objects,
    surface = objects[0].surface,
    chosen = new Set(ids),
    scale = modelMillimetres(d),
    parts = validateComponents(d);
  if (objects.some((o, i) => o.index !== i + 1 || o.surface !== surface))
    throw new Error('Duplication currently supports one consecutive object group.');
  for (const o of objects) requireNoHiddenReferences(o);
  ids.forEach((id, i) => indexMap.set(id, objects.length + i + 1));
  const frames = componentFrames(d),
    references = new Map<number, [number, number]>(),
    poses = new Map<number, number[]>();
  for (const o of objects.filter(o => chosen.has(o.index))) {
    const p = nscPlacement(o),
      ref = p.reference < 0 ? o.index + p.reference : p.reference,
      inside = p.inside;
    if (!Number.isSafeInteger(inside) || inside < 0 || inside >= o.index)
      throw new Error(`Object ${o.index}: invalid containing-object reference.`);
    if (inside && !chosen.has(inside))
      throw new Error(
        `Object ${o.index}: include containing object ${inside} when duplicating this assembly.`,
      );
    const mappedRef = indexMap.get(ref) ?? 0,
      newRef = p.reference < 0 && mappedRef ? mappedRef - indexMap.get(o.index)! : mappedRef;
    references.set(o.index, [newRef, inside ? indexMap.get(inside)! : 0]);
    if (!mappedRef) {
      const frame = frames.get(o.index)!,
        xyz = ref
          ? frame.origin.map((v, i) => (v + offsetMm[i]) / scale)
          : p.position.slice(0, 3).map((v, i) => (offsetMm[i] === 0 ? v : v + offsetMm[i] / scale));
      // A world-referenced copy can keep its original six tokens when unchanged.
      const angles = ref ? placementAngles(frame.rotation, p.position.slice(3)) : p.position.slice(3);
      poses.set(o.index, [...xyz, ...angles]);
    }
  }
  const lines = d.source.text.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g)!.filter(Boolean),
    ranges: {start: number; end: number}[] = [];
  let current = -1;
  for (let i = 0; i < lines.length; i++) {
    const key = words(lines[i])[0].toUpperCase();
    if (key === 'NSOH') {
      if (current >= 0) ranges[current].end = i;
      ranges.push({start: i, end: lines.length});
      current = ranges.length - 1;
    } else if (current >= 0 && key && !/^NS[A-Z0-9]+$/.test(key)) {
      ranges[current].end = i;
      current = -1;
    }
  }
  if (ranges.length !== objects.length) throw new Error('Source and parsed object counts disagree.');
  const copied: string[] = [];
  for (const [i, o] of objects.entries()) {
    const {start, end} = ranges[i],
      raw = lines
        .slice(start, end)
        .map(l => l.replace(/[\r\n]+$/, ''))
        .filter(l => l.trim());
    if (JSON.stringify(raw.map(words)) !== JSON.stringify(o.raw.map(words)))
      throw new Error('Source and parsed object records disagree.');
    if (!chosen.has(o.index)) continue;
    let h = 0,
      p = 0;
    const refs = references.get(o.index)!,
      pose = poses.get(o.index);
    for (let j = start; j < end; j++) {
      let line = lines[j];
      const a = words(line),
        key = a[0].toUpperCase();
      if (key === 'NSOH') {
        h++;
        const changes = new Map<number, string>();
        if (num(a[2]) !== refs[0]) changes.set(2, String(refs[0]));
        if (num(a[3]) !== refs[1]) changes.set(3, String(refs[1]));
        line = replaceTokens(line, changes);
      }
      if (key === 'NSOP') {
        p++;
        if (pose) {
          const changes = new Map<number, string>();
          pose.forEach((v, k) => {
            if (!Object.is(v, num(a[k + 1]))) changes.set(k + 1, format(v));
          });
          line = replaceTokens(line, changes);
        }
      }
      copied.push(line);
    }
    if (h !== 1 || p !== 1) throw new Error('Each copied object needs exactly one placement record.');
  }
  const insertion = ranges.at(-1)!.end,
    newline = d.source.text.includes('\r\n') ? '\r\n' : '\n';
  // If the old file ends immediately after an object token, add the required
  // separator without changing any existing source character.
  const prefix = lines.slice(0, insertion).join(''),
    suffix = lines.slice(insertion).join('');
  let block = copied.join('');
  if (!/[\r\n]$/.test(block)) block += newline;
  const text = prefix + (/[\r\n]$/.test(prefix) ? '' : newline) + block + suffix;
  const parsed = parseZmx(text, d.source.name, d.source.encoding),
    newIds = ids.map(id => indexMap.get(id)!);
  if (parsed.objects?.length !== objects.length + ids.length)
    throw new Error('Duplicated source did not produce the expected object inventory.');
  for (const [i, o] of objects.entries()) {
    const fresh = parsed.objects[i];
    if (
      ['index', 'surface', 'type', 'comment'].some(
        k => o[k as keyof NscObject] !== fresh[k as keyof NscObject],
      ) ||
      JSON.stringify(o.parameters) !== JSON.stringify(fresh.parameters)
    )
      throw new Error('Source and parsed object definitions disagree.');
  }
  const appended = parsed.objects
      .slice(objects.length)
      .map((o, i) => ({...structuredClone(objects[ids[i] - 1]), ...o})),
    componentIds = new Set(parts.map(p => p.id));
  const components = parts
    .filter(p => p.objects.some(id => chosen.has(id)))
    .map(part => {
      let id = part.id + '-copy',
        n = 2;
      while (componentIds.has(id)) id = part.id + '-copy-' + n++;
      componentIds.add(id);
      componentIdMap.set(part.id, id);
      return {
        ...remapComponentObjects(structuredClone(part), indexMap),
        id,
        name: part.name + ' copy',
        objects: part.objects.map(id => indexMap.get(id)!),
      };
    });
  const restore = {...d.nscCoatingRestore},
    original = d.originalSource
      ? parseZmx(d.originalSource.text, d.originalSource.name, d.originalSource.encoding)
      : d;
  for (const [key, value] of Object.entries(d.nscCoatingRestore ?? {})) {
    const a = key.split(':').map(Number),
      mapped = indexMap.get(a[1]);
    if (a.length === 3 && a[0] === surface && mapped) restore[`${surface}:${mapped}:${a[2]}`] = value;
  }
  for (const o of objects.filter(o => chosen.has(o.index)))
    for (const face of nscFaceCoatings(o)) {
      const key = `${surface}:${o.index}:${face.face}`,
        copiedKey = `${surface}:${indexMap.get(o.index)}:${face.face}`;
      restore[copiedKey] =
        d.nscCoatingRestore?.[key] ??
        nscFaceCoatings(original.objects?.find(v => v.surface === surface && v.index === o.index) ?? o).find(
          f => f.face === face.face,
        )?.name ??
        face.name;
    }
  const oldSettings = nscWorkspaceSettings(d),
    sources = {...(d.nscWorkspace?.sources ?? oldSettings.sources)};
  for (const o of objects.filter(o => chosen.has(o.index) && o.type === 'NSC_SR2A'))
    sources[indexMap.get(o.index)!] = {...oldSettings.sources[o.index]};
  let design: Design = {
    ...d,
    objects: [...objects, ...appended],
    source: {...d.source, text},
    originalSource: d.originalSource ?? d.source,
    nscWorkspace: {...oldSettings, ...d.nscWorkspace, sources},
    nscCoatingRestore: restore,
    ...(d.nscComponents || components.length ? {nscComponents: [...parts, ...components]} : {}),
  };
  design = copyPlacementExpressions(d, design, indexMap, offsetMm);
  const after = componentFrames(design);
  for (const id of ids) {
    const a = frames.get(id)!,
      b = after.get(indexMap.get(id)!)!;
    if (
      a.origin.some((v, i) => Math.abs(v + offsetMm[i] - b.origin[i]) > 1e-9) ||
      a.rotation.some((row, i) => row.some((v, j) => Math.abs(v - b.rotation[i][j]) > 1e-11))
    )
      throw new Error(
        `Object ${id}: duplication cannot preserve its world placement to the required precision.`,
      );
  }
  validateComponents(design);
  return {design: carryNscSourceSeeds(d, design), indexMap, componentIdMap, newIds};
}
