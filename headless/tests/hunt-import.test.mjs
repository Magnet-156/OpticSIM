// Regression tests for the import, export and loading defects found by the
// December 2026 hunt (headless 0.14.0): ZMX system records read wrongly
// (RAIM, GFAC, POLS), glasses the engine refuses reported as ready, a silent
// fall-back to built-in glass data, lenient number and line-end parsing,
// allowRecords handling, floating apertures on automatic semi-diameters and
// the aiming mode missing from describe.
// Everything here is synthetic (made-up prescriptions and a made-up AGF
// glass); no catalogue data folder is needed.
import test, {after} from 'node:test';
// These tests define their glass sources themselves: no Glasscat folder.
delete process.env.OWB_CATALOG_DIR;
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Workbench} from '../headless/api.mjs';
import {createDesign, describeDesign, exportDesign, importDesign, patchDesign} from '../headless/design.mjs';
import {loadDesign} from '../headless/load.mjs';
import {extractComponent, parseCatalogue} from '../headless/component.mjs';
import {indexLibrary, prepareStock, searchLibrary} from '../headless/library.mjs';
import {parseAgf} from '../lib/optics/files.ts';
import {encodeZmf} from './helpers/vendor-zmx.mjs';

const wb = new Workbench({pythonWorkers: 1});
after(() => wb.close());
const folders = [];
after(() => Promise.all(folders.map(dir => rm(dir, {recursive: true, force: true}))));
const folder = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'owb-hunt-import-'));
  folders.push(dir);
  return dir;
};

/** A biconvex singlet as a ZMX file would write it. header: extra system records;
 * front/back: extra records on the two lens surfaces; fixed: whether the two
 * semi-diameters are fixed (DIAM v 1) or automatic (DIAM v 0). */
const prescription = ({
  header = [],
  front = [],
  back = [],
  glass = 'GLAS N-BK7 0 0 1.5168 64.17 0 0 0 0 0 0',
  gcat = 'SCHOTT',
  fields = ['FTYP 0 0 1 1 0 0 0', 'XFLN 0', 'YFLN 0', 'FWGN 1'],
  thickness = '5',
  fixed = [true, true],
} = {}) =>
  [
    'VERS 140522 0 36720',
    'MODE SEQ',
    'NAME hunt import',
    'UNIT MM X W X CM MR CPMM',
    'ENPD 10',
    'ENVD 20 1 0',
    `GCAT ${gcat}`,
    ...header,
    ...fields,
    'WAVM 1 0.5875618 1',
    'PWAV 1',
    'SURF 0',
    '  TYPE STANDARD',
    '  CURV 0.0 0 0 0 0 ""',
    '  DISZ INFINITY',
    '  DIAM 0 0 0 0 1 ""',
    'SURF 1',
    '  STOP',
    '  TYPE STANDARD',
    '  CURV 0.02 0 0 0 0 ""',
    `  DISZ ${thickness}`,
    `  ${glass}`,
    `  DIAM 6 ${fixed[0] ? 1 : 0} 0 0 1 ""`,
    ...front.map(row => `  ${row}`),
    'SURF 2',
    '  TYPE STANDARD',
    '  CURV -0.02 0 0 0 0 ""',
    '  DISZ 47',
    `  DIAM 6 ${fixed[1] ? 1 : 0} 0 0 1 ""`,
    ...back.map(row => `  ${row}`),
    'SURF 3',
    '  TYPE STANDARD',
    '  CURV 0.0 0 0 0 0 ""',
    '  DISZ 0',
    '  DIAM 1 0 0 0 1 ""',
  ].join('\n') + '\n';
const read = options => importDesign(prescription(options), 'hunt.zmx');
const issuesOf = (design, record) => design.issues.filter(i => i.record === record);

/** A one-glass AGF catalogue (a made-up Sellmeier glass). td: the reference
 * temperature of its TD record (none when undefined); rows: extra records. */
const agf = (name, {td, rows = []} = {}) =>
  [
    'CC Synthetic test catalogue - not vendor data',
    `NM ${name} 2 0 1.603 45.0 0 0`,
    'CD 1.4 0.008 0.2 0.04 1.0 100 0 0 0 0',
    ...(td === undefined ? [] : [`TD 1.0E-6 1.0E-8 0 5.0E-7 5.0E-10 0.2 ${td}`]),
    'LD 0.35 2.5',
    ...rows,
  ].join('\r\n') + '\r\n';
