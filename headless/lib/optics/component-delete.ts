import {remapMotion} from './motion.ts';
import {remapCoherent} from './coherent-model.ts';
import {remapAnalysisObjects} from './optical-analysis.ts';
import {carryPlacementExpressions} from './placement-expression-carry.ts';
import {remapGraph} from './optical-graph-model.ts';
import {carryNscSourceSeeds} from './source-seeds.ts';
import {parseZmx} from './files.ts';
import {nscPlacement, nscRecord, nscFaceCoatings, newNscObjectRecords, nscTypes} from './nsc-edit.ts';
import {componentFrames, placementAngles} from './component-placement.ts';
import {validateComponents, remapComponentObjects} from './component-parts.ts';
import {modelMillimetres} from './detector-edit.ts';
import {nscWorkspaceSettings} from './nsc-workspace.ts';
import type {Design, NscObject} from './model.ts';

const num = (s: string) => Number(s.replace(/[dD]/g, 'e'));
const words = (line: string) => line.trim().split(/\s+/);
const identity = {
  origin: [0, 0, 0],
  rotation: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
};
const transpose = (a: number[][]) => a[0].map((_, j) => a.map(row => row[j]));
const vector = (a: number[][], b: number[]) => a.map(row => row.reduce((s, v, j) => s + v * b[j], 0));
const multiply = (a: number[][], b: number[][]) =>
  a.map(row => [0, 1, 2].map(j => row.reduce((s, v, k) => s + v * b[k][j], 0)));
const fixed = (extra: string[]) =>
  !extra.length ||
  (extra.length === 6 &&
    extra[5] === '""' &&
    extra.slice(0, 5).every((v, i) => num(v) === [0, 0, 1, 0, 0][i]));
