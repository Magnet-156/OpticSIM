import {remapMotion} from './motion.ts';
import {remapCoherent} from './coherent-model.ts';
import {remapNodePresentation, remapSharedParameters} from './node-presentation.ts';
import {remapAnalysisObjects} from './optical-analysis.ts';
import {
  capturePlacementExpression,
  placementPoseTokens,
  activePlacementExpression,
} from './placement-expressions.ts';
import type {NscPlacementExpression} from './placement-expressions.ts';
import {sourceSeedOffsets, carryNscSourceSeeds} from './source-seeds.ts';
import {parseZmx} from './files.ts';
import {nscPlacement, nscRecord, nscTypes, nscFaceCoatings} from './nsc-edit.ts';
import {componentFrames, placementAngles} from './component-placement.ts';
import {validateComponents, componentRecords} from './component-parts.ts';
import {modelMillimetres} from './detector-edit.ts';
import {validateGraph, portWorld} from './optical-connections.ts';
import type {Design, NscObject, NscComponent} from './model.ts';
import type {OpticalGraph, GraphPort} from './optical-graph-model.ts';

export type ReferenceSimplificationPlan = {
  objectCount: number;
  referenceCount: number;
  flattenedReferenceCount: number;
  removableIds: number[];
  preservedReferenceIds: number[];
  retained: {object: number; reason: string}[];
  blockers: string[];
  canApply: boolean;
};
const num = (s: string) => Number(s.replace(/[dD]/g, 'e'));
const words = (line: string) => line.trim().split(/\s+/);
const transpose = (a: number[][]) => a[0].map((_, j) => a.map(row => row[j]));
const vector = (a: number[][], b: number[]) => a.map(row => row.reduce((s, v, j) => s + v * b[j], 0));
const multiply = (a: number[][], b: number[][]) =>
  a.map(row => [0, 1, 2].map(j => row.reduce((s, v, k) => s + v * b[k][j], 0)));
const equal = (tokens: string[], values: number[]) =>
  tokens.length === values.length && tokens.every((v, i) => num(v) === values[i]);
const fixed = (extra: string[]) =>
  !extra.length || (extra.length === 6 && extra[5] === '""' && equal(extra.slice(0, 5), [0, 0, 1, 0, 0]));
const allowedRecords = new Set('NSOH NSOP NSOV NSOW NSOS NSOO NSOD NSCS NSOQ NSOA NSOU NSOF'.split(' '));
const inactiveRouting = (code: number, tail: string[]) =>
  ([20, 23].includes(code) && !tail.length) ||
  (code === 21 && equal(tail, Array(10).fill(0))) ||
  (code === 24 &&
    (equal(tail, [0, 0]) ||
      (tail.length === 4 && [1, 2, 3, 4, 5, 6].includes(num(tail[0])) && equal(tail.slice(1), [0, 0, 1]))));