const usingGlass = (name, gcat = 'SYNCAT') => ({glass: `GLAS ${name} 0 0 1.6 45 0 0 0 0 0 0`, gcat});
const REFUSAL = name =>
  `${name}: catalogue reference temperature is not 20°C; thermal normalization is required.`;

test('RAIM: the aiming mode is the second value, on import and on export', () => {
  const off = read({header: ['RAIM 0 0 1 1 0 0 0 0 0']});
  assert.equal(off.aiming, 'paraxial');
  assert.deepEqual(issuesOf(off, 'RAIM'), []);
  // 1 (paraxial aiming) and 2 (real aiming) as ZMX files write them, and the
  // first-value form this toolkit wrote up to 0.14.0.
  for (const line of ['RAIM 0 1 1 1 0 0 0 0 0', 'RAIM 0 2 1 1 0 0 0 0 0', 'RAIM 1 0 1 0 0 0 0 0 0']) {
    const design = read({header: [line]});
    assert.equal(design.aiming, 'robust', line);
    assert.deepEqual(
      issuesOf(design, 'RAIM').map(i => i.severity),
      ['warning'],
      line,
    );
    assert.match(issuesOf(design, 'RAIM')[0].message, /Real ray aiming is used/);
  }
  const written = design =>
    exportDesign(design, 'zmx')
      .split(/\r?\n/)
      .find(line => line.startsWith('RAIM'));
  assert.equal(written(off), 'RAIM 0 0 1 1 0 0 0 0 0');
  assert.equal(written(read({header: ['RAIM 0 2 1 1 0 0 0 0 0']})), 'RAIM 0 2 1 1 0 0 0 0 0');
  for (const aiming of ['paraxial', 'robust']) {
    const design = patchDesign(createDesign({preset: 'doublet'}), [{target: 'system', aiming}]);
    assert.equal(importDesign(exportDesign(design, 'zmx'), 'again.zmx').aiming, aiming);
  }
});

test('GFAC: a pupil apodization other than uniform blocks until it is allowed knowingly', async () => {
  for (const line of ['GFAC 0 0', 'GFAC 1 0']) assert.deepEqual(issuesOf(read({header: [line]}), 'GFAC'), []);
  for (const line of ['GFAC 1 1', 'GFAC 2.33 1', 'GFAC 0 2']) {
    const issues = issuesOf(read({header: [line]}), 'GFAC');
    assert.deepEqual(
      issues.map(i => i.severity),
      ['error'],
      line,
    );
    assert.match(issues[0].message, /apodization/i);
  }
  const text = prescription({header: ['GFAC 1 1']});
  const strict = await loadDesign({text, filename: 'gaussian.zmx'});
  assert.equal(strict.audit.ready, false);
  assert.deepEqual(
    strict.audit.blocking.map(b => b.record),
    ['GFAC'],
  );
  const allowed = await loadDesign({text, filename: 'gaussian.zmx', allowRecords: ['GFAC']});
  assert.equal(allowed.audit.ready, true, JSON.stringify(allowed.audit.blocking));
  assert.deepEqual(
    allowed.audit.dropped.map(d => [d.record, d.reason]),
    [['GFAC', 'pupil apodization is not modelled: rays are weighted uniformly']],
  );
});

test('POLS: unpolarized light passes without an issue; polarized light is reported once', async () => {
  const unpolarized = {header: ['POLS 1 0 1 0 0 1 0']},
    polarized = {header: ['POLS 0 1 1 9.0E+1 0 1 0']};
  assert.deepEqual(issuesOf(read(unpolarized), 'POLS'), []);
  assert.deepEqual(
    issuesOf(read(polarized), 'POLS').map(i => [i.severity, i.message]),
    [['error', 'Active source polarization is not yet reproduced.']],
  );
  const plain = await loadDesign({text: prescription(unpolarized), filename: 'plain.zmx'});
  assert.equal(plain.audit.ready, true, JSON.stringify(plain.audit.blocking));
  assert.deepEqual(plain.audit.dropped, []);
  const circular = await loadDesign({text: prescription(polarized), filename: 'circular.zmx'});
  assert.equal(circular.audit.ready, false);
  assert.deepEqual(
    circular.audit.blocking.map(b => b.record),
    ['POLS'],
  );
  const reviewed = await loadDesign({
    text: prescription(polarized),
    filename: 'circular.zmx',
    allowRecords: ['POLS'],
  });
  assert.equal(reviewed.audit.ready, true);
});

