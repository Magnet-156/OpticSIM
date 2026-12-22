import {componentRecords} from './component-parts.ts';
import {remapAnalysisObjects} from './optical-analysis.ts';
import {carryPlacementExpressions} from './placement-expression-carry.ts';
import {parseZmx} from './files.ts';
import {carryNscSourceSeeds} from './source-seeds.ts';
import {nscWorkspaceSettings} from './nsc-workspace.ts';
import {designMode, type Design, type NscObject} from './model.ts';
export const nscTypes: Record<string, string> = {
  NSC_CYLENS: 'Cylindrical Lens',
  NSC_GRIN9: 'Gradient-index rod',
  NSC_NULL: 'Null Object',
  NSC_CBLK: 'Cylinder Volume',
  NSC_SLEN: 'Standard Lens',
  NSC_RBLK: 'Rectangular Volume',
  NSC_SR2A: 'Source Two Angle',
  NSC_POBJ: 'Polygon Object',
  NSC_SPHE: 'Sphere',
  NSC_DETE: 'Detector Rectangle',
  NSC_EVAS: 'Even Asphere Lens',
  NSC_ELLI: 'Ellipse',
};
export const nscParameters: Record<string, string[]> = {
  NSC_CYLENS: [
    'X half-width',
    'Y half-width',
    'Centre thickness',
    'Front Y radius',
    'Front conic',
    'Rear Y radius',
    'Rear conic',
  ],
  NSC_GRIN9: ['Radius', 'Length', 'Maximum local Z step', 'Front tan α', 'Front tan β'],
  NSC_NULL: [],
  NSC_CBLK: ['Front radius', 'Length', 'Rear radius'],
  NSC_RBLK: [
    'Front X half-width',
    'Front Y half-width',
    'Length',
    'Rear X half-width',
    'Rear Y half-width',
    'Front X slope',
    'Front Y slope',
    'Rear X slope',
    'Rear Y slope',
  ],
  NSC_ELLI: ['X half-width', 'Y half-width'],
  NSC_SPHE: ['Radius', 'Solid (1) / shell (0)'],
  NSC_POBJ: ['Scale', 'Closed volume (1)'],
  NSC_SLEN: [
    'Front radius',
    'Front conic',
    'Front clear radius',
    'Front edge radius',
    'Centre thickness',
    'Rear radius',
    'Rear conic',
    'Rear clear radius',
    'Rear edge radius',
  ],
  NSC_SR2A: [
    'Layout rays',
    'Analysis rays',
    'Power (W)',
    'Wavelength index',
    'Display colour',
    'X half-width',
    'Y half-width',
    'X half-angle (°)',
    'Y half-angle (°)',
    'Spatial shape (1 = ellipse)',
    'Angular shape (1 = ellipse)',
    'Uniform angle (1) / projected irradiance (0)',
  ],
  NSC_DETE: [
    'X half-width',
    'Y half-width',
    'X pixels',
    'Y pixels',
    'Data type',
    'Display type',
    'Smoothing',
    'Scale',
    'Plot scale',
    'Front only',
    'Coherent PSF wavelength',
    'Minimum X angle',
    'Maximum X angle',
    'Minimum Y angle',
    'Maximum Y angle',
    'Polarization selection',
    'Display symmetry',
  ],
  NSC_EVAS: [
    'Front clear radius',
    'Centre thickness',
    'Drawing X samples',
    'Drawing Y samples',
    'Front radius',
    'Front conic',
    ...Array.from({length: 8}, (_, i) => `Front A${2 * (i + 1)}`),
    'Rear radius',
    'Rear conic',
    ...Array.from({length: 8}, (_, i) => `Rear A${2 * (i + 1)}`),
    'Front edge radius',
    'Rear clear radius',
    'Rear edge radius',
  ],
};
export function nscRecord(object: NscObject, key: string) {
  return (
    object.raw
      .find(line => line.trim().split(/\s+/)[0].toUpperCase() === key)
      ?.trim()
      .split(/\s+/)
      .slice(1) ?? []
  );
}
export function nscPlacement(object: NscObject) {
  const h = nscRecord(object, 'NSOH'),
    p = nscRecord(object, 'NSOP');
  return {
    reference: Number(h[1] ?? 0),
    inside: Number(h[2] ?? 0),
    position: p.slice(0, 6).map(v => Number(v.replace(/[dD]/, 'e'))),
    material: p.slice(6).join(' ').replace(/^"|"$/g, ''),
  };
}
const numeric = (v: number) => {
  if (!Number.isFinite(v)) throw new Error('Enter a finite number.');
  return String(v);
};
const singleLine = (v: string) => {
  if (/[\r\n\0]/.test(v)) throw new Error('Use a single line.');
  return v;
};
function applyText(d: Design, text: string): Design {
  if (!d.source) throw new Error('ZMX source is required.');
  const next = parseZmx(text, d.source.name, d.source.encoding);
  next.source!.bom = d.source.bom;
  next.originalSource = d.originalSource ?? d.source;
  if (Object.hasOwn(d, 'coherent')) next.coherent = d.coherent;
  if (Object.hasOwn(d, 'motion')) next.motion = d.motion;
  if (d.opticalAnalysis) next.opticalAnalysis = d.opticalAnalysis;
  next.glasses = d.glasses;
  next.dependencies = d.dependencies;
  next.companions = d.companions;
  if (d.opticalGraph) next.opticalGraph = d.opticalGraph;
  next.nscCoatingRestore = d.nscCoatingRestore;
  if (Object.hasOwn(d, 'nscComponents')) next.nscComponents = d.nscComponents;
  next.catalogs = d.catalogs;
  next.nscWorkspace = d.nscWorkspace
    ? nscWorkspaceSettings({...next, nscWorkspace: d.nscWorkspace})
    : undefined;
  return carryNscSourceSeeds(d, carryPlacementExpressions(d, next));
}
function objectRange(d: Design, target: NscObject) {
  if (!d.source || designMode(d) === 'SEQ') throw new Error('A non-sequential prescription is required.');
  const lines = d.source.text.split(/\r?\n/);
  let group = -1,
    index = 0,
    start = -1,
    end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const p = lines[i].trim().split(/\s+/),
      key = p[0].toUpperCase();
    if (key === 'SURF') {
      if (start >= 0) {
        end = i;
        break;
      }
      group = Number(p[1]);
      index = 0;
    }
    if (key === 'NSOH') {
      index++;
      if (start >= 0) {
        end = i;
        break;
      }
      if (group === target.surface && index === target.index) start = i;
    } else if (start >= 0 && key && !/^NS[A-Z0-9]+$/.test(key)) {
      end = i;
      break;
    }
  }
  if (start < 0) throw new Error('Object no longer exists.');
  return {lines, start, end, newline: d.source.text.includes('\r\n') ? '\r\n' : '\n'};
}
export function editNscObject(
  d: Design,
  target: NscObject,
  patch: {
    comment?: string;
    reference?: number;
    inside?: number;
    position?: number[];
    material?: string;
    parameter?: {index: string; value: number};
  },
): Design {
  target = d.objects?.find(o => o.surface === target.surface && o.index === target.index) ?? target;
  const {lines, start, end, newline} = objectRange(d, target);
  const current = nscPlacement(target);
  const replace = (key: string, args: string) => {
    const at = lines.findIndex(
      (l, i) => i >= start && i < end && l.trim().split(/\s+/)[0].toUpperCase() === key,
    );
    if (at < 0) throw new Error(`Missing ${key} record.`);
    const indent = lines[at].match(/^\s*/)?.[0] ?? ' ';
    lines[at] = `${indent}${key} ${args}`;
  };
  if (patch.comment !== undefined || patch.reference !== undefined || patch.inside !== undefined) {
    const ref = patch.reference ?? current.reference,
      inside = patch.inside ?? current.inside;
    if (!Number.isInteger(ref) || !Number.isInteger(inside))
      throw new Error('Object references must be integers.');
    const resolved = ref < 0 ? target.index + ref : ref;
    if (resolved < 0 || resolved >= target.index || inside < 0 || inside >= target.index)
      throw new Error('References must point to an earlier object or to 0.');
    replace('NSOH', `${target.type} ${ref} ${inside} ${singleLine(patch.comment ?? target.comment)}`);
  }
  if (patch.position || patch.material !== undefined) {
    const position = patch.position ?? current.position;
    if (position.length !== 6) throw new Error('Six position and tilt values are required.');
    replace(
      'NSOP',
      `${position.map(numeric).join(' ')} ${singleLine(patch.material ?? current.material)}`.trimEnd(),
    );
  }
  if (patch.parameter) {
    const {index, value} = patch.parameter;
    if (!Number.isInteger(Number(index)) || Number(index) < 0)
      throw new Error('Parameter index must be a nonnegative integer.');
    const at = lines.findIndex(
      (l, i) => i >= start && i < end && new RegExp(`^\\s*NSOD\\s+${Number(index)}\\s`, 'i').test(l),
    );
    if (at < 0) throw new Error('Missing object parameter.');
    const a = lines[at].trim().split(/\s+/);
    a[2] = numeric(value);
    lines[at] = (lines[at].match(/^\s*/)?.[0] ?? ' ') + a.join(' ');
  }
  return applyText(d, lines.join(newline));
}
const defaults: Record<string, number[]> = {
  NSC_CYLENS: [5, 3, 2, 50, 0, -50, 0],
  NSC_NULL: [],
  NSC_POBJ: [1, 1],
  NSC_CBLK: [5, 5, 5],
  NSC_RBLK: [5, 5, 5, 5, 5, 0, 0, 0, 0],
  NSC_ELLI: [5, 5],
  NSC_SPHE: [5, 1],
  NSC_SLEN: [50, 0, 5, 5, 3, -50, 0, 5, 5],
  NSC_EVAS: [5, 3, 0, 0, 50, 0, ...Array(8).fill(0), -50, 0, ...Array(8).fill(0)],
  NSC_SR2A: [30, 10000, 1, 1, 0, 1, 1, 0, 0, 1, 1, 0],
  NSC_DETE: [10, 10, 128, 128, 0, 0, 0, 0, 0, 0, 0, -90, 90, -90, 90, 0, 0],
};
export function newNscObjectRecords(type: string, index: number) {
  const params = defaults[type];
  if (!params) throw new Error('This object type requires external geometry.');
  return [
    ` NSOH ${type} 0 0 ${type === 'NSC_POBJ' ? 'geometry.pob' : nscTypes[type] + ' ' + index}`,
    ' NSOP 0 0 0 0 0 0' +
      (['NSC_CYLENS', 'NSC_POBJ', 'NSC_SLEN', 'NSC_EVAS', 'NSC_SPHE', 'NSC_CBLK', 'NSC_RBLK'].includes(type)
        ? ' N-BK7'
        : ''),
    ' NSOV 0 0 0 0 0 0 0',
    ' NSOW 0 0 0 0 0 0',
    ' NSOS 1 1 1 1 1 1',
    ' NSOO 0 0 0 0 0 0',
    ...params.map((v, i) => ` NSOD ${i + 1} ${v} 0 0 1 0 0 ""`),
  ];
}
export function addNscObject(d: Design, type: string) {
  if (designMode(d) !== 'NSC' || !d.objects?.length)
    throw new Error('Add objects in a pure non-sequential system.');
  const last = d.objects[d.objects.length - 1];
  const {lines, end, newline} = objectRange(d, last);
  lines.splice(end, 0, ...newNscObjectRecords(type, last.index + 1));
  return applyText(d, lines.join(newline));
}
/** One source transaction for generated multi-core components. Existing object
 * indices and their references are retained; new objects append at the end. */