function requireMapping(o: NscObject) {
  if (!nscTypes[o.type])
    throw new Error(`Object ${o.index}: object type ${o.type} has no verified reference mapping.`);
  const limits: Record<string, number> = {
    NSC_CYLENS: 7,
    NSC_GRIN9: 5,
    NSC_NULL: 0,
    NSC_CBLK: 3,
    NSC_SLEN: 9,
    NSC_RBLK: 9,
    NSC_SR2A: 12,
    NSC_POBJ: 2,
    NSC_SPHE: 2,
    NSC_DETE: 17,
    NSC_EVAS: 27,
    NSC_ELLI: 2,
  };
  const scalar = new Set<string>(),
    params = new Set<number>();
  for (const line of o.raw) {
    const key = words(line)[0].toUpperCase();
    if (['NSOH', 'NSOP', 'NSOV', 'NSOW', 'NSOS', 'NSOO', 'NSOQ', 'NSOU', 'NSOA'].includes(key)) {
      if (scalar.has(key))
        throw new Error(`Object ${o.index}: duplicate ${key} records have ambiguous reference semantics.`);
      scalar.add(key);
    }
  }
  for (const p of o.parameters) {
    const id = num(p.index);
    if (!Number.isInteger(id) || id < 1 || id > limits[o.type] || params.has(id))
      throw new Error(
        `Object ${o.index}: unknown or duplicate parameters require verified reference mapping.`,
      );
    params.add(id);
  }
  if (
    nscRecord(o, 'NSOW').some(v => num(v) !== 0) ||
    nscRecord(o, 'NSOO').some(v => num(v) !== 0) ||
    nscRecord(o, 'NSOQ').some(v => v !== '""') ||
    o.parameters.some(p => !fixed(p.extra))
  )
    throw new Error(
      `Object ${o.index}: resolve pickups, expressions and placement options before simplifying.`,
    );
  if (nscRecord(o, 'NSOS').some(v => num(v) !== 1))
    throw new Error(`Object ${o.index}: non-unit scaling needs verified placement support.`);
  const u = nscRecord(o, 'NSOU');
  if (u.length && (u.length !== 12 || [...u.slice(0, 7), ...u.slice(10)].some(v => num(v) !== 0)))
    throw new Error(`Object ${o.index}: resolve placement or material solves before simplifying.`);
  for (const line of o.raw) {
    const a = words(line),
      key = a[0].toUpperCase();
    if (!allowedRecords.has(key))
      throw new Error(`Object ${o.index}: ${key} may contain unmapped object references.`);
    if (key === 'NSCS') {
      const code = num(a[1]),
        tail = a.slice(2);
      if (![1, 2, 4, 6, 7, 8, 10, 11, 22].includes(code) && !inactiveRouting(code, tail))
        throw new Error(
          `Object ${o.index}: active or unknown routing NSCS ${code} needs explicit reference mapping.`,
        );
      if (code === 22 && (tail.length !== 5 || num(tail[0]) !== 0))
        throw new Error(
          `Object ${o.index}: changed global XYZ rotation semantics prevent reference flattening.`,
        );
    }
  }
  const p = nscPlacement(o);
  if (!Number.isSafeInteger(p.inside) || p.inside < 0 || p.inside >= o.index)
    throw new Error(`Object ${o.index}: invalid containing-object reference.`);
}
/** Conservative equivalents of the runtime's explicitly accepted inactive NULL
 * property signatures. A changed or unknown signature retains the NULL object. */