test('a glass whose AGF reference temperature is not 20 °C blocks load and component', async () => {
  const text = prescription(usingGlass('SYN-HOT'));
  const hot = {text: agf('SYN-HOT', {td: 25}), filename: 'SYNCAT.AGF'};
  const loaded = await loadDesign({text, filename: 'hot.zmx', agf: [hot.text]});
  assert.equal(loaded.audit.ready, false);
  assert.deepEqual(
    loaded.audit.blocking.map(b => [b.severity, b.glass, b.message]),
    [['error', 'SYN-HOT', REFUSAL('SYN-HOT')]],
  );
  assert.doesNotMatch(loaded.audit.note, /Ready to trace/);
  assert.match(loaded.audit.note, /20 °C/);
  assert.throws(
    () => extractComponent({text, filename: 'hot.zmx', agf: [hot]}),
    e =>
      e.code === 'PHYSICS_REJECTED' &&
      e.message.includes(REFUSAL('SYN-HOT')) &&
      e.details.glasses[0].glass === 'SYN-HOT' &&
      e.details.glasses[0].catalog === 'SYNCAT',
  );
  // A 20 °C reference temperature, or no thermal record at all, is accepted.
  for (const td of [20, undefined]) {
    const fine = {text: agf('SYN-HOT', {td}), filename: 'SYNCAT.AGF'};
    const ready = await loadDesign({text, filename: 'fine.zmx', agf: [fine.text]});
    assert.equal(ready.audit.ready, true, JSON.stringify(ready.audit.blocking));
    assert.match(ready.audit.note, /Ready to trace/);
    assert.equal(extractComponent({text, filename: 'fine.zmx', agf: [fine]}).component.glasses.length, 1);
  }
});

test('the load-time glass refusal is the engine’s own: trace, component and library agree', async () => {
  const text = prescription(usingGlass('SYN-HOT'));
  const hot = agf('SYN-HOT', {td: 25});
  const loaded = await wb.execute({operation: 'load', text, filename: 'hot.zmx', agf: [hot]});
  assert.equal(loaded.audit.ready, false);
  await assert.rejects(
    wb.execute({operation: 'trace', design: loaded.design, options: {rings: 4}}),
    e => e.code === 'PHYSICS_REJECTED' && e.message.includes(loaded.audit.blocking[0].message),
  );
  await assert.rejects(
    wb.execute({operation: 'component', text, filename: 'hot.zmx', agf: [hot]}),
    e => e.code === 'PHYSICS_REJECTED' && e.message.includes(REFUSAL('SYN-HOT')),
  );
  // A stock catalogue beside a Glasscat folder, as in a catalogue data folder, and
  // a vendor .zmx with its AGF next to it.
  const [stock, glasscat, vendor] = [await folder(), await folder(), await folder()];
  await writeFile(join(glasscat, 'SYNCAT.AGF'), hot);
  await writeFile(join(glasscat, 'FINECAT.AGF'), agf('SYN-FINE', {td: 20}));
  await writeFile(
    join(stock, 'SYNSTOCK.ZMF'),
    encodeZmf([
      {name: 'HOT-50', text: prescription(usingGlass('SYN-HOT')), efl: 50},
      {name: 'FINE-50', text: prescription(usingGlass('SYN-FINE', 'FINECAT')), efl: 50},
    ]),
  );
  const found = await wb.execute({
    operation: 'library',
    directory: stock,
    glassCatalogs: glasscat,
    includeUnavailable: true,
  });
  const byPart = Object.fromEntries(found.entries.map(e => [e.part, e]));
  assert.equal(byPart['FINE-50'].status, 'ok');
  assert.equal(byPart['HOT-50'].status, 'blocked');
  assert.deepEqual(byPart['HOT-50'].blockedGlasses, [
    {glass: 'SYN-HOT', catalog: 'SYNCAT', reason: REFUSAL('SYN-HOT')},
  ]);
  const usable = await wb.execute({operation: 'library', directory: stock, glassCatalogs: glasscat});
  assert.deepEqual(
    usable.entries.map(e => e.part),
    ['FINE-50'],
  );
  assert.deepEqual(usable.unavailable.byStatus, {blocked: ['SYNSTOCK.ZMF#HOT-50']});
  await writeFile(join(vendor, 'hot.zmx'), text);
  await writeFile(join(vendor, 'SYNCAT.AGF'), hot);
  const listed = await wb.execute({operation: 'library', directory: vendor, includeUnavailable: true});
  assert.equal(listed.entries[0].status, 'blocked');
  assert.ok(listed.entries[0].problem.message.includes(REFUSAL('SYN-HOT')));
});

