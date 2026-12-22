// Non-sequential building blocks for edit lists: face coatings, coatings by
// value, object type changes, parameters by name, fibre bundles (the engine's
// fibre emitters and collectors), catalogue lenses placed as NSC lens objects
// and mounts. Every value is an explicit input; nothing here chooses a part,
// a position, a mount or a coating.
import {
  nscTypes,
  nscParameters,
  nscPlacement,
  newNscObjectRecords,
  writeNscObjects,
  editNscObject,
} from '../lib/optics/nsc-edit.ts';
import {addFiberBundle, updateFiberBundle, fiberComponents} from '../lib/optics/fiber-bundle.ts';
import {fiberLayoutPoints} from '../lib/optics/fiber-bundle-layout.ts';
import {deleteComponents} from '../lib/optics/component-delete.ts';
import {componentRecords} from '../lib/optics/component-parts.ts';
import {componentSurfaces, mergeMaterials, rescale} from './component.mjs';

function fail(message, code = 'INVALID_EDIT') {
  const e = new Error(message);
  e.code = code;
  throw e;
}
const own = (value, key) => Object.hasOwn(value, key);
const finite = v => typeof v === 'number' && Number.isFinite(v);
const fmt = v => {
  if (!finite(v)) fail(`Non-finite value ${v}.`);
  return Math.abs(v) < 1e-300 ? '0' : String(+v.toPrecision(15));
};
const isAir = m => ['', 'AIR'].includes(String(m ?? '').toUpperCase());
const MILLIMETRES = {MM: 1, CM: 10, M: 1000, IN: 25.4, INCH: 25.4};
const millimetres = design => {
  const f = MILLIMETRES[String(design.units).toUpperCase()];
  if (!f) fail(`Unsupported design units ${design.units}.`);
  return f;
};

/** Faces that carry coatings, as the engine audit defines them. */
export const COATABLE_FACES = {
  NSC_CYLENS: [0, 1, 2],
  NSC_SLEN: [0, 1, 2],
  NSC_EVAS: [0, 1, 2],
  NSC_CBLK: [0, 1, 2],
  NSC_RBLK: [0, 1, 2],
  NSC_GRIN9: [0, 1, 2],
  NSC_SPHE: [0],
  NSC_ELLI: [0],
};

/** A parameter key: a 1-based index string, or a parameter name of the type. */
export function parameterIndex(type, key) {
  if (/^[1-9][0-9]*$/.test(key)) return key;
  const names = nscParameters[type] ?? [];
  const i = names.findIndex(name => name.toLowerCase() === String(key).toLowerCase());
  if (i < 0) fail(`Unknown parameter "${key}" for ${type}. Use an index or one of: ${names.join(', ')}.`);
  return String(i + 1);
}