export function writeNscObjects(
  d: Design,
  replacements: Map<number, string[]>,
  append: string[][] = [],
): Design {
  const edits = [...replacements]
    .map(([id, records]) => {
      const o = d.objects?.find(o => o.index === id);
      if (!o) throw new Error('Missing generated component object.');
      return {...objectRange(d, o), records};
    })
    .sort((a, b) => b.start - a.start);
  const last = d.objects?.at(-1);
  if (!last) throw new Error('Open a component system first.');
  const {lines, end, newline} = objectRange(d, last);
  if (append.length) lines.splice(end, 0, ...append.flat());
  for (const edit of edits) lines.splice(edit.start, edit.end - edit.start, ...edit.records);
  return applyText(d, lines.join(newline));
}
const fixedParameter = (extra: string[]) =>
  !extra.length ||
  (extra.length === 6 &&
    extra[5] === '""' &&
    extra.slice(0, 5).every((v, i) => Number(v.replace(/[dD]/, 'e')) === [0, 0, 1, 0, 0][i]));
export function removeNscObject(d: Design, target: NscObject) {
  if (d.nscComponents?.some(part => part.constituents && part.objects.includes(target.index)))
    throw new Error('Remove this combined lens as a complete component, or undo its combination first.');
  if ((d.objects?.length ?? 0) <= 1) throw new Error('Keep at least one object.');
  if (
    d.objects?.some(
      o =>
        o.surface === target.surface &&
        o.index !== target.index &&
        [
          nscPlacement(o).reference < 0 ? o.index + nscPlacement(o).reference : nscPlacement(o).reference,
          nscPlacement(o).inside,
        ].includes(target.index),
    )
  )
    throw new Error('Another object references this object. Change that reference before removing it.');
  if (
    d.objects?.some(
      o =>
        nscRecord(o, 'NSOW').some(v => Number(v) !== 0) || o.parameters.some(p => !fixedParameter(p.extra)),
    )
  )
    throw new Error('Remove objects only after resolving position pickups.');
  if (target.index !== Math.max(...d.objects!.filter(o => o.surface === target.surface).map(o => o.index)))
    throw new Error(
      'Only the last object can currently be removed without rewriting saved object references.',
    );
  const {lines, start, end, newline} = objectRange(d, target);
  lines.splice(start, end - start);
  const next = applyText(d, lines.join(newline));
  if (d.opticalAnalysis)
    next.opticalAnalysis = remapAnalysisObjects(
      d.opticalAnalysis,
      new Map(next.objects!.map(o => [o.index, o.index])),
    );
  if (d.nscComponents)
    next.nscComponents = d.nscComponents
      .map(part => ({...part, objects: part.objects.filter(id => id !== target.index)}))
      .filter(part => part.objects.length);
  return next;
}
export function exportNscZmx(d: Design) {
  if (d.coherent)
    throw new Error(
      'Save project to retain the ideal coherent interfaces and motion. Plain ZMX cannot represent this native coherent model.',
    );
  if (componentRecords(d.nscComponents ?? []).some(p => p.fiberBundle))
    throw new Error(
      'Save project to retain fiber bundle geometry, emission and collection physics. Plain ZMX cannot retain these definitions.',
    );
  if (Object.keys(d.nscPlacementExpressions ?? {}).length)
    throw new Error(
      'Save project to retain precise simplified placements. A plain ZMX export cannot retain these independent placement definitions.',
    );
  if (d.objects?.some(o => ['NSC_GRIN9', 'NSC_CYLENS'].includes(o.type)))
    throw new Error(
      'Save project to retain Gradient 9 and cylindrical components. Their app-native object representation cannot be exported as a standard NSC prescription.',
    );
  if (designMode(d) === 'SEQ' || !d.source) throw new Error('No non-sequential prescription is open.');
  if (!d.nscComponents?.length) return d.source.text;
  const newline = d.source.text.includes('\r\n') ? '\r\n' : '\n',
    catalogs = [...new Set(['WORKBENCH', ...d.catalogs])];
  for (const name of catalogs)
    if (!/^[A-Za-z0-9_.-]+$/.test(name))
      throw new Error('A catalogue name cannot be represented safely in ZMX. Save project instead.');
  const text = d.source.text.replace(/^\s*GCAT[^\r\n]*/im, 'GCAT ' + catalogs.join(' '));
  return /^GCAT\s/im.test(text) ? text : 'GCAT ' + catalogs.join(' ') + newline + text;
}
export function exportNscCatalog(d: Design) {
  return d.glasses.map(g => g.raw.join('\r\n')).join('\r\n\r\n') + '\r\n';
}
export function exampleNscDesign() {
  const source = newNscObjectRecords('NSC_SR2A', 1),
    lens = newNscObjectRecords('NSC_SLEN', 2),
    detector = newNscObjectRecords('NSC_DETE', 3);
  lens[1] = ' NSOP 0 0 15 0 0 0 N-BK7';
  detector[1] = ' NSOP 0 0 65 0 0 0';
  const text = [
    'VERS 150205 1',
    'MODE NSC',
    'NAME Non-sequential singlet',
    'UNIT MM',
    'GCAT SCHOTT',
    'ENVD 20 1',
    'FTYP 0 0 1 1',
    'WAVM 1 .5875618 1',
    'PWAV 1',
    'POLS 0 0 1 0 0 1 0',
    'SURF 0',
    ' TYPE STANDARD',
    ' DISZ 0',
    'SURF 1',
    ' TYPE NONSEQCO',
    ' PARM 0 0',
    ...source,
    ...lens,
    ...detector,
    ' DISZ 0',
    ' DIAM 0',
    '',
  ].join('\r\n');
  return parseZmx(text, 'Non-sequential singlet.zmx');
}

