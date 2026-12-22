import {samples, validateSample, editSample, describeRaman} from './raman.mjs';
import {
  blankSurface,
  exampleDesign,
  designMode,
  validateDesign,
  surfaceTypes,
  unitScale,
} from '../lib/optics/model.ts';
import {parseAgf, parseNative, parseZmx, exportNative, exportZmx} from '../lib/optics/files.ts';
import {perturbElement, deviateSurface, fringeTerm, tirTilt} from './perturb.mjs';
import {
  setCoatings,
  addCoating,
  changeType,
  parameterIndex,
  applyFiber,
  applyComponent,
  applyMount,
  describeFibers,
} from './nsc-build.mjs';
import {mountsOf} from './envelope.mjs';
import {
  exampleNscDesign,
  newComponentSystem,
  nscTypes,
  nscParameters,
  nscPlacement,
  editNscObject,
  addNscObject,
  removeNscObject,
  editNscWavelength,
  exportNscZmx,
  nscFaceCoatings,
} from '../lib/optics/nsc-edit.ts';

const PRESETS = [
  'nsc-singlet',
  'raman-probe',
  'raman-focus',
  'raman-dichroic',
  'raman-edge',
  'raman-silica',
  'singlet',
  'doublet',
  'mirror',
  'empty',
];
const objectFields = ['comment', 'reference', 'inside', 'position', 'material', 'parameters'];
const surfaceFields = [
  'type',
  'comment',
  'radius',
  'thickness',
  'material',
  'semiDiameter',
  'conic',
  'params',
  'stop',
  'aperture',
  'coating',
];
/** 0.17.0: named surface parameters of the toroidal, biconic and ideal-lens
 * types, as edit fields and search variables: [parameter index, types]. */
export const NAMED_PARAMETERS = {
  radiusX: [0, ['TOROIDAL', 'BICONICX']],
  conicX: [1, ['BICONICX']],
  focalLength: [0, ['PARAXIAL']],
  // 0.18.0: the eight numbers of the Irregular surface (IRREGULA). An
  // edit of one on a STANDARD surface makes it IRREGULA.
  decenterX: [0, ['IRREGULA']],
  decenterY: [1, ['IRREGULA']],
  tiltX: [2, ['IRREGULA']],
  tiltY: [3, ['IRREGULA']],
  irregularSpherical: [4, ['IRREGULA']],
  irregularAstigmatism: [5, ['IRREGULA']],
  irregularComa: [6, ['IRREGULA']],
  irregularAngle: [7, ['IRREGULA']],
};
/** 0.18.0 surface edits that set IRREGULA parameters from manufacturing
 * quantities: decenter [x, y], wedge [about x, about y] (degrees), tir [x, y]
 * (design units across the clear diameter), irregularity {fringes, wavelength?, angle?}. */