test('stock parts with a refused glass are blocked when decoded, without the engine', async () => {
  const [stock, glasscat] = [await folder(), await folder()];
  await writeFile(join(glasscat, 'SYNCAT.AGF'), agf('SYN-HOT', {td: 23}));
  await writeFile(
    join(stock, 'SYNSTOCK.ZMF'),
    encodeZmf([{name: 'HOT-50', text: prescription(usingGlass('SYN-HOT')), efl: 50}]),
  );
  const index = await indexLibrary(stock, async () => ({efl: 50, bfl: 48}), {glasscat});
  await prepareStock(index, {}, async () => true);
  assert.equal(index.entries[0].status, 'blocked');
  assert.equal(index.entries[0].problem.code, 'PHYSICS_REJECTED');
  assert.ok(index.entries[0].problem.message.includes(REFUSAL('SYN-HOT')));
  assert.equal(searchLibrary(index, {}).matches, 0);
});

test('a glass rejected in its catalogue and left to built-in data is announced', async () => {
  const glasscat = await folder();
  // Hoya writes -9.99E+02 for "no data": the strict parser rejects the glass.
  const catalogue = agf('N-BK7', {td: 20, rows: ['IT 0.35 -9.99E+02 25.0', 'IT 0.50 0.998 25.0']});
  assert.deepEqual(parseCatalogue(catalogue, 'SYNCAT.AGF'), {
    glasses: [],
    rejected: [{name: 'N-BK7', reason: 'Invalid transmission record for N-BK7.'}],
  });
  await writeFile(join(glasscat, 'SYNCAT.AGF'), catalogue);
  const text = prescription({gcat: 'SYNCAT'});
  const loaded = await loadDesign({text, filename: 'rejected.zmx', glassCatalogs: glasscat});
  assert.deepEqual(loaded.audit.glassSources, [
    {
      name: 'N-BK7',
      source: 'built-in',
      rejectedIn: [{catalog: 'SYNCAT', reason: 'Invalid transmission record for N-BK7.'}],
    },
  ]);
  assert.equal(loaded.audit.ready, true);
  assert.deepEqual(
    loaded.audit.warnings.map(w => [w.severity, w.glass]),
    [['warning', 'N-BK7']],
  );
  for (const part of [/N-BK7/, /SYNCAT/, /Invalid transmission record for N-BK7/, /built-in/])
    assert.match(loaded.audit.warnings[0].message, part);
  const part = extractComponent({
    text,
    filename: 'rejected.zmx',
    agf: [{text: catalogue, filename: 'SYNCAT.AGF'}],
  });
  const note = part.audit.notes.find(row => /built-in/.test(row));
  for (const piece of [/N-BK7/, /SYNCAT/, /Invalid transmission record for N-BK7/]) assert.match(note, piece);
  // A glass no catalogue rejected is resolved without a warning or a note.
  const plain = await loadDesign({text: prescription(), filename: 'plain.zmx'});
  assert.deepEqual(plain.audit.warnings, []);
  assert.equal(extractComponent({text: prescription(), filename: 'plain.zmx'}).audit.notes, undefined);
});

test('numbers are parsed strictly: prefixed and malformed tokens are refused', () => {
  for (const token of ['0x10', '0b11', '0o17', '1e', '5..', '--5'])
    assert.throws(
      () => read({thickness: token}),
      e => e.code === 'INVALID_DESIGN' && e.message.includes(`Invalid numeric token: ${token}`),
      token,
    );
  for (const [token, value] of [
    ['5.0D+00', 5],
    ['5.', 5],
    ['.5', 0.5],
    ['+5', 5],
    ['5E0', 5],
    ['5.0e-1', 0.5],
  ])
    assert.equal(read({thickness: token}).surfaces[1].thickness, value, token);
});

