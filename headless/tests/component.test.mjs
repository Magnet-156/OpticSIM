// Vendor components (Thorlabs-style .zmx downloads): audited extraction, exact
// glass resolution, insert/replace/flip checked against independent paraxial
// traces and sag evaluations, the local library, the design report, and the
// MCP/CLI interfaces an agent uses for them.
import test from 'node:test';
// These tests define their glass sources themselves: no Glasscat folder.
delete process.env.OWB_CATALOG_DIR;
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Workbench} from '../headless/api.mjs';
import {createDesign} from '../headless/design.mjs';
import {
  extractComponent,
  insertComponent,
  replaceElement,
  componentSurfaces,
  parseCatalogue,
} from '../headless/component.mjs';
import {searchLibrary} from '../headless/library.mjs';
import {surfaceSag} from '../headless/geometry.mjs';
import {McpSession} from '../headless/mcp.mjs';
import {decodeOpticalFile} from '../lib/optics/model.ts';
import {parseAgf} from '../lib/optics/files.ts';
import {NBK7, sellmeier} from './helpers/reference-optics.mjs';
import {PARTS, SYN_AGF, paraxial, synIndex, vendorZmx, writeVendorLibrary} from './helpers/vendor-zmx.mjs';

const D = 0.5875618;
const root = fileURLToPath(new URL('..', import.meta.url));
const FIXTURE = fileURLToPath(new URL('./fixtures/thorlabs-354710-c.zmx', import.meta.url));
const near = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b}`);
// Radii pass through the file's curvature (1/R): equal to a few ULP.
const radii = (actual, expected) => {
  assert.equal(actual.length, expected.length);
  actual.forEach((r, i) => near(r, expected[i], 1e-13 * Math.abs(expected[i]), `radius ${i}`));
};
const part = (file, extra = {}) => extractComponent({text: vendorZmx(PARTS[file]), filename: file, ...extra});
const library = async () => writeVendorLibrary(await mkdtemp(join(tmpdir(), 'owb-vendor-')));
const physical = design => design.surfaces.slice(1, -1);

test('Thorlabs 354710-C: every vendor record is audited and the prescription is carried over exactly', async () => {
  const text = decodeOpticalFile(await readFile(FIXTURE)).text;
  const r = extractComponent({text, filename: 'thorlabs-354710-c.zmx'});
  assert.deepEqual(r.audit.dropped.map(d => `${d.scope} ${d.record}`).sort(), [
    's1 COAT',
    's1 POPS',
    's2 POPS',
    's3 POPS',
    's4 POPS',
    'system GLRS',
    'system ROPD',
  ]);
  assert.ok(r.audit.dropped.every(d => d.reason && d.message));
  assert.deepEqual(r.provenance.range, ['s1', 's4']);
  assert.equal(r.provenance.vendorGapAfter, 0.2499991927943);
  const [lens, back, w1, w2] = physical(r.component);
  assert.equal(lens.type, 'EVENASPH');
  assert.equal(lens.radius, 1 / 1.1821736792829385);
  assert.equal(lens.conic, -0.4776343430417);
  assert.deepEqual(
    lens.params.slice(0, 6),
    [0, -6.313587842251e-3, -9.394960901464e-3, -1.707674864971e-2, 8.070222726967e-3, -2.139444912229e-2],
  );
  assert.equal(lens.thickness, 0.8625269152715);
  assert.equal(lens.material, 'D-ZK3M');
  assert.ok(lens.stop);
  assert.equal(back.thickness, 0.5232428185297);
  assert.equal(w1.material, 'BK7');
  assert.equal(w2.thickness, 0.2499991927943);
  assert.ok(r.component.surfaces.every(s => s.raw.length === 0));
  assert.equal(r.component.surfaces[0].thickness, 'Infinity');
  assert.deepEqual(r.component.aperture, {type: 'EPD', value: 1.5}); // the vendor pupil fits the front surface
  assert.deepEqual(
    r.elements.map(e => e.type),
    ['aspheric plano-convex', 'window/plate'],
  );
  assert.deepEqual(r.component.glasses, []); // nothing invented for D-ZK3M
});

test('blocking records stop extraction until explicitly allowed; ranges are checked', () => {
  assert.throws(
    () => part('SYN-SCATTER.zmx'),
    e =>
      e.code === 'PHYSICS_REJECTED' &&
      e.details.blocking[0].surface === 's1' &&
      e.details.blocking[0].record === 'SCAT',
  );
  const allowed = part('SYN-SCATTER.zmx', {allowRecords: ['scat']});
  assert.ok(
    allowed.audit.dropped.some(
      d => d.scope === 's1' && d.record === 'SCAT' && /allowed by the caller/.test(d.reason),
    ),
  );
  assert.throws(() => part('SYN-ACH-50.zmx', {to: 's2'}), /ends inside glass/);
  assert.throws(() => part('SYN-ACH-50.zmx', {from: 's9'}), /Available: s1, s2, s3/);
  const front = part('SYN-ACH-50.zmx', {from: 's2'});
  radii(
    physical(front.component).map(s => s.radius),
    [-19.1, -249.56],
  );
});

test("glass data follows the vendor file's GCAT order and every choice is recorded", () => {
  const other = SYN_AGF.replace(/^CD 1\.4 /m, 'CD 1.5 ');
  assert.notEqual(other, SYN_AGF);
  const agf = [
    {text: SYN_AGF, filename: 'ALPHA.AGF'},
    {text: other, filename: 'BETA.AGF'},
  ];
  const listed = extractComponent({
    text: vendorZmx({...PARTS['SYN-ASPH-8.zmx'], gcat: 'BETA ALPHA'}),
    filename: 'a.zmx',
    agf,
  });
  assert.deepEqual(listed.audit.glassSources, [
    {name: 'SYN-TESTGLASS', source: 'AGF', catalog: 'BETA', inGcat: true, alsoDefinedIn: ['ALPHA']},
  ]);
  assert.equal(listed.component.glasses[0].coefficients[0], 1.5);
  const unlisted = extractComponent({text: vendorZmx(PARTS['SYN-ASPH-8.zmx']), filename: 'a.zmx', agf});
  assert.deepEqual(unlisted.audit.glassSources, [
    {name: 'SYN-TESTGLASS', source: 'AGF', catalog: 'ALPHA', inGcat: false, alsoDefinedIn: ['BETA']},
  ]);
  assert.deepEqual(part('SYN-PCX-50.zmx').audit.glassSources, [{name: 'N-BK7', source: 'built-in'}]);
});

test('catalogues are parsed glass by glass: an invalid entry is left out and reported, never repaired', () => {
  // A "no data" transmission of -999, as in some glass makers' catalogues.
  const broken =
    SYN_AGF.replace(/^NM SYN-TESTGLASS /m, 'NM SYN-OTHER ').replace(/\r\n$/, '') + '\r\nIT 0.30 -999 10\r\n';
  const text = SYN_AGF + broken;
  assert.throws(() => parseAgf(text, 'MIXED.AGF'), /Invalid transmission record for SYN-OTHER/); // the inherited parser, unchanged
  const {glasses, rejected} = parseCatalogue(text, 'MIXED.AGF');
  assert.deepEqual(
    glasses.map(g => [g.name, g.catalog]),
    [['SYN-TESTGLASS', 'MIXED']],
  );
  assert.deepEqual(rejected, [{name: 'SYN-OTHER', reason: 'Invalid transmission record for SYN-OTHER.'}]);
  const usesRejected = extractComponent({
    text: vendorZmx({
      ...PARTS['SYN-ASPH-8.zmx'],
      surfaces: PARTS['SYN-ASPH-8.zmx'].surfaces.map((s, i) => (i === 0 ? {...s, glass: 'SYN-OTHER'} : s)),
    }),
    filename: 'a.zmx',
    agf: [{text, filename: 'MIXED.AGF'}],
  });
  assert.deepEqual(usesRejected.audit.glassSources, [
    {
      name: 'SYN-OTHER',
      source: 'built-in',
      rejectedIn: [{catalog: 'MIXED', reason: 'Invalid transmission record for SYN-OTHER.'}],
    },
  ]);
  assert.deepEqual(usesRejected.component.glasses, []);
});

test('flip reverses a part exactly: reversed order, negated sag at every height, double flip is the identity', () => {
  const ach = part('SYN-ACH-50.zmx').component;
  const flipped = componentSurfaces(ach, {flip: true});
  radii(
    flipped.map(s => s.radius),
    [249.56, 19.1, -28.59],
  );
  assert.deepEqual(
    flipped.map(s => s.material),
    ['N-SF6HT', 'N-BAF10', 'AIR'],
  );
  assert.deepEqual(
    flipped.map(s => s.thickness),
    [2.5, 9, 42.5],
  );
  const twice = componentSurfaces(
    {...ach, surfaces: [ach.surfaces[0], ...flipped, ach.surfaces.at(-1)]},
    {flip: true},
  );
  assert.deepEqual(twice, physical(ach));
  const asphere = part('SYN-ASPH-8.zmx').component,
    reversed = componentSurfaces(asphere, {flip: true}),
    k = reversed.length;
  for (let i = 0; i < k; i++)
    for (const r of [0, 0.7, 1.9, 3.1, 3.5]) {
      const original = physical(asphere)[k - 1 - i];
      near(surfaceSag(reversed[i], r), -surfaceSag(original, r), 1e-15, `sag ${i} at ${r}`);
    }
});

test('units: an inch prescription inserted into a millimetre design keeps its shape (aspheric terms included)', () => {
  const target = createDesign({preset: 'singlet'});
  const mm = insertComponent(target, part('SYN-PCX-50.zmx').component, {before: 'image'});
  const inch = insertComponent(target, part('SYN-PCX-50-IN.zmx').component, {before: 'image'});
  assert.equal(inch.scale, 25.4);
  const [a, b] = [mm, inch].map(r => r.design.surfaces.filter(s => r.surfaces.includes(s.id)));
  for (let i = 0; i < a.length; i++)
    for (const key of ['radius', 'thickness', 'semiDiameter'])
      near(b[i][key], a[i][key], 1e-12 * Math.max(1, Math.abs(a[i][key])), `${key} ${i}`);
  // The same asphere numbers read as inches: sag_mm(r) = 25.4 sag_in(r / 25.4).
  const inchAsphere = extractComponent({
    text: vendorZmx({...PARTS['SYN-ASPH-8.zmx'], units: 'IN'}),
    filename: 'in.zmx',
  }).component;
  const placed = insertComponent(target, inchAsphere, {before: 'image'});
  const surface = placed.design.surfaces.find(s => s.id === placed.surfaces[0]),
    original = physical(inchAsphere)[0];
  for (const r of [0.5, 20, 50, 88.9])
    near(
      surfaceSag(surface, r),
      25.4 * surfaceSag(original, r / 25.4),
      1e-12 * 25.4 * 3.5,
      `asphere sag at ${r} mm`,
    );
});

test('insert and replace: surface IDs, gaps, stop handling, glass merging and refusals', () => {
  const doublet = createDesign({preset: 'doublet'});
  const ach = part('SYN-ACH-50.zmx').component;
  const replaced = replaceElement(doublet, ach, {from: 's1', to: 's3'});
  assert.deepEqual(replaced.surfaces, ['L1.1', 'L1.2', 'L1.3']);
  assert.equal(replaced.stopMoved, 'L1.1');
  assert.deepEqual(
    replaced.design.surfaces.map(s => s.id),
    ['object', 'L1.1', 'L1.2', 'L1.3', 'image'],
  );
  assert.equal(
    replaced.design.surfaces.find(s => s.id === 'L1.3').thickness,
    doublet.surfaces.find(s => s.id === 's3').thickness,
  );
  assert.deepEqual(
    replaced.design.surfaces.filter(s => s.stop).map(s => s.id),
    ['L1.1'],
  );
  const added = insertComponent(replaced.design, part('SYN-PCX-100.zmx').component, {
    before: 'image',
    gapBefore: 10,
    gapAfter: 30,
    flip: true,
  });
  assert.deepEqual(added.surfaces, ['L2.1', 'L2.2']);
  assert.equal(added.design.surfaces.find(s => s.id === 'L1.3').thickness, 10);
  assert.equal(added.design.surfaces.find(s => s.id === 'L2.2').thickness, 30);
  radii(
    added.design.surfaces.filter(s => s.id.startsWith('L2.')).map(s => s.radius),
    [0, -51.68],
  );
  assert.throws(() => insertComponent(doublet, ach, {before: 's2'}), /air gaps/);
  assert.throws(
    () => insertComponent(replaced.design, ach, {before: 'image', prefix: 'L1.'}),
    /already exist/,
  );
  assert.throws(() => insertComponent(doublet, ach, {before: 'image', gapAfter: -1}), /nonnegative/);
  // A component glass that clashes with a different definition in the design is refused.
  const asphere = part('SYN-ASPH-8.zmx', {agf: [SYN_AGF]}).component;
  assert.equal(asphere.glasses[0].name, 'SYN-TESTGLASS');
  const withGlass = insertComponent(doublet, asphere, {before: 'image'}).design;
  assert.ok(withGlass.glasses.some(g => g.name === 'SYN-TESTGLASS'));
  const clash = structuredClone(asphere);
  clash.glasses[0].coefficients[0] = 1.5;
  assert.throws(() => insertComponent(withGlass, clash, {before: 'image'}), /defined differently/);
});

test('component properties match an independent paraxial trace; glasses resolve exactly or the part is refused', async () => {
  const dir = await library(),
    wb = new Workbench();
  try {
    const pcx = await wb.execute({operation: 'component', file: join(dir, 'SYN-PCX-50.zmx')}); // UTF-16LE vendor-style file
    const n = sellmeier(NBK7, D),
      ref = paraxial([
        {radius: 25.84, thickness: 5.3, n},
        {radius: 0, thickness: 0, n: 1},
      ]);
    near(pcx.properties.efl, ref.efl, 1e-9 * ref.efl, 'PCX efl');
    near(pcx.properties.bfl, ref.bfl, 1e-9 * ref.efl, 'PCX bfl');
    near(ref.efl, 25.84 / (n - 1), 1e-12, 'thick plano-convex: f = R/(n-1)');
    const ach = await wb.execute({operation: 'component', file: join(dir, 'SYN-ACH-50.zmx')});
    const index = async name =>
      (await wb.execute({operation: 'material', name, wavelengths: [D]})).indices[0].n;
    const [n1, n2] = [await index('N-BAF10'), await index('N-SF6HT')];
    const prescription = [
      {radius: 28.59, thickness: 9, n: n1},
      {radius: -19.1, thickness: 2.5, n: n2},
      {radius: -249.56, thickness: 0, n: 1},
    ];
    const forward = paraxial(prescription);
    near(ach.properties.efl, forward.efl, 1e-9 * forward.efl, 'ACH efl');
    near(ach.properties.bfl, forward.bfl, 1e-9 * forward.efl, 'ACH bfl');
    // Reversed part: same EFL (system in air), different BFL, both from the reference trace.
    const flipped = replaceElement(ach.component, ach.component, {from: 'c1', to: 'c3', flip: true}).design;
    const report = await wb.execute({operation: 'report', design: flipped, focusCheck: false});
    const backward = paraxial([
      {radius: 249.56, thickness: 2.5, n: n2},
      {radius: 19.1, thickness: 9, n: n1},
      {radius: -28.59, thickness: 0, n: 1},
    ]);
    near(report.firstOrder.efl, forward.efl, 1e-9 * forward.efl, 'flipped efl');
    near(report.firstOrder.bfl, backward.bfl, 1e-9 * forward.efl, 'flipped bfl');
    assert.ok(Math.abs(backward.bfl - forward.bfl) > 1, 'the orientations really differ');
    // A glass only an AGF defines: found next to the file, refused without it, never substituted.
    const asphere = await wb.execute({operation: 'component', file: join(dir, 'SYN-ASPH-8.zmx')});
    const ns = synIndex(D),
      asphRef = paraxial([
        {radius: 4.5, thickness: 3, n: ns},
        {radius: -40, thickness: 0, n: 1},
      ]);
    near(asphere.properties.efl, asphRef.efl, 1e-9 * asphRef.efl, 'AGF asphere efl');
    assert.deepEqual(asphere.provenance.suppliedAgf, ['SYNTHETIC-TEST']);
    assert.deepEqual(asphere.audit.glassSources, [
      {name: 'SYN-TESTGLASS', source: 'AGF', catalog: 'SYNTHETIC-TEST', inGcat: false},
    ]);
    await assert.rejects(
      wb.execute({operation: 'component', file: join(dir, 'SYN-ASPH-8.zmx'), autoAgf: false}),
      e => e.code === 'PHYSICS_REJECTED' && /SYN-TESTGLASS/.test(e.message) && /AGF/.test(e.message),
    );
    const explicit = await wb.execute({
      operation: 'component',
      file: join(dir, 'SYN-ASPH-8.zmx'),
      autoAgf: false,
      agfFiles: [join(dir, 'SYNTHETIC-TEST.AGF')],
    });
    assert.equal(explicit.properties.efl, asphere.properties.efl);
    await assert.rejects(
      wb.execute({operation: 'component', file: FIXTURE}),
      e => e.code === 'PHYSICS_REJECTED' && /D-ZK3M/.test(e.message) && /AGF/.test(e.message),
    );
    const window = await wb.execute({operation: 'component', file: FIXTURE, from: 's3', to: 's4'});
    assert.match(window.materials[0].warning ?? '', /N-BK7/); // the BK7 alias is reported, not hidden
    await assert.rejects(
      wb.execute({operation: 'component', file: FIXTURE, text: 'x'}),
      /file \(a path\) or text/,
    );
  } finally {
    await wb.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('library: index a folder once, search it in millimetres, report unavailable parts with the reason', async () => {
  const dir = await library(),
    wb = new Workbench();
  try {
    await writeFile(join(dir, 'thorlabs-354710-c.zmx'), await readFile(FIXTURE));
    const all = await wb.execute({operation: 'library', directory: dir, includeUnavailable: true, limit: 50});
    assert.equal(all.size, 8);
    const status = Object.fromEntries(all.entries.map(e => [e.file, e.status]));
    assert.deepEqual(status, {
      'SYN-ACH-50.zmx': 'ok',
      'SYN-ASPH-8.zmx': 'ok',
      'SYN-PCV-50.zmx': 'ok',
      'SYN-PCX-100.zmx': 'ok',
      'SYN-PCX-50-IN.zmx': 'ok',
      'SYN-PCX-50.zmx': 'ok',
      'SYN-SCATTER.zmx': 'blocked',
      'thorlabs-354710-c.zmx': 'glass-missing',
    });
    assert.match(all.entries.find(e => e.status === 'glass-missing').problem.message, /D-ZK3M/);
    const byFile = Object.fromEntries(all.entries.map(e => [e.file, e]));
    near(byFile['SYN-PCX-50-IN.zmx'].efl, byFile['SYN-PCX-50.zmx'].efl, 1e-9, 'inch and mm lens agree');
    for (const file of ['SYN-PCX-50.zmx', 'SYN-PCX-50-IN.zmx']) {
      near(byFile[file].diameterMm, 25.4, 1e-12, file);
      near(byFile[file].lengthMm, 5.3, 1e-12, file);
    }
    assert.equal(byFile['SYN-ACH-50.zmx'].type, 'cemented doublet');
    assert.deepEqual(byFile['SYN-ACH-50.zmx'].glasses, ['N-BAF10', 'N-SF6HT']);
    assert.ok(byFile['SYN-PCV-50.zmx'].efl < -49 && byFile['SYN-PCV-50.zmx'].efl > -51);
    const cached = wb.libraries.get(dir);
    const f50 = await wb.execute({operation: 'library', directory: dir, efl: [45, 55]});
    assert.equal(wb.libraries.get(dir), cached, 'the index is reused');
    assert.deepEqual(
      new Set(f50.entries.map(e => e.file)),
      new Set(['SYN-PCX-50.zmx', 'SYN-PCX-50-IN.zmx', 'SYN-ACH-50.zmx']),
    );
    assert.deepEqual(byFile['thorlabs-354710-c.zmx'].missingGlasses, ['D-ZK3M']);
    assert.deepEqual(f50.unavailable.byStatus, {
      'blocked': ['SYN-SCATTER.zmx'],
      'glass-missing': ['thorlabs-354710-c.zmx'],
    });
    assert.deepEqual(f50.unavailable.missingGlasses, ['D-ZK3M']);
    assert.equal(
      (await wb.execute({operation: 'library', directory: dir, text: 'syn-pcx'})).unavailable,
      undefined,
    );
    const gaps = f50.entries.map(e => Math.abs(e.efl - 50));
    assert.deepEqual(
      gaps,
      [...gaps].sort((x, y) => x - y),
    );
    assert.deepEqual(
      (await wb.execute({operation: 'library', directory: dir, type: 'doublet'})).entries.map(e => e.file),
      ['SYN-ACH-50.zmx'],
    );
    assert.deepEqual(
      (await wb.execute({operation: 'library', directory: dir, glass: 'syn-testglass'})).entries.map(
        e => e.file,
      ),
      ['SYN-ASPH-8.zmx'],
    );
    assert.equal((await wb.execute({operation: 'library', directory: dir, diameter: [5, 10]})).matches, 1);
    await wb.execute({operation: 'library', directory: dir, refresh: true});
    assert.notEqual(wb.libraries.get(dir), cached);
    assert.throws(() => searchLibrary(cached, {efl: [55, 45]}), /\[min, max\]/);
    await assert.rejects(
      wb.execute({operation: 'library', directory: join(dir, 'missing')}),
      /Not a directory/,
    );
  } finally {
    await wb.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('agent workflow: replace a singlet by a stock achromat, refocus, and the orientation matters', async () => {
  const dir = await library(),
    wb = new Workbench();
  try {
    const pcx = await wb.execute({operation: 'component', file: join(dir, 'SYN-PCX-50.zmx')});
    const ach = await wb.execute({operation: 'component', file: join(dir, 'SYN-ACH-50.zmx')});
    // The target system defines its own (visible F, d, C) wavelengths; the part brings only its design wavelength.
    assert.deepEqual(pcx.component.wavelengths, [{value: 0.5875618, weight: 1}]);
    const singlet = {
      ...pcx.component,
      name: 'f/5 singlet',
      aperture: {type: 'EPD', value: 10},
      fields: [
        {x: 0, y: 0, weight: 1},
        {x: 0, y: 2, weight: 1},
      ],
      wavelengths: [0.4861327, 0.5875618, 0.6562725].map(value => ({value, weight: 1})),
      primary: 1,
    };
    const report = await wb.execute({operation: 'report', design: singlet});
    assert.deepEqual(
      report.elements.map(e => e.type),
      ['plano-convex'],
    );
    assert.ok(
      report.focus.rmsBest < report.focus.rmsCurrent,
      'the vendor BFL is the paraxial d-line focus, not the polychromatic best focus',
    );
    const refocus = async (design, id) =>
      wb.execute({
        operation: 'optimize',
        design,
        algorithm: 'dls',
        maxEvaluations: 40,
        objective: {fields: 'all'},
        options: {pupilSampling: 'gaussian', rings: 6, arms: 12},
        variables: [{target: 'surface', id, property: 'thickness', min: 30, max: 60}],
      });
    const base = await refocus(singlet, 'c2');
    near(base.best.value, report.focus.rmsBest, 1e-6, 'report focus check agrees with optimize');
    const swapped = await wb.execute({
      operation: 'replace',
      design: singlet,
      component: ach.component,
      from: 'c1',
      to: 'c2',
    });
    const reversed = await wb.execute({
      operation: 'replace',
      design: singlet,
      component: ach.component,
      from: 'c1',
      to: 'c2',
      flip: true,
    });
    const [a, b] = [await refocus(swapped.design, 'L1.3'), await refocus(reversed.design, 'L1.3')];
    assert.ok(
      a.best.value < 0.75 * base.best.value,
      `achromat ${a.best.value} vs singlet ${base.best.value}`,
    );
    assert.ok(b.best.value > 1.5 * a.best.value, `reversed ${b.best.value} vs forward ${a.best.value}`);
    const verified = await wb.execute({
      operation: 'verify',
      design: a.bestDesign,
      objective: {fields: 'all'},
      options: {pupilSampling: 'gaussian'},
    });
    assert.ok(
      verified.converged !== false && verified.levels.at(-1).value < 0.75 * base.best.value,
      JSON.stringify(verified.levels.map(l => l.value)),
    );
  } finally {
    await wb.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('MCP: guide resources, workflow prompts and component handles', async () => {
  const dir = await library(),
    wb = new Workbench(),
    mcp = new McpSession(wb);
  let id = 0;
  const rpc = async (method, params) => mcp.handle({jsonrpc: '2.0', id: ++id, method, params});
  const call = async (name, args) => {
    const r = (await rpc('tools/call', {name, arguments: args})).result;
    return {isError: r.isError, value: JSON.parse(r.content[0].text)};
  };
  try {
    const init = (await rpc('initialize', {protocolVersion: '2025-06-18'})).result;
    assert.deepEqual(Object.keys(init.capabilities).sort(), ['prompts', 'resources', 'tools']);
    assert.match(init.instructions, /owb_library/);
    const resources = (await rpc('resources/list')).result.resources.map(r => r.uri);
    assert.ok(resources.includes('owb://guide/components') && resources.includes('owb://schema'));
    const guide = (await rpc('resources/read', {uri: 'owb://guide/components'})).result.contents[0];
    assert.equal(guide.mimeType, 'text/markdown');
    assert.match(guide.text, /never substituted/);
    assert.equal((await rpc('resources/read', {uri: 'owb://nothing'})).error.code, -32002);
    assert.deepEqual(
      (await rpc('prompts/list')).result.prompts.map(p => p.name),
      ['improve_design', 'swap_vendor_part', 'tolerance_review'],
    );
    const prompt = (
      await rpc('prompts/get', {name: 'swap_vendor_part', arguments: {designId: 'design_1', directory: dir}})
    ).result;
    assert.match(prompt.messages[0].content.text, /owb_library/);
    assert.ok(prompt.messages[0].content.text.includes(dir));
    assert.equal(
      (await rpc('prompts/get', {name: 'swap_vendor_part', arguments: {designId: 'design_1'}})).error.code,
      -32602,
    );
    const start = await call('owb_create', {preset: 'doublet'});
    const part = await call('owb_component', {file: join(dir, 'SYN-ACH-50.zmx')});
    assert.ok(!part.isError && part.value.componentId && !part.value.component);
    const swapped = await call('owb_replace', {
      designId: start.value.designId,
      componentId: part.value.componentId,
      from: 's1',
      to: 's3',
    });
    assert.equal(swapped.value.stopMoved, 'L1.1');
    const held = JSON.parse(
      (await rpc('resources/read', {uri: `owb://design/${swapped.value.designId}`})).result.contents[0].text,
    );
    assert.deepEqual(
      held.surfaces.map(s => s.id),
      ['object', 'L1.1', 'L1.2', 'L1.3', 'image'],
    );
    const report = await call('owb_report', {designId: swapped.value.designId, focusCheck: false});
    near(report.value.firstOrder.efl, part.value.properties.efl, 1e-9, 'report of the swapped design');
    const both = await call('owb_insert', {
      designId: start.value.designId,
      componentId: part.value.componentId,
      component: part.value,
      before: 'image',
    });
    assert.ok(both.isError);
    assert.equal(both.value.error.code, 'INVALID_REQUEST');
    const nsc = await call('owb_create', {preset: 'nsc-singlet'});
    const nscReport = await call('owb_report', {designId: nsc.value.designId});
    assert.equal(nscReport.value.mode, 'NSC');
    assert.ok(nscReport.value.suggestions.some(s => /resolution-limited/.test(s)));
    const topic = await call('owb_guide', {topic: 'errors'});
    assert.match(topic.value.text, /UNKNOWN_HANDLE/);
  } finally {
    await wb.close();
    await rm(dir, {recursive: true, force: true});
  }
});