export function editNscWavelength(d: Design, index: number, wave: {value: number; weight: number}) {
  if (designMode(d) !== 'NSC' || !d.source) throw new Error('Open a pure non-sequential prescription.');
  if (
    !Number.isInteger(index) ||
    index < 0 ||
    index > d.wavelengths.length ||
    index >= 24 ||
    !Number.isFinite(wave.value) ||
    wave.value <= 0 ||
    !Number.isFinite(wave.weight) ||
    wave.weight < 0
  )
    throw new Error('Use a positive wavelength and nonnegative weight, with at most 24 wavelengths.');
  const {lines} = objectRange(d, d.objects![0]);
  const firstSurface = lines.findIndex(l => /^\s*SURF\s/i.test(l));
  const newline = d.source.text.includes('\r\n') ? '\r\n' : '\n';
  const count = Math.max(d.wavelengths.length, index + 1);
  const ft = lines.findIndex((l, i) => i < firstSurface && /^\s*FTYP\s/i.test(l));
  if (ft < 0) throw new Error('Wavelength editing requires an explicit FTYP record.');
  const values = lines[ft].trim().split(/\s+/);
  values[4] = String(count);
  lines[ft] = (lines[ft].match(/^\s*/)?.[0] ?? '') + values.join(' ');
  const at = lines.findIndex(
    (l, i) => i < firstSurface && new RegExp('^\\s*WAVM\\s+' + (index + 1) + '\\s', 'i').test(l),
  );
  const record = `WAVM ${index + 1} ${numeric(wave.value)} ${numeric(wave.weight)}`;
  if (at >= 0) lines[at] = (lines[at].match(/^\s*/)?.[0] ?? '') + record;
  else lines.splice(firstSurface, 0, record);
  return applyText(d, lines.join(newline));
}