const DEVIATION_EDITS = ['decenter', 'wedge', 'tir', 'irregularity'];
/** Index into params of a named parameter on a surface of this type. */
export function namedParameter(type, name, code = 'INVALID_EDIT') {
  const [index, types] = NAMED_PARAMETERS[name];
  if (!types.includes(type)) fail(`${name} applies to ${types.join(' or ')} surfaces, not ${type}.`, code);
  return index;
}
/** Named view of the parameters of the 0.17.0 surface types (describe). */
function surfaceShape(s) {
  if (s.type === 'TOROIDAL') return {radiusX: s.params[0] ?? 0, yTerms: s.params.slice(1, 8)};
  if (s.type === 'BICONICX') return {radiusX: s.params[0] ?? 0, conicX: s.params[1] ?? 0};
  if (s.type === 'PARAXIAL') return {focalLength: s.params[0] ?? 0, opdMode: s.params[1] ?? 0};
  if (s.type === 'IRREGULA')
    return Object.fromEntries(
      Object.entries(NAMED_PARAMETERS)
        .filter(([, [, types]]) => types.includes('IRREGULA'))
        .map(([name, [j]]) => [name, s.params[j] ?? 0]),
    );
  return undefined;
}
const own = (value, key) => Object.hasOwn(value, key);
function fail(message, code = 'INVALID_EDIT') {
  const e = new Error(message);
  e.code = code;
  throw e;
}
function record(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object.`);
}
function allowed(value, keys, label) {
  record(value, label);
  for (const key of Object.keys(value)) if (!keys.includes(key)) fail(`Unknown ${label} field: ${key}.`);
}
function line(value, label, nonempty = false) {
  if (typeof value !== 'string' || /[\r\n\0]/.test(value) || (nonempty && !value.trim()))
    fail(`${label} must be ${nonempty ? 'a nonempty' : 'a'} single-line string.`);
}
function number(value, label, min = -Infinity) {
  if (!Number.isFinite(value) || value < min)
    fail(`${label} must be a finite number${Number.isFinite(min) ? ` >= ${min}` : ''}.`);
}
function integer(value, label, min = 0) {
  number(value, label, min);
  if (!Number.isSafeInteger(value)) fail(`${label} must be an integer.`);
}
function numericArray(value, label, length) {
  if (!Array.isArray(value) || (length !== undefined && value.length !== length))
    fail(`${label} must be an array${length !== undefined ? ` of ${length} numbers` : ''}.`);
  value.forEach(v => number(v, label));
}
function jsonValue(value, depth = 0) {
  if (depth > 80) fail('Design exceeds the supported JSON nesting depth.', 'INVALID_DESIGN');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      fail(
        'JSON cannot contain NaN or Infinity; use the string "Infinity" for an infinite object distance.',
        'INVALID_DESIGN',
      );
    return;
  }
  if (Array.isArray(value)) {
    value.forEach(v => jsonValue(v, depth + 1));
    return;
  }
  if (value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    for (const [k, v] of Object.entries(value)) {
      if (['__proto__', 'prototype', 'constructor'].includes(k))
        fail(`Forbidden JSON key: ${k}.`, 'INVALID_DESIGN');
      if (v !== undefined) jsonValue(v, depth + 1);
    }
    return;
  }
  fail('Design must contain only JSON values.', 'INVALID_DESIGN');
}
function checkAperture(a) {
  allowed(a, ['type', 'min', 'max', 'x', 'y'], 'surface aperture');
  if (!['none', 'circular', 'rectangular', 'elliptical'].includes(a.type))
    fail('Unknown surface aperture type.');
  for (const k of ['min', 'max', 'x', 'y']) number(a[k], `aperture.${k}`, 0);
}
function checkSurface(s) {
  line(s.id, 'Surface ID', true);
  line(s.comment, 'Surface comment');
  line(s.material, 'Material', true);
  if (!own(surfaceTypes, s.type)) fail(`Unsupported surface type: ${s.type}.`);
  for (const k of ['radius', 'conic']) number(s[k], k);
  number(s.semiDiameter, 'semiDiameter', 0);
  if (s.thickness !== 'Infinity') number(s.thickness, 'thickness');
  numericArray(s.params, 'params');
  if (s.params.length > 8) fail('At most eight surface parameters are supported.');
  if (typeof s.stop !== 'boolean') fail('stop must be a boolean.');
  checkAperture(s.aperture);
  // 0.16.0: a coating name for the transmission analysis (geometric traces ignore it).
  if (s.coating !== undefined && s.coating !== null && !/^[A-Za-z0-9_.+-]{1,32}$/.test(s.coating))
    fail('coating must be a coating name (1-32 letters, digits or _.+-) or null.');
  if (!Array.isArray(s.raw) || s.raw.some(v => typeof v !== 'string'))
    fail('Surface raw records must be strings.');
}

/** The inherited validator audits a sequential design twice (the regenerated
 * prescription and the original text), so an error in a retained record comes
 * back twice: keep one of each. */
function uniqueIssues(design) {
  if (designMode(design) !== 'SEQ' || !Array.isArray(design.issues)) return design;
  const seen = new Set();
  design.issues = design.issues.filter(issue => {
    const key = JSON.stringify([issue.severity, issue.surface ?? null, issue.record ?? null, issue.message]);
    return !seen.has(key) && seen.add(key);
  });
  return design;
}

/** Normalize from the native format. This checks structure, not simulation readiness. */
export function validateDesignInput(input) {
  try {
    record(input, 'Design');
    jsonValue(input);
    if (input.format !== 'optical-workbench' || input.version !== 1)
      fail('Expected Optical Workbench native format version 1.');
    line(input.name, 'Design name', true);
    if (!own(unitScale, input.units)) fail(`Unsupported units: ${input.units}.`);
    for (const key of ['surfaces', 'glasses', 'issues', 'header', 'fields', 'wavelengths', 'catalogs'])
      if (!Array.isArray(input[key])) fail(`Design.${key} must be an array.`);
    if (input.header.some(v => typeof v !== 'string') || input.catalogs.some(v => typeof v !== 'string'))
      fail('Header and catalog entries must be strings.');
    integer(input.primary, 'primary');
    if (
      !input.wavelengths.length ||
      input.wavelengths.length > 24 ||
      input.primary >= input.wavelengths.length
    )
      fail('Specify 1–24 wavelengths and a valid primary index.');
    input.wavelengths.forEach(w => {
      record(w, 'wavelength');
      number(w.value, 'wavelength.value', Number.MIN_VALUE);
      number(w.weight, 'wavelength.weight', 0);
    });
    if (!input.wavelengths.some(w => w.weight > 0))
      fail('At least one wavelength must have positive weight.');
    input.fields.forEach(f => {
      record(f, 'field');
      for (const k of ['x', 'y']) number(f[k], `field.${k}`);
      number(f.weight, 'field.weight', 0);
    });
    if (input.source !== undefined) {
      record(input.source, 'source');
      line(input.source.name, 'source.name', true);
      if (typeof input.source.text !== 'string') fail('source.text must be a string.');
      line(input.source.encoding, 'source.encoding', true);
    }
    if (designMode(input) === 'SEQ') {
      input.surfaces.forEach(checkSurface);
      if (new Set(input.surfaces.map(s => s.id)).size !== input.surfaces.length)
        fail('Surface IDs must be unique.');
      record(input.aperture, 'aperture');
      number(input.aperture.value, 'aperture.value', Number.MIN_VALUE);
      line(input.aperture.type, 'aperture.type', true);
      integer(input.fieldType, 'fieldType');
      line(input.aiming, 'aiming', true);
    }
    const parsed = uniqueIssues(parseNative(JSON.stringify(input)));
    if (input.raman !== undefined) {
      if (designMode(parsed) !== 'NSC') fail('A Raman sample requires an NSC system.');
      parsed.raman = validateSample(input.raman);
    }
    return parsed;
  } catch (e) {
    if (e.code === 'INVALID_DESIGN') throw e;
    fail(e.message, 'INVALID_DESIGN');
  }
}

function rename(design, name) {
  line(name, 'name', true);
  if (designMode(design) !== 'SEQ') {
    if (!design.source || !/^[ \t]*NAME\b/im.test(design.source.text))
      fail('NSC source must contain a NAME record.');
    design.source.text = design.source.text.replace(/^[ \t]*NAME[^\r\n]*/im, () => `NAME ${name}`);
    design.header = design.header.map(row => (/^\s*NAME\b/i.test(row) ? `NAME ${name}` : row));
  }
  design.name = name;
  return design;
}

// The side pump and the return share object 2. The plate's front surface
// turns -Y into +Z. The Stokes beam crosses the glass in the -Z direction.
function dichroicProbe(name, edge = false) {
  const base = exampleNscDesign();
  // Synthetic power data for an illustrative long-pass splitter. Holding the
  // curve fixed over angle is deliberate. Replace this file for a real part.
  const text =
    [
      '! Example 805 nm long-pass at 45 deg, constant across angles, s = p',
      'TABLE LP805',
      ...[0, 90].flatMap(a => [
        'ANGL ' + a,
        'WAVE 0.700 0.99 0.99 0.01 0.01',
        'WAVE 0.795 0.99 0.99 0.01 0.01',
        'WAVE 0.815 0.02 0.02 0.98 0.98',
        'WAVE 1.000 0.02 0.02 0.98 0.98',
      ]),
      // Illustrative 785 nm Raman edge. The coating faces the dichroic.
      // Assign the entire specified insertion loss to that face and use
      // an ideal exit AR. Rejected power is reflected back into the probe.
      ...(edge
        ? [
            '! Idealized 785 nm LP at normal incidence. OD6 at pump, T=94% above 791 nm.',
            'TABLE EDGE785',
            ...[0, 90].flatMap(a => [
              'ANGL ' + a,
              'WAVE 0.700 0.999999 0.999999 0.000001 0.000001',
              'WAVE 0.785 0.999999 0.999999 0.000001 0.000001',
              'WAVE 0.791 0.06 0.06 0.94 0.94',
              'WAVE 1.000 0.06 0.06 0.94 0.94',
            ]),
          ]
        : []),
    ].join('\n') + '\n';
  base.dependencies = [
    ...(base.dependencies ?? []),
    {name: 'RAMAN-LP.DAT', kind: 'coatings', encoding: 'utf-8', text},
  ];
  if (edge) {
    // Malitson (1965), fused silica at 20 °C. Bundle the Sellmeier law
    // because the example's SCHOTT catalogue has no F_SILICA entry.
    base.glasses.push(
      ...parseAgf(
        [
          'NM F_SILICA 2 0 1.45846369 67.82143 0 0',
          'CD 0.6961663 0.00467914825849 0.4079426 0.01351206307396 0.8974794 97.934002537921 0 0 0 0',
          'LD 0.21 3.71',
          // Lossless substrate over the simulated band. The EDGE785 table
          // already accounts for the specified whole-filter transmission.
          'IT 0.700 1 1.5',
          'IT 1.000 1 1.5',
        ].join('\n'),
        'MALITSON.AGF',
      ),
    );
  }
  const lens = (radius, clear, thickness) => ({
    material: 'N-BK7',
    coatings: {1: 'AR05', 2: 'AR05'},
    parameters: {1: radius, 2: 0, 3: clear, 4: clear, 5: thickness, 6: -radius, 7: 0, 8: clear, 9: clear},
  });
  // The parallel 1 mm plate shifts the returning chief ray in Y. Translate
  // both the coupling lens and the receiver to follow it.
  const returnY = -0.331;
  return patchDesign(base, [
    {
      target: 'system',
      name: name ?? (edge ? 'Raman probe · 785 nm edge filter' : 'Dichroic Raman probe · 785 nm'),
      wavelengths: [{value: 0.785, weight: 1}],
    },
    {target: 'coating', op: 'add', name: 'AR05', reflectance: 0.005},
    {
      target: 'object',
      id: 1,
      comment: '785 nm pump',
      position: [0, 20, 0, 90, 0, 0],
      parameters: {3: 0.05, 6: 2.5, 7: 2.5},
    },
    {
      target: 'object',
      id: 2,
      comment: 'Shared objective',
      position: [0, 0, 12, 0, 0, 0],
      ...lens(20.5, 6, 4),
    },
    {
      target: 'object',
      id: 3,
      type: 'NSC_RBLK',
      comment: 'LP805 dichroic',
      material: 'N-BK7',
      position: [0, 0, 0, 135, 0, 0],
      parameters: {1: 6.5, 2: 9, 3: 1, 4: 6.5, 5: 9},
      coatings: {1: 'LP805', 2: 'AR05'},
    },
    {
      target: 'object',
      op: 'add',
      type: 'NSC_SLEN',
      comment: 'Fiber coupler',
      position: [0, returnY, -13.8, 0, 0, 0],
      ...lens(17.5, 5, 3.8),
    },
    {
      target: 'fiber',
      op: 'add',
      name: 'Collection',
      layout: 'round',
      count: 1,
      core: {role: 'collector', diameterUm: 600, coreIndex: 1.457, na: 0.22},
      angular: 'uniform-radiance',
      detectorPixels: 16,
      position: [0, returnY, -29.2, 0, 0, 0],
    },
    ...(edge
      ? [
          {target: 'coating', op: 'add', name: 'IDEAL_AR', reflectance: 0},
          {target: 'coating', op: 'add', name: 'BLACK_RIM', reflectance: 0, transmittance: 0},
          {
            target: 'object',
            op: 'add',
            type: 'NSC_CBLK',
            comment: '785 nm edge',
            material: 'F_SILICA',
            position: [0, returnY, -9.4, 0, 0, 0],
            parameters: {1: 6.25, 2: 1.5, 3: 6.25},
            coatings: {0: 'BLACK_RIM', 1: 'IDEAL_AR', 2: 'EDGE785'},
          },
        ]
      : []),
    {target: 'raman', preset: 'oral', sample: {origin: [0, 0, 34.9], width: 18}},
  ]);
}

export function createDesign(options = {}) {
  allowed(options, ['preset', 'name'], 'create');
  const preset = options.preset ?? 'nsc-singlet';
  if (!PRESETS.includes(preset))
    fail(`Unknown preset: ${preset}. Choose ${PRESETS.join(', ')}.`, 'INVALID_DESIGN');
  if (preset === 'raman-dichroic' || preset === 'raman-edge')
    return dichroicProbe(options.name, preset === 'raman-edge');
  if (preset === 'raman-silica') {
    // Edmund 22-158 geometry. Model the guaranteed 8.1 mm clear aperture
    // of the 9 mm blank. Keep the same AR05 model on both faces. The pump
    // is focused at the tissue surface and the fiber follows the Stokes focus.
    const base = dichroicProbe(options.name ?? 'Raman probe · fused silica objective', true);
    return patchDesign(base, [
      {
        target: 'object',
        id: 2,
        material: 'F_SILICA',
        parameters: {1: 16.09, 3: 4.05, 4: 4.05, 5: 2.6, 6: -16.09, 8: 4.05, 9: 4.05},
        position: [0, 0, 15.423, 0, 0, 0],
      },
      {target: 'object', id: 5, position: [0, -0.331, -28.75, 0, 0, 0]},
    ]);
  }
  if (preset === 'raman-focus') {
    return patchDesign(exampleNscDesign(), [
      {
        target: 'system',
        name: options.name ?? 'Focused Raman collection · 785 nm',
        wavelengths: [{value: 0.785, weight: 1}],
      },
      {target: 'object', id: 1, comment: '785 nm pump', parameters: {3: 0.05, 6: 2.5, 7: 2.5}},
      {
        target: 'object',
        id: 3,
        comment: 'Return detector',
        position: [0, 0, -0.05, 0, 0, 0],
        parameters: {1: 5, 2: 5},
      },
      {target: 'raman', preset: 'oral', sample: {origin: [0, 0, 65], width: 20}},
    ]);
  }
  if (preset === 'raman-probe') {
    return patchDesign(exampleNscDesign(), [
      {
        target: 'system',
        name: options.name ?? 'Raman probe · 785 nm',
        wavelengths: [{value: 0.785, weight: 1}],
      },
      {target: 'object', id: 1, comment: '785 nm pump', parameters: {3: 0.05, 6: 0.15, 7: 0.15, 8: 5, 9: 5}},
      {target: 'object', id: 3, op: 'remove'},
      {target: 'object', id: 2, op: 'remove'},
      {
        target: 'fiber',
        op: 'add',
        name: 'Collection',
        layout: 'round',
        count: 1,
        core: {role: 'collector', diameterUm: 600, coreIndex: 1.457, na: 0.5},
        angular: 'uniform-radiance',
        detectorPixels: 16,
        position: [0.4, 0, -0.01, 0, 0, 0],
      },
      {target: 'raman', preset: 'oral', sample: {origin: [0, 0, 0.4]}},
    ]);
  }
  const design =
    preset === 'nsc-singlet'
      ? exampleNscDesign()
      : preset === 'empty'
        ? newComponentSystem()
        : exampleDesign(preset);
  if (options.name !== undefined) rename(design, options.name);
  return validateDesignInput(design);
}

/** Floating apertures (FLAP): a circular aperture at the surface's
 * semi-diameter, so rays outside a lens edge are lost. The inherited importer
 * keeps the record without acting on it (the v48 site traces such rays
 * through glass that is not there); here it becomes the equivalent circular
 * aperture where the semi-diameter is fixed (DIAM v 1). Where it is automatic
 * (DIAM v 0) the sequential model sizes the semi-diameter to the beam, so the floating
 * aperture never clips: such a surface keeps its FLAP record and gets no
 * aperture. The aperture is fixed at the imported semi-diameter: it does not
 * follow later semi-diameter edits. A surface that also has an explicit
 * aperture record keeps that one. load and component list the converted
 * surfaces in their audit (design issues are re-derived from the source text
 * by the inherited validator, so a note cannot be kept there). */
function applyFloatingApertures(design) {
  if (designMode(design) !== 'SEQ') return design;
  const floating = raw => /^\s*FLAP\b/i.test(raw);
  // The last DIAM record counts, as in the importer; its second value is 1 for a fixed semi-diameter.
  const fixedSemiDiameter = s =>
    Number(
      (s.raw ?? [])
        .findLast(raw => /^\s*DIAM\b/i.test(raw))
        ?.trim()
        .split(/\s+/)[2],
    ) === 1;
  design.surfaces.forEach((s, i) => {
    const record = (s.raw ?? []).find(floating);
    if (!record || i === 0 || s.type === 'COORDBRK' || s.aperture?.type !== 'none') return;
    if (!fixedSemiDiameter(s)) return;
    const [min, max] = record.trim().split(/\s+/).slice(1).map(Number);
    const radius = max > 0 ? max : s.semiDiameter;
    if (!(radius > 0)) return; // no semi-diameter: nothing to clip at
    s.aperture = {
      type: 'circular',
      min: min > 0 && min < radius ? min : 0,
      max: radius,
      x: radius,
      y: radius,
    };
    s.raw = s.raw.filter(raw => !floating(raw));
  });
  return design;
}

/** Surfaces of an imported design whose floating aperture (FLAP record in the
 * ZMX text) became a circular aperture: [{surface: id, radius}]. */
export function floatingApertures(text, design) {
  const out = [],
    seen = new Set();
  let index = -1;
  for (const row of String(text).split(/\r\n?|\n/)) {
    const surf = /^\s*SURF\s+(\d+)/i.exec(row);
    if (surf) {
      index = Number(surf[1]);
      continue;
    }
    if (index < 0 || seen.has(index) || !/^\s*FLAP\b/i.test(row)) continue;
    seen.add(index);
    const s = design.surfaces?.[index];
    if (s?.aperture?.type === 'circular' && !(s.raw ?? []).some(raw => /^\s*FLAP\b/i.test(raw)))
      out.push({surface: s.id, radius: s.aperture.max});
  }
  return out;
}

export function importDesign(text, filename = 'system.optics.json') {
  if (typeof text !== 'string') fail('Import content must be a string.', 'INVALID_DESIGN');
  line(filename, 'filename', true);
  try {
    const design =
      /^\s*\{/.test(text) || /\.json$/i.test(filename)
        ? JSON.parse(text)
        : applyFloatingApertures(parseZmx(text, filename));
    return validateDesignInput(design);
  } catch (e) {
    fail(e.message, 'INVALID_DESIGN');
  }
}

export function exportDesign(input, format = 'native') {
  const design = validateDesignInput(input);
  if (format === 'native') return exportNative(design);
  if (format === 'zmx' && design.raman)
    fail(
      'Save a native .optics.json to preserve the Raman sample, or remove it before ZMX export.',
      'INVALID_FORMAT',
    );
  if (format === 'zmx') return designMode(design) === 'SEQ' ? exportZmx(design) : exportNscZmx(design);
  fail(`Unsupported export format: ${format}. Choose native or zmx.`, 'INVALID_FORMAT');
}

function applyObject(design, edit) {
  if (designMode(design) !== 'NSC') fail('Object edits require a pure NSC design.');
  const op = edit.op ?? 'set';
  allowed(
    edit,
    op === 'add'
      ? ['target', 'op', 'id', 'type', 'coatings', ...objectFields]
      : op === 'remove'
        ? ['target', 'op', 'id']
        : ['target', 'op', 'id', 'type', 'coatings', ...objectFields],
    'object edit',
  );
  if (!['set', 'add', 'remove'].includes(op)) fail(`Unknown object operation: ${op}.`);
  let result = design;
  let id = edit.id;
  if (op === 'add') {
    if (!own(nscTypes, edit.type)) fail(`Unknown object type: ${edit.type}.`);
    // New objects take the next index, in edit order; an explicit id is checked against it.
    const next = (design.objects?.at(-1)?.index ?? 0) + 1;
    if (id !== undefined && id !== next) fail(`A new object gets index ${next}, not ${id}.`);
    result = addNscObject(design, edit.type);
    id = result.objects.at(-1).index;
  }
  integer(id, 'Object ID', 1);
  let object = result.objects?.find(o => o.index === id);
  if (!object) fail(`No object has ID ${id}.`);
  if (op === 'remove') {
    const part = (design.nscComponents ?? []).find(p => p.objects.includes(id));
    if (part)
      fail(
        `Object ${id} belongs to the group "${part.name}"; remove the group (component or fiber op "remove" with id ${part.objects[0]}) or its mount (mount op "remove").`,
      );
    return removeNscObject(result, object);
  }
  if (op === 'set' && own(edit, 'type')) {
    result = changeType(result, object, edit.type);
    object = result.objects.find(o => o.index === id);
  }
  const patch = {};
  for (const key of ['comment', 'material'])
    if (own(edit, key)) {
      line(edit[key], key, key === 'material');
      patch[key] = edit[key];
    }
  for (const key of ['reference', 'inside'])
    if (own(edit, key)) {
      integer(edit[key], key, key === 'reference' ? -Number.MAX_SAFE_INTEGER : 0);
      patch[key] = edit[key];
    }
  if (own(edit, 'position')) {
    numericArray(edit.position, 'position', 6);
    patch.position = edit.position;
  }
  if (Object.keys(patch).length) result = editNscObject(result, object, patch);
  if (own(edit, 'parameters')) {
    record(edit.parameters, 'parameters');
    for (const [key, value] of Object.entries(edit.parameters)) {
      const current = result.objects.find(o => o.index === id),
        index = parameterIndex(current.type, key);
      number(value, `parameters.${key}`);
      result = editNscObject(result, current, {parameter: {index, value}});
    }
  }
  if (own(edit, 'coatings'))
    result = setCoatings(
      result,
      result.objects.find(o => o.index === id),
      edit.coatings,
    );
  return result;
}

/** IRREGULA parameters from the 0.18.0 deviation edits, or null when none is given. */
function surfaceDeviation(design, surface, edit) {
  if (!DEVIATION_EDITS.some(k => own(edit, k))) return null;
  const pair = key => {
    const v = edit[key];
    if (!Array.isArray(v) || v.length !== 2 || !v.every(Number.isFinite))
      fail(`${key} must be [x, y] (two finite numbers).`);
    return v;
  };
  if (own(edit, 'wedge') && own(edit, 'tir')) fail('Give wedge or tir, not both: both set the surface tilt.');
  const out = {};
  if (own(edit, 'decenter')) [out.dx, out.dy] = pair('decenter');
  if (own(edit, 'wedge')) [out.tx, out.ty] = pair('wedge');
  if (own(edit, 'tir')) {
    const [x, y] = pair('tir');
    if (!(surface.semiDiameter > 0))
      fail(`Surface ${surface.id} has no semi-diameter; TIR is measured across the clear diameter.`);
    [out.tx, out.ty] = [tirTilt(x, surface.semiDiameter), tirTilt(y, surface.semiDiameter)];
  }
  if (own(edit, 'irregularity')) {
    const v = edit.irregularity;
    if (!v || typeof v !== 'object' || Array.isArray(v))
      fail('irregularity must be {fringes, wavelength?, angle?}.');
    allowed(v, ['fringes', 'wavelength', 'angle'], 'irregularity');
    number(v.fringes, 'irregularity.fringes');
    const wavelength = v.wavelength ?? 0.6328;
    if (!(Number.isFinite(wavelength) && wavelength > 0))
      fail('irregularity.wavelength must be a positive test wavelength in micrometres.');
    out.zs = out.za = fringeTerm(v.fringes, wavelength, design.units);
    out.angle = v.angle ?? 0;
    number(out.angle, 'irregularity.angle');
  }
  return out;
}

function applySurface(design, edit) {
  if (designMode(design) !== 'SEQ') fail('Surface edits require a sequential design.');
  const op = edit.op ?? 'set';
  allowed(
    edit,
    op === 'add'
      ? [
          'target',
          'op',
          'id',
          'before',
          ...surfaceFields,
          ...Object.keys(NAMED_PARAMETERS),
          ...DEVIATION_EDITS,
        ]
      : op === 'remove'
        ? ['target', 'op', 'id']
        : ['target', 'op', 'id', ...surfaceFields, ...Object.keys(NAMED_PARAMETERS), ...DEVIATION_EDITS],
    'surface edit',
  );
  if (!['set', 'add', 'remove'].includes(op)) fail(`Unknown surface operation: ${op}.`);
  let index = design.surfaces.findIndex(s => s.id === edit.id);
  if (op === 'add') {
    const id = edit.id ?? `surface-${crypto.randomUUID()}`;
    line(id, 'Surface ID', true);
    if (design.surfaces.some(s => s.id === id)) fail(`Surface ID ${id} already exists.`);
    index =
      edit.before === undefined
        ? design.surfaces.length - 1
        : design.surfaces.findIndex(s => s.id === edit.before);
    if (index < 1)
      fail('A new physical surface must be placed after the object and before an existing surface.');
    design.surfaces.splice(index, 0, blankSurface(id));
  } else if (index < 0) fail(`No surface has ID ${edit.id}.`);
  if (op === 'remove') {
    if (index === 0 || index === design.surfaces.length - 1)
      fail('Object and image surfaces cannot be removed.');
    if (design.surfaces.length <= 3) fail('Keep at least one physical surface.');
    if (design.surfaces[index].stop) fail('Move the aperture stop before removing this surface.');
    design.surfaces.splice(index, 1);
    return design;
  }
  let surface = design.surfaces[index];
  for (const key of surfaceFields) if (own(edit, key)) surface[key] = structuredClone(edit[key]);
  const deviation = surfaceDeviation(design, surface, edit);
  if (deviation) {
    design.surfaces = deviateSurface(design, surface.id, deviation, {allowIrregular: true}).surfaces;
    surface = design.surfaces[index];
  }
  for (const key of Object.keys(NAMED_PARAMETERS))
    if (own(edit, key)) {
      number(edit[key], key);
      if (surface.type === 'STANDARD' && NAMED_PARAMETERS[key][1].includes('IRREGULA')) {
        surface.type = 'IRREGULA';
        surface.params = [...(surface.params ?? []), ...Array(8).fill(0)].slice(0, 8);
      }
      const index = namedParameter(surface.type, key);
      surface.params = [...(surface.params ?? [])];
      while (surface.params.length <= index) surface.params.push(0);
      surface.params[index] = edit[key];
    }
  checkSurface(surface);
  if (surface.stop && (index === 0 || index === design.surfaces.length - 1 || surface.type === 'COORDBRK'))
    fail('The aperture stop must be a physical intermediate surface.');
  if (edit.stop === true)
    design.surfaces.forEach((s, i) => {
      s.stop = i === index;
    });
  return design;
}

function applySystem(design, edit) {
  allowed(
    edit,
    ['target', 'op', 'name', 'wavelengths', 'primary', 'fields', 'fieldType', 'aperture', 'aiming'],
    'system edit',
  );
  if (edit.op !== undefined && edit.op !== 'set') fail('System edits support op=set only.');
  if (own(edit, 'name')) rename(design, edit.name);
  const mode = designMode(design);
  if (own(edit, 'wavelengths')) {
    if (!Array.isArray(edit.wavelengths) || !edit.wavelengths.length || edit.wavelengths.length > 24)
      fail('Specify 1–24 wavelengths.');
    edit.wavelengths.forEach(w => {
      allowed(w, ['value', 'weight'], 'wavelength');
      number(w.value, 'wavelength.value', Number.MIN_VALUE);
      number(w.weight, 'wavelength.weight', 0);
    });
    if (mode === 'NSC') {
      if (edit.wavelengths.length < design.wavelengths.length)
        fail('NSC wavelength removal is not supported; source wavelength references must remain stable.');
      edit.wavelengths.forEach((w, i) => {
        design = editNscWavelength(design, i, w);
      });
    } else if (mode === 'SEQ') design.wavelengths = structuredClone(edit.wavelengths);
    else fail('Mixed-mode wavelength edits are not supported.');
  }
  if (mode !== 'SEQ' && ['primary', 'fields', 'fieldType', 'aperture', 'aiming'].some(k => own(edit, k)))
    fail('Primary wavelength, field and pupil edits currently require a sequential design.');
  if (own(edit, 'fields')) {
    if (!Array.isArray(edit.fields) || !edit.fields.length || edit.fields.length > 25)
      fail('Specify 1–25 fields.');
    edit.fields.forEach(f => {
      allowed(f, ['x', 'y', 'weight'], 'field');
      number(f.x, 'field.x');
      number(f.y, 'field.y');
      number(f.weight, 'field.weight', 0);
    });
  }
  if (own(edit, 'aperture')) {
    allowed(edit.aperture, ['type', 'value'], 'system aperture');
    if (!['EPD', 'imageFNO', 'paraxialImageFNO', 'objectNA'].includes(edit.aperture.type))
      fail('Unknown system aperture type.');
    number(edit.aperture.value, 'aperture.value', Number.MIN_VALUE);
  }
  if (own(edit, 'fieldType') && ![0, 1].includes(edit.fieldType))
    fail('fieldType must be 0 (angle) or 1 (object height).');
  if (own(edit, 'aiming') && !['paraxial', 'robust'].includes(edit.aiming))
    fail('aiming must be paraxial or robust.');
  for (const key of ['primary', 'fields', 'fieldType', 'aperture', 'aiming'])
    if (own(edit, key)) design[key] = structuredClone(edit[key]);
  return design;
}

function applyElement(design, edit) {
  allowed(edit, ['target', 'from', 'to', 'decenter', 'tilt'], 'element edit');
  if (edit.decenter === undefined && edit.tilt === undefined)
    fail('An element edit needs decenter [dx, dy] and/or tilt [tx, ty, tz].');
  if (edit.decenter !== undefined) numericArray(edit.decenter, 'decenter', 2);
  if (edit.tilt !== undefined) numericArray(edit.tilt, 'tilt', 3);
  const [dx, dy] = edit.decenter ?? [0, 0],
    [tx, ty, tz] = edit.tilt ?? [0, 0, 0];
  return perturbElement(design, {from: edit.from, to: edit.to}, {dx, dy, tx, ty, tz});
}

/** All edits are transactional: failures never mutate the input design. */
export function patchDesign(input, edits) {
  if (!Array.isArray(edits) || edits.length > 1024)
    fail('edits must be an array of at most 1024 operations.');
  let design = validateDesignInput(input);
  for (const [index, edit] of edits.entries()) {
    try {
      record(edit, 'edit');
      if (edit.target === 'raman') {
        editSample(design, edit);
        continue;
      }
      const sample = design.raman;
      if (edit.target === 'object') design = applyObject(design, edit);
      else if (edit.target === 'surface') design = applySurface(design, edit);
      else if (edit.target === 'system') design = applySystem(design, edit);
      else if (edit.target === 'element') design = applyElement(design, edit);
      else if (edit.target === 'fiber') design = applyFiber(design, edit);
      else if (edit.target === 'component') design = applyComponent(design, edit);
      else if (edit.target === 'mount') design = applyMount(design, edit);
      else if (edit.target === 'coating') design = addCoating(design, edit);
      else fail(`Unknown edit target: ${edit.target}.`);
      if (sample) design.raman = sample;
    } catch (e) {
      fail(`Edit ${index}: ${e.message}`);
    }
  }
  return validateDesignInput(design);
}

function parameterUnit(type, index) {
  const label = nscParameters[type]?.[index - 1] ?? '';
  if (/Power/.test(label)) return 'W';
  if (/angle|tan α|tan β/.test(label)) return /tan/.test(label) ? 'dimensionless' : 'deg';
  if (
    /pixels|rays|index|colour|shape|Solid|volume|Data type|Display|Smoothing|Scale|Plot|Front only|Coherent|Polarization|symmetry|Uniform|conic|^Front A|^Rear A/.test(
      label,
    )
  )
    return 'parameter-specific';
  return 'design length units';
}

export function describeDesign(input) {
  const design = validateDesignInput(input),
    mode = designMode(design);
  const result = {
    name: design.name,
    mode,
    units: {length: design.units, wavelength: 'um', tilt: 'deg', power: 'W'},
    wavelengths: design.wavelengths,
    primary: design.primary,
    compatibilityIssues: mode === 'SEQ' ? validateDesign(design) : design.issues,
    simulationAuditRequired: true,
  };
  if (mode === 'SEQ')
    Object.assign(result, {
      aperture: design.aperture,
      fields: design.fields,
      fieldType: design.fieldType,
      aiming: design.aiming,
      surfaces: design.surfaces.map(({raw, ...surface}, index) => {
        const shape = surfaceShape(surface);
        return {index, ...surface, ...(shape ? {shape} : {})};
      }),
    });
  else
    result.objects = (design.objects ?? []).map(o => ({
      id: o.index,
      type: o.type,
      name: o.comment,
      ...nscPlacement(o),
      coatings: nscFaceCoatings(o),
      parameters: o.parameters.map(p => ({
        index: Number(p.index),
        name: nscParameters[o.type]?.[Number(p.index) - 1] ?? `Parameter ${p.index}`,
        value: Number(p.value.replace(/[dD]/, 'e')),
        units: parameterUnit(o.type, Number(p.index)),
      })),
    }));
  if (mode !== 'SEQ') {
    const fibers = describeFibers(design),
      mounts = mountsOf(design);
    if (mode === 'NSC') result.ramanSetup = describeRaman(design, fibers);
    if (design.raman) result.raman = design.raman;
    if (fibers.length) result.fibers = fibers;
    if (mounts.length) result.mounts = mounts;
  }
  return result;
}

export function catalog() {
  return {
    presets: PRESETS,
    ramanSamples: structuredClone(samples),
    nativeFormat: 'optical-workbench',
    nativeVersion: 1,
    units: {
      length: ['MM', 'CM', 'M', 'IN', 'INCH'],
      wavelength: 'um',
      position: '[x,y,z,tiltX,tiltY,tiltZ] in design units and degrees',
    },
    objects: Object.entries(nscTypes).map(([type, name]) => ({
      type,
      name,
      creation:
        type === 'NSC_GRIN9'
          ? 'import a native model with gradient data'
          : type === 'NSC_POBJ'
            ? 'add, then import external polygon geometry before tracing'
            : 'add',
      parameters: (nscParameters[type] ?? []).map((name, i) => ({
        index: i + 1,
        name,
        units: parameterUnit(type, i + 1),
      })),
    })),
    surfaceTypes,
    surfaceParameters: {
      TOROIDAL:
        'params[0] (PARM 1, edit/variable radiusX or curvatureX): radius of rotation, 0 = cylinder with power in y only; params[1..7]: terms on y^2..y^14 (the y^2 term must be 0). radius and conic describe the y-z curve.',
      BICONICX:
        'params[0] (radiusX or curvatureX): x radius, 0 = flat; params[1] (conicX): x conic. radius and conic are the y section.',
      PARAXIAL:
        'params[0] (focalLength): focal length of an ideal thin lens; params[1]: OPD mode, kept but not used. Air on both sides; radius and conic 0.',
      IRREGULA:
        "Irregular surface (IRREGULA): a STANDARD shape (radius, conic) plus params[0..1] (decenterX, decenterY, design units), params[2..3] (tiltX, tiltY, degrees: decentred, then tilted about x, then about y, around its own vertex; later surfaces keep their positions), params[4..6] (irregularSpherical Zs, irregularAstigmatism Za, irregularComa Zc, design units) and params[7] (irregularAngle theta, degrees). Sag = standard + Zs rho^4 + Za rho'y^2 + Zc rho^2 rho'y, rho = (x, y) / semiDiameter, rho'y = rho_y cos(theta) - rho_x sin(theta). Needs a fixed semi-diameter. Edits on a STANDARD or IRREGULA surface: decenter [x, y], wedge [about x, about y] (degrees), tir [x, y] (runout across the clear diameter: tilt = atan(TIR / (2 semiDiameter))), irregularity {fringes, wavelength? (µm, 0.6328), angle? (degrees, 0)} (Zs = Za = wavelength x fringes / 4).",
    },
    editing: {
      targets: ['object', 'surface', 'system', 'element', 'fiber', 'component', 'mount', 'coating', 'raman'],
      raman:
        'Use describe.ramanSetup to choose a laser and receivers. Attach a sample with {target:"raman", preset:"oral", sample:{origin:[0,0,1]}} or pass preset and sample directly to raman for one run. Replace origin with the front centre in world mm. See ramanSamples and guide raman.',
      operations: ['set', 'add', 'remove'],
      objects:
        'NSC {target:"object", op:"add", type, id?, comment?, reference?, inside?, position?, material?, parameters?, coatings?} adds an object with all its fields in one edit; it gets the next index (id, if given, is checked). Several adds in one edit list run in order, so later edits can reference earlier new objects. {target:"object", id, type?, ...} changes fields; a new type keeps placement, reference, comment and material and resets parameters to the type\'s defaults. parameters keys are 1-based indices or parameter names (catalog.objects[].parameters). coatings maps faces (0 sides, 1 front, 2 back) to coating names from the design\'s coating file; null clears a face.',
      fiber:
        'NSC fibre bundle (engine fibre emitters and collectors). {target:"fiber", op:"add", name?, spec | layout, count, pitchUm, columns?, core, angular, detectorPixels, reference?, position?}. core: role (emitter|collector|inactive), diameterUm, coreIndex, na (or naMode "indices" with cladding), cladding? [{diameterUm, index}], and for emitters powerW, rays, wavelength (index). layout: round, hexagonal, line, rectangle, ring; positions in µm. Adds an anchor null frame (placed with reference/position) and one object per core: a collector is an absorbing detector with a circular core aperture that reports fiber.acceptedPower (inside the core and NA, after end-face reflection). The fibre end face looks along the anchor\'s local +z: it accepts light travelling towards -z. {op:"setCore", id: collectorObject, diameterUm?, na?} edits a collecting core in place (NA must be specified to edit it directly). {op:"set", id: anchor, ...} changes the spec, name or placement; {op:"remove", id: anchor} deletes the bundle (later object indices shift down). Plain .zmx export cannot carry bundles; save native.',
      component:
        'NSC {target:"component", op:"add", component, reference?, position?, flip?, coating?, clearRadius?, mount?, name?}: places a sequential component (the component field of the component operation) as an anchor null frame plus one SLEN/EVAS object per glass element along the anchor\'s local +z, first vertex at the anchor, recorded as one group (move the part by moving the anchor; {op:"remove", id: anchor} deletes it). flip reverses the part. coating names a coating for every air-glass face. clearRadius (design units) caps the aperture radius; one radius per lens object (the engine needs equal front, rear and edge apertures). mount as in the mount target. STANDARD and EVENASPH surfaces only; ball lenses need clearRadius below the ball radius. A part in other units (for example inches) is converted to the design\'s units. The part\'s glasses join the design.',
      mount:
        'NSC {target:"mount", op:"set", id, objects?, mount:{outerDiameter, bore, length, offset}} (mm): a mount tube around the local z axis of object id (a placed part\'s anchor, a fibre anchor, or a lens object), front face at offset along that axis (negative: behind the frame, as for a fibre ferrule). The mount belongs to the object\'s group; an object without one gets its own, holding id and the listed objects (for example a doublet\'s second element) and counts in inspect envelope/boxOverlaps, layout, export placements and NSC search constraints. It is not a traced object (engine polygon objects must be convex): instead the lens objects of the group get aperture radii no larger than the bore radius. {op:"remove", id} removes it (lens apertures stay as they are). Mount dimensions are inputs, for example from the vendor\'s drawing, or lens diameter plus wall for a custom housing.',
      coating:
        'NSC {target:"coating", op:"add", name, reflectance, transmittance?}: a coating defined by value (same for s and p, all angles and wavelengths; transmittance defaults to 1 - reflectance, the rest is absorbed), written into the design\'s coating file (OWB-COATINGS.DAT). Assign it to faces with an object edit\'s coatings.',
      elements:
        'Sequential {target:"element", from, to, decenter:[dx,dy], tilt:[tx,ty,tz]} decentres/tilts surfaces from..to about the front vertex by inserting coordinate breaks (design units, degrees); downstream surfaces keep their positions.',
      objectIds:
        '1-based prescription indices. Add appends; remove supports the last unreferenced object only.',
      surfaceIds: 'Stable string IDs. Add supports before:<surface ID>; defaults to before the image.',
      wavelengthWeights: 'Relative weights; wavelength values are micrometres.',
      simulation:
        'Creation and edits do not establish physical validity. Run inspect before trace; engine rejects unsupported physics.',
    },
  };
}