function cli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['bin/owb.mjs', ...args], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '',
      stderr = '';
    child.stdout.on('data', d => {
      stdout += d;
    });
    child.stderr.on('data', d => {
      stderr += d;
    });
    child.on('error', reject);
    child.on('close', code => resolve({code, stdout, stderr}));
  });
}

test('CLI: guide, component, insert and report', async () => {
  const dir = await library();
  try {
    const guide = await cli(['guide', 'components']);
    assert.equal(guide.code, 0);
    assert.match(guide.stdout, /^## Using vendor parts/);
    const part = join(dir, 'part.json'),
      design = join(dir, 'doublet.optics.json'),
      out = join(dir, 'new.optics.json');
    assert.equal((await cli(['component', join(dir, 'SYN-PCX-100.zmx'), '--out', part])).code, 0);
    assert.equal(JSON.parse(await readFile(part, 'utf8')).elements[0].type, 'plano-convex');
    assert.equal((await cli(['create', '--preset', 'doublet', '--out', design])).code, 0);
    const inserted = await cli([
      'insert',
      design,
      '--component',
      part,
      '--before',
      'image',
      '--gap-before',
      '5',
      '--gap-after',
      '20',
      '--flip',
      '--out',
      out,
    ]);
    assert.equal(inserted.code, 0, inserted.stderr);
    const saved = JSON.parse(await readFile(out, 'utf8'));
    assert.deepEqual(
      saved.surfaces.map(s => s.id),
      ['object', 's1', 's2', 's3', 'L1.1', 'L1.2', 'image'],
    );
    const report = await cli(['report', out, '--compact']);
    assert.equal(report.code, 0, report.stderr);
    assert.deepEqual(
      JSON.parse(report.stdout).elements.map(e => e.type),
      ['cemented doublet', 'plano-convex'],
    );
    const missing = await cli(['insert', design, '--component', part]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /--before/);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
