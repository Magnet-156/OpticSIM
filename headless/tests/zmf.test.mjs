// ZMF stock-lens catalogues (.zmf): decoding, damaged files, library search
// over catalogue parts and the catalogue-EFL check of extracted parts. The
// last test reads a local Stockcat folder (OWB_CATALOG_DIR) and is skipped
// without one; catalogue files are never copied into this package.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Workbench} from '../headless/api.mjs';
import {zmfHeaders, zmfText, readZmf} from '../headless/zmf.mjs';
import {PARTS, SYN_AGF, vendorZmx, encodeZmf} from './helpers/vendor-zmx.mjs';

const near = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b}`);
const round4 = v => Number(v.toPrecision(4));

async function synthetic(wb, dir, {wrongEfl = false} = {}) {
  // Catalogue EFLs as ZMX files stores them: four significant figures at the part's primary wavelength.
  const parts = [];
  for (const [file, part] of Object.entries(PARTS).filter(
    ([f]) => !['SYN-SCATTER.zmx', 'SYN-PCX-50-IN.zmx'].includes(f),
  )) {
    const text = vendorZmx(part),
      name = file.replace('.zmx', '');
    const efl = (await wb.execute({operation: 'component', text, filename: file, agf: [SYN_AGF]})).properties
      .efl;
    parts.push({
      name,
      text,
      efl: round4(wrongEfl && name === 'SYN-PCX-100' ? efl * 1.01 : efl),
      elements: name.includes('ACH') ? 2 : 1,
    });
  }
  await writeFile(join(dir, 'SYNTHETIC.ZMF'), encodeZmf(parts));
  await writeFile(join(dir, 'SYNTHETIC-TEST.AGF'), SYN_AGF);
  return parts;
}

test('catalogue records decode to the original prescriptions; damaged catalogues are refused', () => {
  const parts = [
    {name: 'A', text: vendorZmx(PARTS['SYN-PCX-50.zmx']), efl: 50},
    {name: 'B', text: vendorZmx(PARTS['SYN-ACH-50.zmx']), efl: 50.01, elements: 2},
  ];
  const buffer = encodeZmf(parts);
  const {version, entries} = zmfHeaders(buffer);
  assert.equal(version, 1001);
  assert.deepEqual(
    entries.map(e => [e.name, e.efl, e.elements]),
    [
      ['A', 50, 1],
      ['B', 50.01, 2],
    ],
  );
  entries.forEach((e, i) => assert.equal(zmfText(buffer, e), parts[i].text));
  assert.throws(() => zmfHeaders(buffer.subarray(0, buffer.length - 5)), /runs past the end/);
  const wrong = Buffer.from(buffer);
  wrong.writeUInt32LE(1002, 0);
  assert.throws(() => zmfHeaders(wrong), /unsupported ZMF catalogue version 1002/);
  const tampered = Buffer.from(buffer);
  tampered.writeDoubleLE(49, 4 + 128); // the key depends on the stored EFL (after the 4-byte version)
  assert.throws(() => zmfText(tampered, zmfHeaders(tampered).entries[0]), /did not decode/);
});

test('library searches catalogue parts; component extracts one and checks it against the catalogue EFL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'owb-zmf-')),
    wb = new Workbench();
  try {
    await synthetic(wb, dir, {wrongEfl: true});
    const found = await wb.execute({operation: 'library', directory: dir, efl: [45, 55]});
    assert.ok(found.decodedNow >= 2);
    assert.deepEqual(found.entries.map(e => [e.part, e.type]).sort(), [
      ['SYN-ACH-50', 'cemented doublet'],
      ['SYN-PCX-50', 'plano-convex'],
    ]);
    assert.ok(found.entries.every(e => e.source === 'zmf' && e.diameterMm === 25.4));
    const doublets = await wb.execute({operation: 'library', directory: dir, type: 'doublet'});
    assert.deepEqual(
      doublets.entries.map(e => e.part),
      ['SYN-ACH-50'],
    );
    const ach = await wb.execute({
      operation: 'component',
      file: join(dir, 'SYNTHETIC.ZMF'),
      part: 'syn-ach-50',
    });
    assert.equal(ach.catalogue.part, 'SYN-ACH-50');
    assert.equal(ach.properties.catalogueCheck.agrees, true, JSON.stringify(ach.properties.catalogueCheck));
    near(
      ach.properties.catalogueCheck.difference,
      0,
      ach.properties.catalogueCheck.catalogueRounding,
      'within catalogue rounding',
    );
    const wrong = await wb.execute({
      operation: 'component',
      file: join(dir, 'SYNTHETIC.ZMF'),
      part: 'SYN-PCX-100',
    });
    assert.equal(wrong.properties.catalogueCheck.agrees, false, 'a 1% catalogue discrepancy is reported');
    const asphere = await wb.execute({
      operation: 'component',
      file: join(dir, 'SYNTHETIC.ZMF'),
      part: 'SYN-ASPH-8',
      agf: [SYN_AGF],
    });
    assert.equal(asphere.properties.catalogueCheck.agrees, true);
    await assert.rejects(
      wb.execute({operation: 'component', file: join(dir, 'SYNTHETIC.ZMF')}),
      /needs part/,
    );
    await assert.rejects(
      wb.execute({operation: 'component', file: join(dir, 'SYNTHETIC.ZMF'), part: 'NOPE'}),
      /no part named NOPE/,
    );
  } finally {
    await wb.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('unsupported surface types and virtual vendor image distances are handled explicitly', async () => {
  const wb = new Workbench();
  try {
    // TOROIDAL is traced since 0.17.0; a Zernike sag surface is still refused by name.
    const zernike = vendorZmx(PARTS['SYN-PCX-50.zmx']).replace(
      '  TYPE STANDARD\r\n  CURV 3',
      '  TYPE SZERNSAG\r\n  CURV 3',
    );
    assert.match(zernike, /TYPE SZERNSAG/);
    await assert.rejects(
      wb.execute({operation: 'component', text: zernike, filename: 't.zmx'}),
      e => e.code === 'UNSUPPORTED' && /SZERNSAG/.test(e.message),
    );
    const virtual = vendorZmx({
      ...PARTS['SYN-PCX-50.zmx'],
      surfaces: PARTS['SYN-PCX-50.zmx'].surfaces.map((s, i) => (i === 1 ? {...s, thickness: -0.001} : s)),
    });
    const c = await wb.execute({operation: 'component', text: virtual, filename: 'v.zmx'});
    assert.equal(c.component.surfaces.at(-2).thickness, 0);
    assert.match(c.audit.notes[0], /virtual/);
    assert.ok(Number.isFinite(c.properties.efl));
    const unnamed = vendorZmx(PARTS['SYN-PCX-50.zmx']).replace(/^NAME .*$/m, 'NAME ');
    assert.ok(
      (await wb.execute({operation: 'component', text: unnamed, filename: 'part.zmx'})).component.name,
    );
  } finally {
    await wb.close();
  }
});

const CATALOG = process.env.OWB_CATALOG_DIR;
test(
  'local Stockcat: Thorlabs catalogue decodes completely and its parts match their catalogue EFL',
  {skip: CATALOG ? false : 'set OWB_CATALOG_DIR to a catalogue data folder (with Stockcat and Glasscat)'},
  async () => {
    const wb = new Workbench();
    try {
      const catalogue = await readZmf(join(CATALOG, 'Stockcat', 'THORLABS_MAY_2024.ZMF'));
      assert.ok(catalogue.entries.length > 3000);
      for (const e of catalogue.entries) assert.ok(catalogue.text(e).startsWith('VERS'), e.name);
      for (const part of ['AC254-050-A', 'LA1131', '354710-C']) {
        const c = await wb.execute({
          operation: 'component',
          file: join(CATALOG, 'Stockcat', 'THORLABS_MAY_2024.ZMF'),
          part,
        });
        assert.equal(
          c.properties.catalogueCheck.agrees,
          true,
          `${part}: ${JSON.stringify(c.properties.catalogueCheck)}`,
        );
      }
      const ach = await wb.execute({
        operation: 'component',
        file: join(CATALOG, 'Stockcat', 'THORLABS_MAY_2024.ZMF'),
        part: 'AC254-050-A',
      });
      assert.deepEqual(
        ach.audit.glassSources.map(g => `${g.name}:${g.catalog}`),
        ['N-BAF10:SCHOTT', 'SF10:SCHOTT'],
      );
      const search = await wb.execute({
        operation: 'library',
        efl: [49.5, 50.5],
        type: 'doublet',
        diameter: [20, 30],
        limit: 100,
      });
      assert.ok(new Set(search.entries.map(e => e.file)).size >= 3, 'several vendors');
    } finally {
      await wb.close();
    }
  },
);