test('fewer field values than FTYP announces are reported, in import and in load', async () => {
  const short = {fields: ['FTYP 0 0 3 1 0 0 0', 'XFLN 0', 'YFLN 0', 'FWGN 1']};
  const design = read(short);
  assert.equal(design.fields.length, 3);
  const [warning, ...more] = issuesOf(design, 'FTYP');
  assert.deepEqual(more, []);
  assert.equal(warning.severity, 'warning');
  assert.match(warning.message, /announces 3 fields/);
  // The warning describes the file: it survives saving and re-importing.
  assert.deepEqual(issuesOf(importDesign(exportDesign(design), 'saved.optics.json'), 'FTYP'), [warning]);
  const loaded = await loadDesign({text: prescription(short), filename: 'short.zmx'});
  assert.equal(loaded.audit.ready, true);
  assert.deepEqual(
    loaded.audit.warnings.map(w => w.message),
    [warning.message],
  );
  // Also when the original text stops being re-audited (every record reviewed).
  const reviewed = await loadDesign({
    text: prescription({...short, header: ['GFAC 1 1']}),
    filename: 'short.zmx',
    allowRecords: ['GFAC'],
  });
  assert.equal(reviewed.design.source, undefined);
  assert.deepEqual(
    reviewed.audit.warnings.map(w => w.message),
    [warning.message],
  );
  // Complete lists, as ZMX files write them (padded to 12 values), raise nothing.
  const zeros = Array(12).fill(0).join(' ');
  for (const fields of [
    ['FTYP 0 0 3 1 0 0 0', 'XFLN 0 0 0', 'YFLN 0 5 7', 'FWGN 1 1 1'],
    [
      'FTYP 0 0 3 1 0 0 0',
      `XFLN ${zeros}`,
      `YFLN 0 5 7 ${Array(9).fill(0).join(' ')}`,
      `FWGN 1 1 1 ${zeros}`,
    ],
  ])
    assert.deepEqual(issuesOf(read({fields}), 'FTYP'), []);
});

test('files with bare carriage-return line ends are read like any other', async () => {
  const front = ['FLAP 0 6 0'];
  const lf = prescription({front}),
    cr = lf.replace(/\n/g, '\r');
  assert.ok(!cr.includes('\n'));
  const strip = design => ({...design, source: null});
  assert.deepEqual(strip(importDesign(cr, 'cr.zmx')), strip(importDesign(lf, 'cr.zmx')));
  const [a, b] = [
    await loadDesign({text: cr, filename: 'cr.zmx'}),
    await loadDesign({text: lf, filename: 'cr.zmx'}),
  ];
  assert.deepEqual(a.audit.floatingApertures, [{surface: 's1', radius: 6}]);
  assert.deepEqual(a.audit.floatingApertures, b.audit.floatingApertures);
  const catalogue = agf('SYN-ONE', {td: 20}) + agf('SYN-TWO', {td: 20}).split('\r\n').slice(1).join('\r\n');
  const bare = catalogue.replace(/\r\n/g, '\r');
  assert.ok(!bare.includes('\n'));
  assert.deepEqual(parseAgf(bare, 'SYNCAT.AGF'), parseAgf(catalogue, 'SYNCAT.AGF'));
  assert.deepEqual(
    parseAgf(bare, 'SYNCAT.AGF').map(g => g.name),
    ['SYN-ONE', 'SYN-TWO'],
  );
  assert.deepEqual(
    parseCatalogue(bare, 'SYNCAT.AGF').glasses.map(g => [g.name, g.coefficients.length, g.thermal[6]]),
    [
      ['SYN-ONE', 10, 20],
      ['SYN-TWO', 10, 20],
    ],
  );
});