function nullRole(o: NscObject): string | undefined {
  const p = nscPlacement(o);
  if (!['', 'AIR', 'VACUUM', 'NONE', '_NONE_'].includes(p.material.toUpperCase()))
    return 'A material is assigned.';
  if (p.inside) return 'An explicit containing medium is assigned.';
  if (nscRecord(o, 'NSOV').some(v => num(v) !== 0))
    return 'Saved optimization variables still use this coordinate object.';
  if (o.parameters.length) return 'Parameters give this reference object an unverified role.';
  for (const line of o.raw) {
    const a = words(line),
      key = a[0].toUpperCase(),
      tail = a.slice(1);
    if (['NSOH', 'NSOP', 'NSOV', 'NSOW', 'NSOS', 'NSOO', 'NSOQ'].includes(key)) continue;
    if (key === 'NSOA' && tail.join(' ') === '0 ""') continue;
    if (key === 'NSOU' && tail.length === 12 && equal(tail, Array(12).fill(0))) continue;
    if (
      key === 'NSOF' &&
      (equal(tail, [0, 0, 0, 0]) ||
        (tail.length === 2 &&
          num(tail[1]) === 0 &&
          ((num(tail[0]) >= 101 && num(tail[0]) <= 112) || (num(tail[0]) >= 201 && num(tail[0]) <= 212))))
    )
      continue;
    if (key === 'NSCS') {
      const code = num(a[1]),
        v = a.slice(2);
      if (
        code === 1 &&
        v.length === 2 &&
        Number.isInteger(num(v[0])) &&
        ['NONE', '_NONE_', '""'].includes(v[1].toUpperCase())
      )
        continue;
      if (
        code === 2 &&
        v.length === 9 &&
        Number.isInteger(num(v[0])) &&
        num(v[0]) >= 0 &&
        num(v[0]) <= 50 &&
        equal(v.slice(1), [0, 0, 0, 1, 0, 0, 0, 0])
      )
        continue;
      if (
        (code === 4 && equal(v, [0, 0, 0, 2, 0, 0, 0, 1, 0, 0])) ||
        (code === 8 && equal(v, [0, 0, 1, 0])) ||
        (code === 10 && v.join(' ') === '1 ""') ||
        (code === 11 &&
          v.length === 4 &&
          num(v[0]) === 1 &&
          num(v[3]) === 0 &&
          v.every(x => Number.isInteger(num(x)) && num(x) >= 0)) ||
        (code === 22 && equal(v, [0, 1, 0, 0, 0])) ||
        inactiveRouting(code, v)
      )
        continue;
    }
    return `${key}${key === 'NSCS' ? ' ' + a[1] : ''} has a nondefault or unverified role.`;
  }
  return undefined;
}
function sourceRanges(d: Design) {
  const lines = d.source!.text.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g)!.filter(Boolean),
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
  if (ranges.length !== d.objects!.length) throw new Error('Source and parsed object counts disagree.');
  for (const [i, o] of d.objects!.entries()) {
    const {start, end} = ranges[i],
      raw = lines
        .slice(start, end)
        .map(l => l.replace(/[\r\n]+$/, ''))
        .filter(l => l.trim());
    if (JSON.stringify(raw.map(words)) !== JSON.stringify(o.raw.map(words)))
      throw new Error('Source and parsed object records disagree.');
    if (
      raw.filter(l => /^\s*NSOH\b/i.test(l)).length !== 1 ||
      raw.filter(l => /^\s*NSOP\b/i.test(l)).length !== 1
    )
      throw new Error('Each object requires exactly one header and placement record.');
  }
  return {lines, ranges};
}
// Pure NSC scalar/drawing/LDE fields retain their exact source text. Unknown
// outer records could contain object IDs and must not pass through renumbering.
const outerRecords = new Set(
  (
    'VERS MODE NAME PFIL LANG UNIT ENPD FNUM OBNA FLOA ENVD GFAC GCAT RAIM PUSH SDMA FTYP ROPD PICB XFLN YFLN XFLD YFLD FWGN FWGT VDXN VDYN VCXN VCYN VANN VIGX VIGY VIGN WAVM WAVL WWGT PWAV POLS GLRS GSTD NSCD COFN NOTE COMM ' +
    'SURF TYPE STOP FIMP CURV HIDE MIRR SLAB DISZ DIAM POPS BLNK TOL MNUM MOFF PARM'
  ).split(' '),
);
function requireOuterRecords(d: Design) {
  const {lines, ranges} = sourceRanges(d),
    owned = new Set<number>();
  for (const range of ranges) for (let i = range.start; i < range.end; i++) owned.add(i);
  for (let i = 0; i < lines.length; i++) {
    if (owned.has(i)) continue;
    const a = words(lines[i]),
      key = a[0].toUpperCase();
    if (!key) continue;
    if (!outerRecords.has(key))
      throw new Error(`Outer source record ${key} has no verified object-reference mapping.`);
    if (
      key === 'PARM' &&
      !(a.length === 3 && Number.isInteger(num(a[1])) && num(a[1]) >= 0 && num(a[1]) <= 8 && num(a[2]) === 0)
    )
      throw new Error('Nondefault NSC group parameters require verified reference mapping.');
    // The inactive pure-NSC LDE placeholder never changes SURF indices here.
    // A solve attached to its thickness/curvature could reference an object via
    // an operand, so only explicit fixed values/default tails are accepted.
    if (key === 'DISZ' && a.length !== 2)
      throw new Error('An outer thickness solve requires verified reference mapping.');
    if (
      key === 'CURV' &&
      !(a.length === 2 || (a.length === 7 && equal(a.slice(2, 6), [0, 0, 0, 0]) && a[6] === '""'))
    )
      throw new Error('An outer curvature solve requires verified reference mapping.');
    if (key === 'FIMP' && a.length !== 1)
      throw new Error('An outer import mapping requires verified object references.');
    if (key === 'TYPE' && !['STANDARD', 'NONSEQCO'].includes(a[1]?.toUpperCase()))
      throw new Error('An outer surface type requires verified reference mapping.');
  }
}
function requireModel(d: Design) {
  if (d.mode !== 'NSC' || !d.source || !d.objects?.length)
    throw new Error('Reference simplification requires a pure non-sequential model.');
  const objects = d.objects,
    surface = objects[0].surface;
  if (objects.some((o, i) => o.index !== i + 1 || o.surface !== surface))
    throw new Error('Reference simplification supports one consecutive NSC object group.');
  // Index-bearing configuration/solve operands outside object blocks have no
  // mapping here. Keep their model unchanged rather than guessing their targets.
  for (const line of d.source.text.split(/\r\n|\r|\n/)) {
    const a = words(line),
      key = a[0].toUpperCase();
    if (key === 'MNUM' && equal(a.slice(1), [1, 1])) continue;
    if (key === 'MOFF' && a.slice(1).join(' ') === '0 1 "" 0 0 0 1 1 0 0.0 "" 0') continue;
    if (key === 'TOL' && a[1] === 'TOFF' && a.slice(2).every(v => num(v) === 0)) continue;
    if (
      ['MCOM', 'CONF', 'CNUM', 'MNUM', 'MNON', 'MOFF', 'DOBJ', 'DNUM', 'DONM', 'NSC_PICKUP', 'TOL'].includes(
        key,
      )
    )
      throw new Error(
        'Configuration or operand references require an explicit mapping before simplification.',
      );
  }
  sourceSeedOffsets(d);
  requireOuterRecords(d);
  validateComponents(d);
  componentFrames(d);
  if (d.opticalGraph) validateGraph(d, d.opticalGraph);
  for (const o of objects) requireMapping(o);
}
export function planReferenceSimplification(d: Design): ReferenceSimplificationPlan {
  const objects = d.objects ?? [],
    nulls = objects.filter(o => o.type === 'NSC_NULL'),
    referenceCount = objects.filter(o => nscPlacement(o).reference !== 0).length;
  const plan: ReferenceSimplificationPlan = {
    objectCount: objects.length,
    referenceCount,
    flattenedReferenceCount: 0,
    removableIds: [],
    preservedReferenceIds: [],
    retained: [],
    blockers: [],
    canApply: false,
  };
  try {
    requireModel(d);
  } catch (e) {
    plan.blockers.push(e instanceof Error ? e.message : String(e));
    return plan;
  }
  const frames = componentFrames(d),
    removed = new Set<number>(),
    reasons = new Map<number, string>(),
    preserveRefs = new Set<number>();
  const sameFrame = (a: number, b: number) => {
    const x = frames.get(a)!,
      y = frames.get(b)!;
    return (
      x.origin.every((v, i) => Math.abs(v - y.origin[i]) <= 1e-12) &&
      x.rotation.every((row, i) => row.every((v, j) => Math.abs(v - y.rotation[i][j]) <= 1e-14))
    );
  };
  const retain = (id: number, reason: string) => {
    removed.delete(id);
    if (!reasons.has(id)) reasons.set(id, reason);
  };
  for (const o of nulls) {
    const role = nullRole(o);
    if (role) retain(o.index, role);
    else removed.add(o.index);
  }
  // Coordinate variables and their inherited descendants retain their existing
  // local-axis meaning. Their immediate parent objects cannot be removed.
  for (const o of objects) {
    const p = nscPlacement(o),
      ref = p.reference < 0 ? o.index + p.reference : p.reference;
    if (
      nscRecord(o, 'NSOV')
        .slice(0, 6)
        .some(v => num(v) !== 0) ||
      preserveRefs.has(ref)
    )
      preserveRefs.add(o.index);
  }
  for (const id of preserveRefs) {
    const o = objects.find(o => o.index === id)!,
      p = nscPlacement(o),
      ref = p.reference < 0 ? id + p.reference : p.reference;
    if (removed.has(ref))
      retain(ref, 'A saved coordinate variable or its descendant still needs this parent frame.');
  }
  for (const o of objects) {
    const inside = nscPlacement(o).inside;
    if (removed.has(inside)) retain(inside, `Object ${o.index} uses this as an explicit containing medium.`);
  }
  // Preserve records that otherwise lose every owned object; this also retains
  // all supplier provenance/bindings in nested constituent leaves.
  for (const part of componentRecords(d.nscComponents ?? []).reverse()) {
    if (part.fiberBundle)
      for (const id of part.objects) if (removed.has(id)) retain(id, `Keeps fiber bundle ${part.name}.`);
    if (part.objects.every(id => removed.has(id)))
      retain(part.objects[0], `Keeps component provenance for ${part.name}.`);
    const anchor = part.objects[0];
    if (removed.has(anchor) && !part.objects.some(id => !removed.has(id) && sameFrame(anchor, id)))
      retain(anchor, `Keeps the existing placement pivot for ${part.name}.`);
  }
  if (d.opticalGraph)
    for (const node of d.opticalGraph.nodes) {
      if (!node.objects.every(id => removed.has(id))) {
        if (
          removed.has(node.anchor) &&
          !node.objects.some(id => !removed.has(id) && sameFrame(node.anchor, id))
        )
          retain(node.anchor, `Keeps the existing placement pivot for ${node.name}.`);
        continue;
      }
      const connected =
        d.opticalGraph.connections.some(e => e.from.node === node.id || e.to.node === node.id) ||
        !!node.internalConnections?.length;
      const custom = node.ports.some(p => p.reference === 'custom' || p.pointMm.some(v => v !== 0));
      if (connected || custom || node.fixed)
        retain(
          node.anchor,
          'An optical port, connection or fixed diagram reference still uses this coordinate object.',
        );
    }
  if (objects.every(o => removed.has(o.index)))
    retain(objects[0].index, 'Keep one world reference in an otherwise empty model.');
  plan.removableIds = [...removed].sort((a, b) => a - b);
  plan.retained = [...reasons]
    .map(([object, reason]) => ({object, reason}))
    .sort((a, b) => a.object - b.object);
  plan.preservedReferenceIds = [...preserveRefs].filter(
    id => nscPlacement(objects.find(o => o.index === id)!).reference !== 0,
  );
  plan.flattenedReferenceCount = objects.filter(
    o => !removed.has(o.index) && !preserveRefs.has(o.index) && nscPlacement(o).reference !== 0,
  ).length;
  plan.canApply = !!(plan.removableIds.length || plan.flattenedReferenceCount);
  return plan;
}
function replaceTokens(line: string, changes: Map<number, string>) {
  const spans = [...line.matchAll(/\S+/g)];
  for (const [i, value] of [...changes].sort((a, b) => b[0] - a[0])) {
    const span = spans[i];
    if (!span) throw new Error('Incomplete placement record.');
    if (span[0] !== value)
      line = line.slice(0, span.index) + value + line.slice(span.index! + span[0].length);
  }
  return line;
}
const format = (n: number) => {
  if (!Number.isFinite(n)) throw new Error('World placement is not finite.');
  return Object.is(n, -0) ? '-0' : String(n);
};
function remapParts(
  parts: NscComponent[],
  map: Map<number, number>,
  frames: ReturnType<typeof componentFrames>,
): NscComponent[] {
  return parts.map(part => {
    const owned = part.objects.filter(id => map.has(id)),
      old = frames.get(part.objects[0])!,
      replacement = owned.find(id => {
        const f = frames.get(id)!;
        return (
          old.origin.every((v, i) => Math.abs(v - f.origin[i]) <= 1e-12) &&
          old.rotation.every((row, i) => row.every((v, j) => Math.abs(v - f.rotation[i][j]) <= 1e-14))
        );
      });
    if (replacement !== undefined && !map.has(part.objects[0]))
      owned.splice(0, 0, ...owned.splice(owned.indexOf(replacement), 1));
    const objects = owned.map(id => map.get(id)!);
    if (!objects.length) throw new Error('A component lost all of its physical ownership.');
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
      ...(part.constituents ? {constituents: remapParts(part.constituents, map, frames)} : {}),
    };
  });
}
/** Apply the reviewed operation to the current immutable model. The optional
 * preview must still match; all safety and precision checks run again here. */