const allowedRecords = new Set('NSOH NSOP NSOV NSOW NSOS NSOO NSOD NSCS NSOQ NSOA NSOU NSOF'.split(' '));
// Known object-index-bearing optional fields must be inactive. Unknown NSCS
// codes cannot be copied through renumbering without knowing their references.
function requireNoHiddenReferences(o: NscObject) {
  if (!nscTypes[o.type])
    throw new Error(`Object ${o.index}: its object-reference parameters need support before renumbering.`);
  if (
    nscRecord(o, 'NSOW').some(v => num(v) !== 0) ||
    nscRecord(o, 'NSOO').some(v => num(v) !== 0) ||
    nscRecord(o, 'NSOQ').some(v => v !== '""') ||
    o.parameters.some(p => !fixed(p.extra))
  )
    throw new Error(`Object ${o.index}: resolve pickups or expressions before deleting earlier objects.`);
  const u = nscRecord(o, 'NSOU');
  if (u.length && (u.length !== 12 || [...u.slice(0, 7), ...u.slice(10)].some(v => num(v) !== 0)))
    throw new Error(`Object ${o.index}: resolve placement or material solves before deletion.`);
  for (const line of o.raw) {
    const a = words(line),
      key = a[0].toUpperCase();
    if (!allowedRecords.has(key))
      throw new Error(
        `Object ${o.index}: ${key} may contain object references; deletion requires a verified mapping.`,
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
        `Object ${o.index}: active or unknown routing NSCS ${code} needs explicit remapping before deletion.`,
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
  if (!Number.isFinite(n)) throw new Error('Reparented placement is not finite.');
  return Object.is(n, -0) ? '-0' : String(n);
};
export function componentDeletionIds(d: Design, selected: number[]) {
  if (
    !Array.isArray(selected) ||
    selected.some(id => !Number.isSafeInteger(id) || !d.objects?.some(o => o.index === id))
  )
    throw new Error('Select existing component objects.');
  const removed = new Set(selected);
  for (const part of validateComponents(d))
    if (part.objects.some(id => removed.has(id))) part.objects.forEach(id => removed.add(id));
  return removed;
}
/** Delete whole selected parts, retaining every surviving object's world pose.
 * Optical dependencies remain attached: they can be shared by other objects.
 * The caller commits this one immutable result and invalidates trace/drag state.
 */
export function deleteComponents(d: Design, selected: number[]) {
  const removed = componentDeletionIds(d, selected),
    indexMap = new Map<number, number>();
  if (!removed.size)
    return {
      design: d,
      removed: [],
      indexMap: new Map(d.objects?.map(o => [o.index, o.index])),
      reparented: [],
    };
  if (d.mode !== 'NSC' || !d.source || !d.objects?.length)
    throw new Error('Delete components from a pure non-sequential system.');
  const objects = d.objects,
    surface = objects[0].surface,
    byId = new Map(objects.map(o => [o.index, o]));
  if (objects.some((o, i) => o.index !== i + 1 || o.surface !== surface))
    throw new Error('Deletion currently supports one consecutive object group.');
  const survivors = objects.filter(o => !removed.has(o.index));
  survivors.forEach((o, i) => indexMap.set(o.index, i + 1));
  for (const o of survivors) requireNoHiddenReferences(o);
  const frames = componentFrames(d),
    scale = modelMillimetres(d),
    reparented: number[] = [],
    poses = new Map<number, number[]>(),
    references = new Map<number, [number, number]>();
  for (const o of survivors) {
    const p = nscPlacement(o),
      oldRef = p.reference < 0 ? o.index + p.reference : p.reference;
    let ref = oldRef,
      inside = p.inside;
    if (!Number.isSafeInteger(inside) || inside < 0 || inside >= o.index)
      throw new Error(`Object ${o.index}: invalid containing-object reference.`);
    while (ref && removed.has(ref)) {
      const parent = byId.get(ref)!;
      const r = nscPlacement(parent).reference;
      ref = r < 0 ? parent.index + r : r;
    }
    while (inside && removed.has(inside)) {
      const parent = byId.get(inside);
      if (!parent) throw new Error('Invalid containing-object chain.');
      const next = nscPlacement(parent).inside;
      if (!Number.isSafeInteger(next) || next < 0 || next >= inside)
        throw new Error('Invalid containing-object chain.');
      inside = next;
    }
    const newRef = ref ? (indexMap.get(ref) ?? -1) : 0,
      newInside = inside ? (indexMap.get(inside) ?? -1) : 0;
    if (newRef < 0 || newInside < 0) throw new Error('A surviving reference could not be remapped.');
    references.set(o.index, [p.reference < 0 && ref ? newRef - indexMap.get(o.index)! : newRef, newInside]);
    if (ref !== oldRef) {
      const parent = ref ? frames.get(ref)! : identity,
        world = frames.get(o.index)!,
        R = transpose(parent.rotation);
      const xyz = vector(
          R,
          world.origin.map((v, i) => v - parent.origin[i]),
        ).map(v => v / scale),
        angles = placementAngles(multiply(R, world.rotation), p.position.slice(3));
      poses.set(o.index, [...xyz, ...angles]);
      reparented.push(o.index);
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
  const replacements = new Map<number, string>();
  for (const [i, o] of objects.entries()) {
    const {start, end} = ranges[i],
      raw = lines
        .slice(start, end)
        .map(l => l.replace(/[\r\n]+$/, ''))
        .filter(l => l.trim());
    if (JSON.stringify(raw.map(l => words(l))) !== JSON.stringify(o.raw.map(l => words(l))))
      throw new Error('Source and parsed object records disagree.');
    if (removed.has(o.index)) continue;
    const refs = references.get(o.index)!,
      pose = poses.get(o.index);
    let h = 0,
      p = 0;
    for (let j = start; j < end; j++) {
      const a = words(lines[j]),
        key = a[0].toUpperCase();
      if (key === 'NSOH') {
        h++;
        const updates = new Map<number, string>();
        if (num(a[2]) !== refs[0]) updates.set(2, String(refs[0]));
        if (num(a[3]) !== refs[1]) updates.set(3, String(refs[1]));
        replacements.set(j, replaceTokens(lines[j], updates));
      }
      if (key === 'NSOP') {
        p++;
        if (pose) {
          const updates = new Map<number, string>();
          pose.forEach((v, k) => {
            if (!Object.is(v, num(a[k + 1]))) updates.set(k + 1, format(v));
          });
          replacements.set(j, replaceTokens(lines[j], updates));
        }
      }
    }
    if (h !== 1 || p !== 1) throw new Error('Each surviving object needs exactly one placement record.');
  }
  const removeLines = new Set<number>();
  for (const [i, o] of objects.entries())
    if (removed.has(o.index)) for (let j = ranges[i].start; j < ranges[i].end; j++) removeLines.add(j);
  const newline = d.source.text.includes('\r\n') ? '\r\n' : '\n',
    newAnchor =
      newNscObjectRecords('NSC_NULL', 1)
        .map((s, i) => (i === 0 ? ' NSOH NSC_NULL 0 0 World origin' : s))
        .join(newline) + newline;
  const text = lines
    .map((line, i) =>
      !survivors.length && i === ranges[0].start
        ? newAnchor
        : removeLines.has(i)
          ? ''
          : (replacements.get(i) ?? line),
    )
    .join('');
  const parsed = parseZmx(text, d.source.name, d.source.encoding);
  parsed.source!.bom = d.source.bom;
  const oldSettings = nscWorkspaceSettings(d),
    sources = Object.fromEntries(
      Object.entries(oldSettings.sources)
        .filter(([id]) => indexMap.has(Number(id)))
        .map(([id, value]) => [indexMap.get(Number(id))!, value]),
    );
  const restore: Record<string, string> = {},
    original = d.originalSource
      ? parseZmx(d.originalSource.text, d.originalSource.name, d.originalSource.encoding)
      : d;
  for (const [key, value] of Object.entries(d.nscCoatingRestore ?? {})) {
    const a = key.split(':').map(Number);
    if (a.length !== 3 || a[0] !== surface) {
      restore[key] = value;
      continue;
    }
    const id = indexMap.get(a[1]);
    if (id) restore[`${surface}:${id}:${a[2]}`] = value;
  }
  for (const o of survivors)
    for (const face of nscFaceCoatings(o)) {
      const oldKey = `${surface}:${o.index}:${face.face}`,
        key = `${surface}:${indexMap.get(o.index)}:${face.face}`;
      restore[key] =
        d.nscCoatingRestore?.[oldKey] ??
        nscFaceCoatings(original.objects?.find(v => v.surface === surface && v.index === o.index) ?? o).find(
          f => f.face === face.face,
        )?.name ??
        face.name;
    }
  let design: Design = {
    ...d,
    ...parsed,
    source: parsed.source,
    originalSource: d.originalSource ?? d.source,
    glasses: d.glasses,
    dependencies: d.dependencies,
    catalogs: d.catalogs,
    companions: d.companions,
    motion: remapMotion(d.motion, indexMap),
    coherent: remapCoherent(d.coherent, indexMap),
    opticalAnalysis: d.opticalAnalysis ? remapAnalysisObjects(d.opticalAnalysis, indexMap) : undefined,
    nscWorkspace: {...oldSettings, sources},
    nscComponents: (d.nscComponents ?? [])
      .filter(part => !part.objects.some(id => removed.has(id)))
      .map(part => remapComponentObjects(part, indexMap)),
    nscCoatingRestore: restore,
    ...(d.opticalGraph ? {opticalGraph: remapGraph(d.opticalGraph, indexMap)} : {}),
  };
  design = carryPlacementExpressions(d, design, indexMap);
  const finalFrames = componentFrames(design);
  for (const o of survivors) {
    const a = frames.get(o.index)!,
      b = finalFrames.get(indexMap.get(o.index)!)!;
    if (
      a.origin.some((v, i) => Math.abs(v - b.origin[i]) > 1e-9 + 1e-13 * Math.abs(v)) ||
      a.rotation.some((row, i) => row.some((v, j) => Math.abs(v - b.rotation[i][j]) > 1e-11))
    )
      throw new Error(
        `Object ${o.index}: deletion cannot preserve its world placement to the required precision.`,
      );
  }
  return {
    design: carryNscSourceSeeds(d, design, indexMap),
    removed: [...removed].sort((a, b) => a - b),
    indexMap,
    reparented,
  };
}