test('allowRecords given as one string is read as a one-element list', async () => {
  const text = prescription({
    header: ['GFAC 1 1'],
    front: ['POPS 0 0 0 0 0 0 0 0 1 1 1 1 0 0 0 0'],
  });
  const asList = await loadDesign({text, filename: 'a.zmx', allowRecords: ['non-optical']}),
    asString = await loadDesign({text, filename: 'a.zmx', allowRecords: 'non-optical'});
  assert.deepEqual(asString.audit, asList.audit);
  assert.deepEqual(
    asString.audit.dropped.map(d => d.record),
    ['POPS'],
  );
  const one = await loadDesign({text: prescription({header: ['GFAC 1 1']}), allowRecords: 'gfac'});
  assert.equal(one.audit.ready, true);
  const scattering = prescription({front: ['SCAT 1 0.5 0 0 0 0']});
  assert.deepEqual(
    extractComponent({text: scattering, filename: 's.zmx', allowRecords: 'scat'}).audit.dropped,
    extractComponent({text: scattering, filename: 's.zmx', allowRecords: ['SCAT']}).audit.dropped,
  );
  for (const bad of ['', ' ', 5, {}, [5], [''], ['POPS', null]]) {
    await assert.rejects(
      loadDesign({text, filename: 'a.zmx', allowRecords: bad}),
      e => e.code === 'INVALID_REQUEST' && /allowRecords/.test(e.message),
      JSON.stringify(bad),
    );
    assert.throws(
      () => extractComponent({text: scattering, filename: 's.zmx', allowRecords: bad}),
      e => e.code === 'INVALID_REQUEST' && /allowRecords/.test(e.message),
      JSON.stringify(bad),
    );
  }
});

test('component refuses to allow a record that load never allows', () => {
  // A model glass is imported as air: allowing GLAS would extract a lens of air.
  const model = prescription({glass: 'GLAS ___BLANK 1 0 1.5168 64.17 0 0 0 0 0 0'});
  assert.throws(
    () => extractComponent({text: model, filename: 'model.zmx'}),
    e => e.code === 'PHYSICS_REJECTED' && e.details.blocking[0].record === 'GLAS',
  );
  for (const allowRecords of [['GLAS'], ['SCAT', 'glas'], 'glas'])
    assert.throws(
      () => extractComponent({text: model, filename: 'model.zmx', allowRecords}),
      e => e.code === 'INVALID_REQUEST' && /GLAS cannot be allowed/.test(e.message),
      JSON.stringify(allowRecords),
    );
  assert.throws(
    () => extractComponent({text: prescription(), filename: 'plain.zmx', allowRecords: ['CURV']}),
    e => e.code === 'INVALID_REQUEST' && /CURV cannot be allowed/.test(e.message),
  );
});

test('a floating aperture clips only where the semi-diameter is fixed', async () => {
  const flap = ['FLAP 0 6 0'];
  const circular = {type: 'circular', min: 0, max: 6, x: 6, y: 6};
  const fixed = read({front: flap, back: flap});
  assert.deepEqual(
    fixed.surfaces.slice(1, 3).map(s => s.aperture),
    [circular, circular],
  );
  // Automatic semi-diameters (DIAM v 0): the source tool resizes them, so it never clips there.
  const automatic = read({front: flap, back: flap, fixed: [false, false]});
  assert.deepEqual(
    automatic.surfaces.slice(1, 3).map(s => s.aperture.type),
    ['none', 'none'],
  );
  assert.ok(
    automatic.surfaces.slice(1, 3).every(s => s.raw.some(row => /^\s*FLAP\b/.test(row))),
    'the record is kept for export',
  );
  const mixed = {front: flap, back: flap, fixed: [true, false]};
  assert.deepEqual(
    read(mixed)
      .surfaces.slice(1, 3)
      .map(s => s.aperture.type),
    ['circular', 'none'],
  );
  const loaded = await loadDesign({text: prescription(mixed), filename: 'mixed.zmx'});
  assert.deepEqual(loaded.audit.floatingApertures, [{surface: 's1', radius: 6}]);
  assert.match(loaded.audit.floatingAperturesNote, /fixed semi-diameter/);
  const none = await loadDesign({
    text: prescription({front: flap, back: flap, fixed: [false, false]}),
    filename: 'automatic.zmx',
  });
  assert.equal(none.audit.floatingApertures, undefined);
  const part = extractComponent({text: prescription(mixed), filename: 'mixed.zmx'});
  assert.deepEqual(
    part.component.surfaces.slice(1, -1).map(s => s.aperture.type),
    ['circular', 'none'],
  );
  const note = part.audit.notes.find(row => /floating apertures/i.test(row));
  assert.match(note, /on s1 are carried over/);
});

test('describe reports the ray-aiming mode of a sequential design', () => {
  const singlet = createDesign({preset: 'singlet'});
  assert.equal(describeDesign(singlet).aiming, 'paraxial');
  assert.equal(describeDesign(patchDesign(singlet, [{target: 'system', aiming: 'robust'}])).aiming, 'robust');
  assert.ok(!Object.hasOwn(describeDesign(createDesign({preset: 'nsc-singlet'})), 'aiming'));
});