export function nscFaceCoatings(object: NscObject) {
  return object.raw.flatMap(line => {
    const match = line.match(/^\s*NSCS\s+1\s+(\d+)\s+(\S+)/i);
    return match ? [{face: Number(match[1]), name: match[2].replace(/^"|"$/g, '')}] : [];
  });
}
export function editNscFaceCoating(d: Design, target: NscObject, face: number, name: string): Design {
  if (!Number.isInteger(face) || face < 0 || !name || /[\s"\0]/.test(name))
    throw new Error('Choose a valid face and a single coating name.');
  const {lines, start, end, newline} = objectRange(d, target);
  const matches = lines
    .map((line, i) => ({i, match: line.match(/^(\s*NSCS\s+1\s+)(\d+)(\s+)(\S+)(.*)$/i)}))
    .filter(row => row.i >= start && row.i < end && row.match && Number(row.match[2]) === face);
  if (matches.length !== 1)
    throw new Error('This face needs one explicit coating assignment before it can be edited.');
  const {i, match} = matches[0];
  const key = `${target.surface}:${target.index}:${face}`;
  const prior = match![4].replace(/^"|"$/g, '');
  const restored = {...d.nscCoatingRestore};
  if (!['', '_NONE_', 'NONE'].includes(prior.toUpperCase())) restored[key] = prior;
  lines[i] = `${match![1]}${match![2]}${match![3]}${name}${match![5]}`;
  return {...applyText(d, lines.join(newline)), nscCoatingRestore: restored};
}

/** A clean component workspace, with only a stable world anchor. */
export function newComponentSystem() {
  const records = newNscObjectRecords('NSC_NULL', 1);
  records[0] = ' NSOH NSC_NULL 0 0 World origin';
  const text = [
    'VERS 150205 1',
    'MODE NSC',
    'NAME Untitled optical system',
    'UNIT MM',
    'GCAT SCHOTT',
    'ENVD 20 1',
    'FTYP 0 0 1 1',
    'WAVM 1 .5875618 1',
    'PWAV 1',
    'POLS 0 0 1 0 0 1 0',
    'SURF 0',
    ' TYPE STANDARD',
    ' DISZ 0',
    'SURF 1',
    ' TYPE NONSEQCO',
    ' PARM 0 0',
    ...records,
    ' DISZ 0',
    ' DIAM 0',
    '',
  ].join('\r\n');
  return parseZmx(text, 'Untitled optical system.zmx');
}