/** Set face coatings ({face: name}; null clears to _NONE_). */
export function setCoatings(design, object, coatings) {
  if (!coatings || typeof coatings !== 'object' || Array.isArray(coatings))
    fail('coatings must be an object of face: coating name.');
  const faces = COATABLE_FACES[object.type];
  if (!faces) fail(`${object.type} has no coatable faces.`);
  const lines = [...object.raw];
  for (const [key, value] of Object.entries(coatings)) {
    const face = Number(key);
    if (!/^[0-9]+$/.test(key) || !faces.includes(face))
      fail(
        `Face ${key} is not a coatable face of ${object.type} (faces ${faces.join(', ')}: 0 sides, 1 front, 2 back).`,
      );
    const name = value === null ? '_NONE_' : value;
    if (typeof name !== 'string' || !/^[^\s"\0]+$/.test(name))
      fail(`Coating names are single words; got ${JSON.stringify(value)}.`);
    const at = lines.findIndex(l => new RegExp(`^\\s*NSCS\\s+1\\s+${face}\\s`).test(l));
    if (at >= 0) lines[at] = lines[at].replace(/^(\s*NSCS\s+1\s+\d+\s+)(\S+)/, `$1${name}`);
    else lines.push(` NSCS 1 ${face} ${name}`);
  }
  return writeNscObjects(design, new Map([[object.index, lines]]));
}

/** {target:"coating", op:"add", name, reflectance, transmittance?}: a coating
 * defined by value (the same for s and p, every angle and wavelength), written
 * as a TABLE section into the design's coating file. NSC faces use it in the
 * trace; sequential surfaces (surface field coating) in the transmission
 * analysis (0.16.0). */
export function addCoating(design, edit) {
  for (const key of Object.keys(edit))
    if (!['target', 'op', 'name', 'reflectance', 'transmittance'].includes(key))
      fail(`Unknown coating edit field: ${key}.`);
  if ((edit.op ?? 'add') !== 'add') fail('Coating edits support op "add"; add a new name to change values.');
  const name = String(edit.name ?? '').toUpperCase();
  if (!/^[A-Z0-9_.+-]{1,32}$/.test(name) || name.startsWith('I.') || ['NONE', '_NONE_'].includes(name))
    fail('name must be 1-32 letters, digits or _.+- (not I.xx or NONE).');
  const R = edit.reflectance,
    T = edit.transmittance ?? (finite(R) ? 1 - R : NaN);
  if (!finite(R) || !finite(T) || R < 0 || T < 0 || R + T > 1 + 1e-12)
    fail(
      'reflectance and transmittance must be in [0, 1] with reflectance + transmittance <= 1 (the rest is absorbed).',
    );
  const files = (design.dependencies ?? []).filter(d => d.kind === 'coatings');
  const header = new RegExp(
    `^\\s*(MATE|COAT|TABLE|TAPR|IDEAL2?|ENCRYPTED)\\s+${name.replace(/[.+]/g, '\\$&')}(\\s|$)`,
    'im',
  );
  if (files.some(f => header.test(f.text)))
    fail(`Coating ${name} is already defined in the design's coating file.`);
  const row = wave => `WAVE ${wave} ${fmt(R)} ${fmt(R)} ${fmt(T)} ${fmt(T)}`;
  const table =
    [
      `! ${name}: added by value (reflectance ${fmt(R)}, transmittance ${fmt(T)}; s and p; all angles and wavelengths)`,
      `TABLE ${name}`,
      ...[0, 90].flatMap(angle => [`ANGL ${angle}`, row(0.2), row(20)]),
    ].join('\n') + '\n';
  const own = files.find(f => f.name === 'OWB-COATINGS.DAT');
  const dependencies = own
    ? design.dependencies.map(d => (d === own ? {...d, text: d.text + table} : d))
    : [
        ...(design.dependencies ?? []),
        {name: 'OWB-COATINGS.DAT', text: table, encoding: 'utf-8', kind: 'coatings'},
      ];
  return {...design, dependencies};
}

/** Change an object's type in place. Placement, reference, comment and (for
 * volume types) material are kept; parameters take the new type's defaults. */
export function changeType(design, object, type) {
  if (!own(nscTypes, type)) fail(`Unknown object type: ${type}.`);
  if (type === object.type) return design;
  if (design.nscComponents?.some(part => part.objects?.includes(object.index)))
    fail('This object belongs to a component (for example a fibre bundle); edit the component instead.');
  const p = nscPlacement(object),
    lines = newNscObjectRecords(type, object.index);
  const takesMaterial = lines[1].trim().split(/\s+/).length > 7; // the template carries a default material
  lines[0] = ` NSOH ${type} ${p.reference} ${p.inside} ${object.comment ?? ''}`.trimEnd();
  lines[1] = ` NSOP ${p.position.map(fmt).join(' ')}${takesMaterial && p.material ? ' ' + p.material : ''}`;
  return writeNscObjects(design, new Map([[object.index, lines]]));
}

// ---------------------------------------------------------------- fibres

const CORE_FIELDS = [
  'role',
  'diameterUm',
  'coreIndex',
  'cladding',
  'na',
  'naMode',
  'powerW',
  'rays',
  'wavelength',
];

/** A full bundle spec from either `spec` or a layout description. */
function bundleSpec(edit) {
  if (own(edit, 'spec')) {
    for (const key of ['layout', 'count', 'pitchUm', 'columns', 'core', 'angular', 'detectorPixels'])
      if (own(edit, key)) fail(`Give either spec or the layout fields, not both (found ${key}).`);
    return structuredClone(edit.spec);
  }
  for (const key of ['layout', 'count', 'core', 'angular', 'detectorPixels'])
    if (!own(edit, key))
      fail(
        `A fibre bundle needs spec, or layout, count, pitchUm, core, angular and detectorPixels (missing ${key}).`,
      );
  const core = edit.core;
  if (!core || typeof core !== 'object' || Array.isArray(core)) fail('core must be an object.');
  for (const key of Object.keys(core))
    if (!CORE_FIELDS.includes(key)) fail(`Unknown core field: ${key}. Fields: ${CORE_FIELDS.join(', ')}.`);
  for (const key of ['role', 'diameterUm', 'coreIndex'])
    if (!own(core, key)) fail(`core.${key} is required.`);
  if (!own(core, 'na') && core.naMode !== 'indices')
    fail('core.na is required (or naMode "indices" with cladding).');
  const emitter = core.role === 'emitter';
  if (emitter)
    for (const key of ['powerW', 'rays', 'wavelength'])
      if (!own(core, key)) fail(`core.${key} is required for an emitter.`);
  const count = edit.count,
    pitchUm = edit.pitchUm ?? (count === 1 ? 1 : undefined);
  if (pitchUm === undefined) fail('pitchUm is required for more than one core.');
  const points = fiberLayoutPoints(edit.layout, count, pitchUm, edit.columns ?? 1);
  // Emission fields have no effect on collectors or inactive cores; neutral values satisfy validation.
  const template = {cladding: [], naMode: 'specified', na: 0, powerW: 0, rays: 1, wavelength: 0, ...core};
  return {
    version: 1,
    layout: edit.layout,
    pitchUm,
    columns: edit.columns ?? 1,
    angular: edit.angular,
    detectorPixels: edit.detectorPixels,
    cores: points.map(([xUm, yUm], i) => ({id: `core-${i + 1}`, xUm, yUm, ...structuredClone(template)})),
  };
}

const anchorOf = (design, id) => {
  const part = fiberComponents(design).find(p => p.fiberBundle.anchor === id);
  if (!part) fail(`Object ${id} is not the anchor of a fibre bundle.`);
  return part;
};
function placeAnchor(design, anchor, edit) {
  const patch = {};
  if (own(edit, 'reference')) patch.reference = edit.reference;
  if (own(edit, 'position')) patch.position = edit.position;
  if (!Object.keys(patch).length) return design;
  if (
    patch.position &&
    (!Array.isArray(patch.position) || patch.position.length !== 6 || !patch.position.every(finite))
  )
    fail('position must be six finite numbers.');
  if (patch.reference !== undefined && !Number.isInteger(patch.reference))
    fail('reference must be an integer.');
  return editNscObject(
    design,
    design.objects.find(o => o.index === anchor),
    patch,
  );
}

/** {target:"fiber", op:"add"|"set"|"setCore"|"remove", ...}. */
export function applyFiber(design, edit) {
  const op = edit.op ?? 'set';
  const fields = {
    add: [
      'target',
      'op',
      'name',
      'spec',
      'layout',
      'count',
      'pitchUm',
      'columns',
      'core',
      'angular',
      'detectorPixels',
      'reference',
      'position',
    ],
    set: [
      'target',
      'op',
      'id',
      'name',
      'spec',
      'layout',
      'count',
      'pitchUm',
      'columns',
      'core',
      'angular',
      'detectorPixels',
      'reference',
      'position',
    ],
    setCore: ['target', 'op', 'id', 'diameterUm', 'na'],
    remove: ['target', 'op', 'id'],
  }[op];
  if (!fields) fail(`Unknown fibre operation: ${op}.`);
  for (const key of Object.keys(edit)) if (!fields.includes(key)) fail(`Unknown fibre edit field: ${key}.`);
  if (design.mode !== 'NSC' || !design.objects?.length)
    fail('Fibre bundles need a pure non-sequential design.');
  if (op === 'setCore') {
    // Change the selected receiver in place. Preserve the layout, other cores,
    // cladding, placement, identity and references via the normal bundle editor.
    const part = fiberComponents(design).find(p => p.objects.includes(edit.id));
    const spec = structuredClone(part?.fiberBundle.spec);
    const core = spec?.cores.find(c => part.fiberBundle.coreObjects[c.id] === edit.id);
    if (core?.role !== 'collector') fail('Select a collecting core by its detector object number.');
    if (!own(edit, 'diameterUm') && !own(edit, 'na')) fail('Specify diameterUm or na for the collector.');
    if (own(edit, 'diameterUm')) core.diameterUm = edit.diameterUm;
    if (own(edit, 'na')) {
      if (core.naMode !== 'specified') fail('This core derives NA from indices. Edit its full bundle spec.');
      core.na = edit.na;
    }
    return updateFiberBundle(design, part.id, spec);
  }
  if (op === 'remove') return deleteComponents(design, [anchorOf(design, edit.id).fiberBundle.anchor]).design;
  if (op === 'add') {
    const {design: next, component} = addFiberBundle(design, bundleSpec(edit), edit.name ?? 'Fiber bundle');
    return placeAnchor(next, component.fiberBundle.anchor, edit);
  }
  const part = anchorOf(design, edit.id);
  let next = design;
  const respec = ['spec', 'layout', 'count', 'core'].some(key => own(edit, key));
  if (respec || own(edit, 'name'))
    next = updateFiberBundle(next, part.id, respec ? bundleSpec(edit) : part.fiberBundle.spec, edit.name);
  return placeAnchor(next, edit.id, edit);
}

/** Fibre bundles of a design, for describe. */
export function describeFibers(design) {
  return fiberComponents(design).map(part => ({
    anchor: part.fiberBundle.anchor,
    name: part.name,
    layout: part.fiberBundle.spec.layout,
    cores: part.fiberBundle.spec.cores.map(c => ({
      id: c.id,
      object: part.fiberBundle.coreObjects[c.id],
      role: c.role,
      xUm: c.xUm,
      yUm: c.yUm,
      diameterUm: c.diameterUm,
      na: c.naMode === 'specified' ? c.na : null,
      naMode: c.naMode,
    })),
  }));
}

// ------------------------------------------------------------------ mounts

const MOUNT_FIELDS = ['outerDiameter', 'bore', 'length', 'offset'];
const LENS_APERTURES = {NSC_SLEN: ['3', '4', '8', '9'], NSC_EVAS: ['1', '25', '26', '27']};

/** A mount tube in mm: outer diameter, bore (clear opening) diameter, length,
 * and the offset of its front face along the frame's local z. */
function checkMount(mount) {
  if (!mount || typeof mount !== 'object' || Array.isArray(mount))
    fail('mount must be {outerDiameter, bore, length, offset} in mm.');
  for (const key of Object.keys(mount))
    if (!MOUNT_FIELDS.includes(key))
      fail(`Unknown mount field: ${key}. Fields: ${MOUNT_FIELDS.join(', ')} (mm).`);
  for (const key of MOUNT_FIELDS)
    if (!finite(mount[key])) fail(`mount.${key} is required: a finite number in mm.`);
  if (!(mount.bore > 0 && mount.outerDiameter > mount.bore && mount.length > 0))
    fail('A mount needs 0 < bore < outerDiameter and length > 0 (mm).');
  return Object.fromEntries(MOUNT_FIELDS.map(key => [key, mount[key]]));
}

/** Light outside a mount's bore is blocked, so lens objects of the group get
 * aperture radii no larger than the bore radius (design units). */
function capApertures(design, ids, radius) {
  const records = new Map();
  for (const o of design.objects.filter(o => ids.includes(o.index) && LENS_APERTURES[o.type])) {
    const lines = o.raw.map(line => {
      const a = line.trim().split(/\s+/);
      if (
        a[0] !== 'NSOD' ||
        !LENS_APERTURES[o.type].includes(a[1]) ||
        !(Number(a[2].replace(/[dD]/, 'e')) > radius)
      )
        return line;
      a[2] = fmt(radius);
      return ' ' + a.join(' ');
    });
    if (lines.some((line, i) => line !== o.raw[i])) records.set(o.index, lines);
  }
  return records.size ? writeNscObjects(design, records) : design;
}

function groupId(design, base) {
  const ids = new Set(componentRecords(design.nscComponents ?? []).map(p => p.id));
  let id = base;
  for (let k = 2; ids.has(id); k++) id = `${base}-${k}`;
  return id;
}

/** {target:"mount", op:"set"|"remove", id, objects?, mount}: a mount around
 * object id's local z axis (a placed part's anchor, a fibre anchor or a lens
 * object). The mount belongs to the object's group; an object without one
 * gets its own, holding id and the listed objects (for example the second
 * element of a doublet). */
export function applyMount(design, edit) {
  const op = edit.op ?? 'set';
  const fields = {set: ['target', 'op', 'id', 'objects', 'mount'], remove: ['target', 'op', 'id']}[op];
  if (!fields) fail('Mount edits support op "set" and "remove".');
  for (const key of Object.keys(edit)) if (!fields.includes(key)) fail(`Unknown mount edit field: ${key}.`);
  if (design.mode !== 'NSC' || !design.objects?.length) fail('Mounts need a pure non-sequential design.');
  const id = edit.id,
    object = design.objects.find(o => o.index === id);
  if (!object) fail(`No object has ID ${id}.`);
  const parts = design.nscComponents ?? [],
    part = parts.find(p => p.objects.includes(id));
  if (part && part.objects[0] !== id)
    fail(
      `Object ${id} belongs to the group "${part.name}"; set the mount on its frame, object ${part.objects[0]}.`,
    );
  if (op === 'remove') {
    if (!part?.mount) fail(`Object ${id} has no mount.`);
    const {mount: _, ...rest} = part;
    // A group that existed only to hold this mount goes with it.
    const keep =
      rest.objects.length > 1 || Object.keys(rest).some(key => !['id', 'name', 'objects'].includes(key));
    return {
      ...design,
      nscComponents: keep ? parts.map(p => (p === part ? rest : p)) : parts.filter(p => p !== part),
    };
  }
  const mount = checkMount(edit.mount),
    held = edit.objects ?? [];
  if (
    !Array.isArray(held) ||
    held.some(h => !Number.isInteger(h) || h === id || !design.objects.some(o => o.index === h))
  )
    fail('objects must list other existing object ids held by the mount.');
  if (held.length && part)
    fail(
      `Object ${id} already has the group "${part.name}"; its objects are fixed (${part.objects.join(', ')}).`,
    );
  for (const h of held) {
    const other = parts.find(p => p.objects.includes(h));
    if (other) fail(`Object ${h} already belongs to the group "${other.name}".`);
  }
  const objects = part?.objects ?? [id, ...new Set(held)];
  const next = part
    ? {...design, nscComponents: parts.map(p => (p === part ? {...p, mount} : p))}
    : {
        ...design,
        nscComponents: [
          ...parts,
          {id: groupId(design, `mount-${id}`), name: object.comment || `object ${id}`, objects, mount},
        ],
      };
  return capApertures(next, objects, mount.bore / 2 / millimetres(design));
}

// ------------------------------------------------- catalogue lens placement

/** Object records from a template with header, placement and parameters set. */
function records(type, index, {comment, reference, position, material, params, coatings}) {
  const lines = newNscObjectRecords(type, index),
    out = [];
  for (const line of lines) {
    const key = line.trim().split(/\s+/)[0];
    if (key === 'NSOH') out.push(` NSOH ${type} ${reference} 0 ${comment}`.trimEnd());
    else if (key === 'NSOP')
      out.push(` NSOP ${position.map(fmt).join(' ')}${material ? ' ' + material : ''}`);
    else if (key === 'NSOD') {
      const a = line.trim().split(/\s+/);
      if (own(params, a[1])) a[2] = fmt(params[a[1]]);
      out.push(' ' + a.join(' '));
    } else out.push(line);
  }
  for (const [face, name] of Object.entries(coatings)) out.push(` NSCS 1 ${face} ${name}`);
  return out;
}

/** {target:"component", op:"add", component, reference?, position?, flip?,
 * coating?, clearRadius?, mount?, name?}: an anchor (NSC_NULL) at the given
 * placement and the component's glass elements as SLEN/EVAS objects along the
 * anchor's local +z, first vertex at the anchor, recorded as one group.
 * {op:"remove", id: anchor} deletes the group. */
export function applyComponent(design, edit) {
  const op = edit.op ?? 'add';
  const fields = {
    add: [
      'target',
      'op',
      'component',
      'reference',
      'position',
      'flip',
      'coating',
      'clearRadius',
      'mount',
      'name',
    ],
    remove: ['target', 'op', 'id'],
  }[op];
  if (!fields) fail('Component edits support op "add" and "remove".');
  for (const key of Object.keys(edit))
    if (!fields.includes(key)) fail(`Unknown component edit field: ${key}.`);
  if (design.mode !== 'NSC' || !design.objects?.length)
    fail('Placing a component as objects needs a pure non-sequential design.');
  if (op === 'remove') {
    const part = (design.nscComponents ?? []).find(p => p.objects[0] === edit.id && !p.fiberBundle);
    if (!part) fail(`Object ${edit.id} is not the anchor of a placed part.`);
    return deleteComponents(design, [edit.id]).design;
  }
  const mount = edit.mount === undefined ? undefined : checkMount(edit.mount);
  const component = edit.component;
  if (!component || component.mode === 'NSC' || !Array.isArray(component.surfaces))
    fail(
      'component must be a sequential component design (the "component" field of the component operation).',
    );
  if (edit.coating !== undefined && (typeof edit.coating !== 'string' || !/^[^\s"\0]+$/.test(edit.coating)))
    fail('coating must be a single coating name.');
  if (edit.clearRadius !== undefined && (!finite(edit.clearRadius) || edit.clearRadius <= 0))
    fail('clearRadius must be a positive number (design units).');
  const position = edit.position ?? [0, 0, 0, 0, 0, 0],
    reference = edit.reference ?? 0;
  if (!Array.isArray(position) || position.length !== 6 || !position.every(finite))
    fail('position must be six finite numbers.');
  if (!Number.isInteger(reference)) fail('reference must be an integer.');
  const name = edit.name ?? component.name ?? 'component';
  // The part's prescription is in its own units (a vendor file may be in
  // inches): convert radii, thicknesses, apertures and aspheric terms to the
  // design's units, as insertComponent does for sequential designs.
  const partUnit = MILLIMETRES[String(component.units).toUpperCase()];
  if (!partUnit) fail(`Unsupported component units ${component.units}.`);
  const all = rescale(
    componentSurfaces(component, {flip: Boolean(edit.flip)}),
    partUnit / millimetres(design),
  );
  const glass = all.map(s => !isAir(s.material));
  const first = glass.indexOf(true),
    last = glass.lastIndexOf(true);
  if (first < 0) fail('The component has no glass element.');
  const anchor = design.objects.at(-1).index + 1;
  const append = [
    records('NSC_NULL', anchor, {
      comment: `${name} anchor`,
      reference,
      position,
      material: '',
      params: {},
      coatings: {},
    }),
  ];
  let s = 0,
    index = anchor;
  for (let i = first; i <= last; i++) {
    const a = all[i],
      b = all[i + 1];
    if (glass[i]) {
      if (![a.type, b.type].every(t => t === 'STANDARD' || t === 'EVENASPH'))
        fail(
          `Surface type ${a.type === 'STANDARD' || a.type === 'EVENASPH' ? b.type : a.type} cannot be placed as an NSC lens object (STANDARD and EVENASPH only).`,
        );
      const r = Math.min(
        edit.clearRadius ?? Infinity,
        Math.max(a.semiDiameter, b.semiDiameter),
        mount ? mount.bore / 2 / millimetres(design) : Infinity,
      );
      if (!(r > 0) || !Number.isFinite(r))
        fail(`Element ${i - first + 1} has no semi-diameter; give clearRadius.`);
      // The engine closes a lens with an edge cylinder between the two faces at
      // one aperture radius; at a hemisphere's rim that edge has no length.
      for (const radius of [a.radius, b.radius])
        if (radius !== 0 && r >= Math.abs(radius) * (1 - 1e-12))
          fail(
            `Element ${i - first + 1}: the aperture radius ${r} reaches a face radius ${Math.abs(radius)} (a ball or hemispherical lens). Give a smaller clearRadius, for example the mount aperture.`,
          );
      const coatings = edit.coating
        ? {
            ...(i === first || isAir(all[i - 1].material) ? {1: edit.coating} : {}),
            ...(isAir(b.material) ? {2: edit.coating} : {}),
          }
        : {};
      index++;
      const place = [0, 0, s, 0, 0, 0],
        label = `${name} (${index - anchor})`;
      if (a.type === 'EVENASPH' || b.type === 'EVENASPH') {
        const params = {
          1: r,
          2: a.thickness,
          5: a.radius,
          6: a.conic,
          15: b.radius,
          16: b.conic,
          25: r,
          26: r,
          27: r,
        };
        if (a.type === 'EVENASPH')
          a.params.slice(0, 8).forEach((v, k) => {
            params[7 + k] = v;
          });
        if (b.type === 'EVENASPH')
          b.params.slice(0, 8).forEach((v, k) => {
            params[17 + k] = v;
          });
        append.push(
          records('NSC_EVAS', index, {
            comment: label,
            reference: anchor,
            position: place,
            material: a.material,
            params,
            coatings,
          }),
        );
      } else
        append.push(
          records('NSC_SLEN', index, {
            comment: label,
            reference: anchor,
            position: place,
            material: a.material,
            params: {
              1: a.radius,
              2: a.conic,
              3: r,
              4: r,
              5: a.thickness,
              6: b.radius,
              7: b.conic,
              8: r,
              9: r,
            },
            coatings,
          }),
        );
    }
    s += a.thickness;
  }
  const next = writeNscObjects(design, new Map(), append);
  const objects = Array.from({length: index - anchor + 1}, (_, k) => anchor + k);
  const group = {id: groupId(design, `part-${anchor}`), name, objects, ...(mount ? {mount} : {})};
  return {...next, ...mergeMaterials(next, component), nscComponents: [...(next.nscComponents ?? []), group]};
}