export function applyReferenceSimplification(d: Design, preview?: ReferenceSimplificationPlan) {
  const plan = planReferenceSimplification(d);
  if (preview && JSON.stringify(plan) !== JSON.stringify(preview))
    throw new Error('The model changed; preview reference simplification again.');
  if (plan.blockers.length) throw new Error(plan.blockers.join('\n'));
  const indexMap = new Map<number, number>();
  if (!plan.canApply)
    return {
      design: d,
      removed: [] as number[],
      indexMap: new Map(d.objects?.map(o => [o.index, o.index])),
      plan,
    };
  const objects = d.objects!,
    removed = new Set(plan.removableIds),
    survivors = objects.filter(o => !removed.has(o.index)),
    frames = componentFrames(d),
    scale = modelMillimetres(d),
    surface = objects[0].surface;
  survivors.forEach((o, i) => indexMap.set(o.index, i + 1));
  const {lines, ranges} = sourceRanges(d),
    replace = new Map<number, string>(),
    removeLines = new Set<number>();
  for (const [i, o] of objects.entries()) {
    const {start, end} = ranges[i];
    if (removed.has(o.index)) {
      for (let j = start; j < end; j++) removeLines.add(j);
      continue;
    }
    const p = nscPlacement(o),
      ref = p.reference < 0 ? o.index + p.reference : p.reference,
      preserved = plan.preservedReferenceIds.includes(o.index),
      mappedRef = preserved && ref ? indexMap.get(ref) : 0;
    if (mappedRef === undefined) throw new Error('A protected parent frame cannot be removed.');
    const newRef = p.reference < 0 && mappedRef ? mappedRef - indexMap.get(o.index)! : mappedRef,
      frame = frames.get(o.index)!,
      pose =
        p.reference && !preserved
          ? [...frame.origin.map(v => v / scale), ...placementAngles(frame.rotation, p.position.slice(3))]
          : null;
    for (let j = start; j < end; j++) {
      const a = words(lines[j]),
        key = a[0].toUpperCase(),
        changes = new Map<number, string>();
      if (key === 'NSOH') {
        if (p.reference !== newRef) changes.set(2, String(newRef));
        const inside = p.inside ? indexMap.get(p.inside) : 0;
        if (inside === undefined) throw new Error('A containing medium cannot be removed.');
        if (inside !== p.inside) changes.set(3, String(inside));
      }
      if (key === 'NSOP' && pose)
        pose.forEach((v, k) => {
          if (!Object.is(v, num(a[k + 1]))) changes.set(k + 1, format(v));
        });
      if (changes.size) replace.set(j, replaceTokens(lines[j], changes));
    }
  }
  const text = lines.map((line, i) => (removeLines.has(i) ? '' : (replace.get(i) ?? line))).join(''),
    parsed = parseZmx(text, d.source!.name, d.source!.encoding);
  parsed.source = {...d.source!, text};
  for (const old of survivors) {
    const fresh = parsed.objects![indexMap.get(old.index)! - 1];
    if (
      fresh.type !== old.type ||
      fresh.comment !== old.comment ||
      JSON.stringify(fresh.parameters) !== JSON.stringify(old.parameters) ||
      JSON.stringify(fresh.raw.filter(l => !/^\s*NSO[HP]\b/i.test(l))) !==
        JSON.stringify(old.raw.filter(l => !/^\s*NSO[HP]\b/i.test(l)))
    )
      throw new Error(`Object ${old.index}: parsed and saved optical records disagree.`);
  }
  const restore: Record<string, string> = {};
  for (const [key, value] of Object.entries(d.nscCoatingRestore ?? {})) {
    const a = key.split(':').map(Number);
    if (a.length !== 3 || a[0] !== surface) {
      restore[key] = value;
      continue;
    }
    const mapped = indexMap.get(a[1]);
    if (mapped !== undefined) restore[`${surface}:${mapped}:${a[2]}`] = value;
  }
  // Before changing IDs, bind every surviving face's original assignment once.
  // This prevents a later coating toggle reading a different old-source object.
  const original = d.originalSource
    ? parseZmx(d.originalSource.text, d.originalSource.name, d.originalSource.encoding)
    : d;
  for (const o of survivors)
    for (const f of nscFaceCoatings(o)) {
      const prior = `${surface}:${o.index}:${f.face}`,
        key = `${surface}:${indexMap.get(o.index)}:${f.face}`;
      restore[key] =
        d.nscCoatingRestore?.[prior] ??
        nscFaceCoatings(original.objects?.find(x => x.surface === surface && x.index === o.index) ?? o).find(
          x => x.face === f.face,
        )?.name ??
        f.name;
    }
  let design: Design = {
    ...d,
    objects: parsed.objects,
    source: parsed.source,
    originalSource: d.originalSource ?? d.source,
    ...(Object.hasOwn(d, 'nscComponents')
      ? {nscComponents: remapParts(d.nscComponents ?? [], indexMap, frames)}
      : {}),
    motion: remapMotion(d.motion, indexMap),
    coherent: remapCoherent(d.coherent, indexMap),
    opticalAnalysis: d.opticalAnalysis ? remapAnalysisObjects(d.opticalAnalysis, indexMap) : undefined,
    ...(d.nscWorkspace
      ? {
          nscWorkspace: {
            ...d.nscWorkspace,
            sources: Object.fromEntries(
              Object.entries(d.nscWorkspace.sources)
                .filter(([id]) => indexMap.has(Number(id)))
                .map(([id, value]) => [indexMap.get(Number(id))!, value]),
            ),
          },
        }
      : {}),
    ...(d.nscCoatingRestore || Object.keys(restore).length ? {nscCoatingRestore: restore} : {}),
  };
  const expressions: Record<string, NscPlacementExpression> = {};
  for (const old of survivors) {
    const mapped = indexMap.get(old.index)!,
      fresh = design.objects![mapped - 1];
    if (nscPlacement(old).reference && !plan.preservedReferenceIds.includes(old.index))
      expressions[String(mapped)] = {
        units: d.units.toUpperCase(),
        reference: 0,
        pose: placementPoseTokens(fresh),
        steps: capturePlacementExpression(d, old.index),
      };
    else {
      const retained = activePlacementExpression(d, old);
      if (retained && nscPlacement(fresh).reference === 0) expressions[String(mapped)] = retained;
    }
  }
  if (Object.keys(expressions).length)
    (
      design as Design & {nscPlacementExpressions?: Record<string, NscPlacementExpression>}
    ).nscPlacementExpressions = expressions;
  else
    delete (design as Design & {nscPlacementExpressions?: Record<string, NscPlacementExpression>})
      .nscPlacementExpressions;
  design = carryNscSourceSeeds(d, design, indexMap);
  const finalFrames = componentFrames(design);
  const requireFrame = (
    a: {origin: number[]; rotation: number[][]},
    b: {origin: number[]; rotation: number[][]},
    message: string,
  ) => {
    if (
      a.origin.some((v, i) => Math.abs(v - b.origin[i]) > 1e-9) ||
      a.rotation.some((row, i) => row.some((v, j) => Math.abs(v - b.rotation[i][j]) > 1e-11))
    )
      throw new Error(message);
  };
  for (const o of survivors)
    requireFrame(
      frames.get(o.index)!,
      finalFrames.get(indexMap.get(o.index)!)!,
      `Object ${o.index}: world pose cannot be preserved to the required precision.`,
    );
  if (d.opticalGraph) {
    const graph = d.opticalGraph,
      nodeIds = new Set<string>();
    const nodes = graph.nodes.flatMap(node => {
      const owned = node.objects.filter(id => indexMap.has(id));
      if (!owned.length) return [];
      const prior = frames.get(node.anchor)!,
        match = owned.find(id => {
          const f = frames.get(id)!;
          return (
            prior.origin.every((v, i) => Math.abs(v - f.origin[i]) <= 1e-12) &&
            prior.rotation.every((row, i) => row.every((v, j) => Math.abs(v - f.rotation[i][j]) <= 1e-14))
          );
        });
      const anchor = indexMap.get(node.anchor) ?? indexMap.get(match ?? owned[0])!;
      nodeIds.add(node.id);
      const ports = node.ports.map((port): GraphPort => {
        if (indexMap.has(port.object)) return {...port, object: indexMap.get(port.object)!};
        const oldWorld = portWorld(d, graph, {node: node.id, port: port.id}),
          target = finalFrames.get(anchor)!,
          Rt = transpose(target.rotation);
        return {
          ...port,
          object: anchor,
          reference: 'custom',
          pointMm: vector(
            Rt,
            oldWorld.origin.map((v, i) => v - target.origin[i]),
          ) as [number, number, number],
          rotation: multiply(Rt, oldWorld.rotation),
        };
      });
      return [
        {
          ...node,
          ...(node.ui ? {ui: remapNodePresentation(node.ui, indexMap)} : {}),
          objects: owned.map(id => indexMap.get(id)!),
          anchor,
          ports,
        },
      ];
    });
    const opticalGraph: OpticalGraph = {
      ...graph,
      nodes,
      connections: graph.connections.filter(e => nodeIds.has(e.from.node) && nodeIds.has(e.to.node)),
      assemblies: graph.assemblies
        .map(a => ({...a, nodes: a.nodes.filter(id => nodeIds.has(id))}))
        .filter(a => a.nodes.length),
    };
    if (graph.parameters) opticalGraph.parameters = remapSharedParameters(opticalGraph, indexMap);
    opticalGraph.assemblies = opticalGraph.assemblies.map(a =>
      a.exposed
        ? {
            ...a,
            exposed: a.exposed
              .filter(e => nodeIds.has(e.node))
              .map(e => ({...e, field: remapNodePresentation({pins: [e.field]}, indexMap)!.pins![0]})),
          }
        : a,
    );
    design.opticalGraph = opticalGraph;
    validateGraph(design, opticalGraph);
    for (const node of nodes)
      for (const port of node.ports)
        requireFrame(
          portWorld(d, graph, {node: node.id, port: port.id}),
          portWorld(design, opticalGraph, {node: node.id, port: port.id}),
          `Port ${port.name}: its optical frame cannot be preserved to the required precision.`,
        );
  }
  validateComponents(design);
  return {design, removed: plan.removableIds, indexMap, plan};
}
