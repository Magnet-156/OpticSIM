// Real Thorlabs stock-lens files, checked against Thorlabs' published tables
// (design wavelength 587.6 nm; values rounded to 0.1 mm) and an independent
// paraxial trace. The files are not redistributed with this package:
//   scripts/fetch-thorlabs-zmx.sh DIR && OWB_VENDOR_DIR=DIR npm test
// The expected status of each part follows from the .agf catalogues in DIR
// (the script adds Schott's; AC254-060-A also needs Hoya's, for FD10).
// Without OWB_VENDOR_DIR these tests are skipped.
import test from 'node:test';
// These tests define their glass sources themselves: no Glasscat folder.
delete process.env.OWB_CATALOG_DIR;
import assert from 'node:assert/strict';
import {readdir, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {Workbench} from '../headless/api.mjs';
import {createDesign} from '../headless/design.mjs';
import {extractComponent} from '../headless/component.mjs';
import {decodeOpticalFile} from '../lib/optics/model.ts';
import {parseCatalogue} from '../headless/component.mjs';
import {NBK7, sellmeier} from './helpers/reference-optics.mjs';
import {paraxial} from './helpers/vendor-zmx.mjs';

const DIR = process.env.OWB_VENDOR_DIR;
const skip = DIR ? false : 'set OWB_VENDOR_DIR to a folder made by scripts/fetch-thorlabs-zmx.sh';
const D = 0.5875618;
const near = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b}`);

// Thorlabs product-family tables (N-BK7 plano-convex, uncoated; achromatic
// doublets, AR 400-700 nm), read 22 October 2026: f, back focal length,
// radii, centre thicknesses, materials. Rounded to 0.1 mm: geometry agrees to
// 0.05 mm; f and BFL to 0.07 mm (largest: AC254-100-A BFL, 97.164 vs 97.1).
const pcx = (f, fb, r, tc) => ({f, fb, radii: [r, 0], tc: [tc], glasses: ['N-BK7']});
const ach = (f, fb, radii, tc, glasses) => ({f, fb, radii, tc, glasses});
const PUBLISHED = {
  LA1951: pcx(25.3, 17.6, 13.1, 11.7),
  LA1805: pcx(29.9, 24.2, 15.5, 8.6),
  LA1027: pcx(34.9, 30.1, 18.0, 7.2),
  LA1422: pcx(39.9, 35.7, 20.6, 6.4),
  LA1131: pcx(49.8, 46.3, 25.8, 5.3),
  LA1134: pcx(59.8, 56.7, 30.9, 4.7),
  LA1608: pcx(74.8, 72.0, 38.6, 4.1),
  'AC254-030-A': ach(30.0, 22.9, [20.9, -16.7, -79.8], [12.0, 2.0], ['N-BAF10', 'N-SF6HT']),
  'AC254-035-A': ach(35.2, 27.3, [24.0, -19.1, -102.1], [12.0, 2.0], ['N-BAF10', 'N-SF6HT']),
  'AC254-040-A': ach(40.1, 33.4, [23.7, -20.1, -57.7], [10.0, 2.5], ['N-BK7', 'SF5']),
  'AC254-045-A': ach(45.0, 40.2, [31.2, -25.9, -130.6], [7.0, 2.0], ['N-BAF10', 'N-SF6HT']),
  'AC254-050-A': ach(50.2, 43.4, [33.3, -22.3, -291.1], [9.0, 2.5], ['N-BAF10', 'N-SF10']),
  'AC254-060-A': ach(60.1, 54.3, [41.7, -25.9, -230.7], [8.0, 2.5], ['E-BAF11', 'FD10']),
  'AC254-075-A': ach(74.9, 70.3, [46.5, -33.9, -95.5], [7.0, 2.5], ['N-BK7', 'SF5']),
  'AC254-080-A': ach(80.0, 75.3, [49.6, -35.5, -101.2], [7.0, 3.0], ['N-BK7', 'N-SF5']),
  'AC254-100-A': ach(100.1, 97.1, [62.8, -45.7, -128.2], [4.0, 2.5], ['N-BK7', 'SF5']),
};
// Where the vendor file and the table disagree (documented, not hidden):
const FILE_GLASSES = {'AC254-050-A': ['N-BAF10', 'SF10']}; // the table says N-SF10, the file uses SF10
const TABLE_BFL_INCONSISTENT = new Set(['AC254-030-A']); // fb 22.9 contradicts the table's own radii (22.23)
const ALLOW = {}; // AC254-080-A's undocumented "MAZH 0 0" is dropped as an all-zero record (see component.mjs)
// Glasses the engine resolves without an AGF (checked 22 October 2026).
const BUILT_IN = new Set(['N-BK7', 'N-BAF10', 'N-SF6HT', 'N-SF5', 'E-BAF11']);
const folderGlasses = async () => {
  const names = new Set();
  for (const f of (await readdir(DIR)).filter(f => /\.agf$/i.test(f)))
    for (const g of parseCatalogue(decodeOpticalFile(await readFile(join(DIR, f))).text, f).glasses)
      names.add(g.name);
  return names;
};
/** Expected library status of every part, given the folder's catalogues. */
async function expectations() {
  const available = new Set([...BUILT_IN, ...(await folderGlasses())]);
  return Object.fromEntries(
    Object.entries(PUBLISHED).map(([part, spec]) => {
      const missing = (FILE_GLASSES[part] ?? spec.glasses).filter(g => !available.has(g));
      return [part, missing.length ? {status: 'glass-missing', missing} : {status: 'ok'}];
    }),
  );
}
// Independent index: the part's own AGF entry (formula 1, Schott power
// series; formula 2, Sellmeier), Schott's N-BK7 coefficients, or else the
// engine's catalogue value.
const AGF_FORMULA = {
  1: (c, w) =>
    Math.sqrt(c[0] + c[1] * w ** 2 + c[2] * w ** -2 + c[3] * w ** -4 + c[4] * w ** -6 + c[5] * w ** -8),
  2: (c, w) => Math.sqrt(1 + [0, 2, 4].reduce((sum, i) => sum + (c[i] * w * w) / (w * w - c[i + 1]), 0)),
};

const extract = async part =>
  extractComponent({
    text: decodeOpticalFile(await readFile(join(DIR, `${part}.zmx`))).text,
    filename: `${part}.zmx`,
    allowRecords: ALLOW[part] ?? [],
  });

test(
  'Thorlabs prescriptions match the published radii, centre thicknesses and materials',
  {skip},
  async () => {
    for (const [part, spec] of Object.entries(PUBLISHED)) {
      const surfaces = (await extract(part)).component.surfaces.slice(1, -1);
      spec.radii.forEach((r, i) => near(surfaces[i].radius, r, 0.06, `${part} R${i + 1}`));
      spec.tc.forEach((t, i) => near(surfaces[i].thickness, t, 0.06, `${part} tc${i + 1}`));
      assert.deepEqual(
        surfaces.slice(0, -1).map(s => s.material),
        FILE_GLASSES[part] ?? spec.glasses,
        part,
      );
    }
  },
);

test('focal lengths match the published values and an independent paraxial trace', {skip}, async () => {
  const wb = new Workbench(),
    expected = await expectations();
  try {
    const n = async (name, component) => {
      const agf = component.glasses.find(g => g.name === name);
      if (agf) {
        assert.ok(AGF_FORMULA[agf.formula], `${name}: AGF formula ${agf.formula}`);
        return AGF_FORMULA[agf.formula](agf.coefficients, D);
      }
      if (name === 'N-BK7') return sellmeier(NBK7, D);
      return (await wb.execute({operation: 'material', name, wavelengths: [D]})).indices[0].n;
    };
    let checked = 0;
    for (const [part, spec] of Object.entries(PUBLISHED)) {
      const request = wb.execute({
        operation: 'component',
        file: join(DIR, `${part}.zmx`),
        allowRecords: ALLOW[part] ?? [],
      });
      if (expected[part].status === 'glass-missing') {
        await assert.rejects(request, e => expected[part].missing.every(g => e.message.includes(g)), part);
        continue;
      }
      const measured = await request,
        surfaces = measured.component.surfaces.slice(1, -1);
      const ref = paraxial(
        await Promise.all(
          surfaces.map(async s => ({
            radius: s.radius,
            thickness: s.thickness,
            n: ['AIR', ''].includes(s.material) ? 1 : await n(s.material, measured.component),
          })),
        ),
      );
      near(measured.properties.efl, ref.efl, 1e-9 * ref.efl, `${part} efl vs independent trace`);
      near(measured.properties.bfl, ref.bfl, 1e-9 * ref.efl, `${part} bfl vs independent trace`);
      near(measured.properties.efl, spec.f, 0.07, `${part} efl vs Thorlabs`);
      if (!TABLE_BFL_INCONSISTENT.has(part))
        near(measured.properties.bfl, spec.fb, 0.07, `${part} bfl vs Thorlabs`);
      checked++;
    }
    assert.equal(checked, Object.values(expected).filter(e => e.status !== 'glass-missing').length);
    assert.ok(checked >= 11);
    // The inconsistent table entry: the table's own radii give the file's BFL, not 22.9 mm.
    const index = async name =>
      (await wb.execute({operation: 'material', name, wavelengths: [D]})).indices[0].n;
    const own = paraxial([
      {radius: 20.89, thickness: 12, n: await index('N-BAF10')},
      {radius: -16.73, thickness: 2, n: await index('N-SF6HT')},
      {radius: -79.8, thickness: 0, n: 1},
    ]);
    near(own.bfl, 22.23, 0.01, 'AC254-030-A BFL from the published radii');
  } finally {
    await wb.close();
  }
});

test(
  'library: real parts are indexed, unavailable ones are reported with the missing glasses',
  {skip},
  async () => {
    const wb = new Workbench(),
      expected = await expectations();
    try {
      const all = await wb.execute({
        operation: 'library',
        directory: DIR,
        includeUnavailable: true,
        limit: 100,
      });
      const entries = Object.fromEntries(all.entries.map(e => [e.partNumber, e]));
      for (const [part, e] of Object.entries(expected)) {
        assert.equal(entries[part].status, e.status, part);
        if (e.missing) assert.deepEqual(entries[part].missingGlasses, e.missing, part);
      }
      assert.ok(
        entries['AC254-080-A'].droppedRecords.includes('MAZH'),
        'the all-zero MAZH record is dropped and listed',
      );
      const search = await wb.execute({operation: 'library', directory: DIR, efl: [44, 56]});
      const inRange = Object.entries(PUBLISHED)
        .filter(([part, spec]) => expected[part].status === 'ok' && spec.f >= 44 && spec.f <= 56)
        .map(([part]) => part);
      assert.deepEqual(new Set(search.entries.map(e => e.partNumber)), new Set(inRange));
      const unavailable = Object.entries(expected)
        .filter(([, e]) => e.status !== 'ok')
        .map(([part]) => `${part}.zmx`);
      assert.deepEqual(
        new Set(Object.values(search.unavailable?.byStatus ?? {}).flat()),
        new Set(unavailable),
      );
      assert.deepEqual(
        new Set(search.unavailable?.missingGlasses ?? []),
        new Set(Object.values(expected).flatMap(e => e.missing ?? [])),
      );
    } finally {
      await wb.close();
    }
  },
);

test(
  'vendor swap with real parts: the achromat beats the plano-convex lens and the singlet; reversed parts are worse',
  {skip},
  async () => {
    const wb = new Workbench();
    try {
      const singlet = createDesign({preset: 'singlet'});
      const refocus = async (design, id) =>
        (
          await wb.execute({
            operation: 'optimize',
            design,
            algorithm: 'dls',
            maxEvaluations: 40,
            objective: {fields: 'all'},
            options: {pupilSampling: 'gaussian', rings: 6, arms: 12},
            variables: [{target: 'surface', id, property: 'thickness', min: 25, max: 75}],
          })
        ).best.value;
      const base = await refocus(singlet, 's2'),
        rms = {};
      for (const part of ['LA1131', 'AC254-045-A']) {
        const {component} = await wb.execute({operation: 'component', file: join(DIR, `${part}.zmx`)});
        for (const flip of [false, true]) {
          const swapped = await wb.execute({
            operation: 'replace',
            design: singlet,
            component,
            from: 's1',
            to: 's2',
            flip,
          });
          rms[`${part}${flip ? ' flipped' : ''}`] = await refocus(swapped.design, swapped.surfaces.at(-1));
        }
      }
      assert.ok(rms['AC254-045-A'] < 0.35 * base, JSON.stringify({base, rms}));
      assert.ok(rms.LA1131 < base, JSON.stringify({base, rms}));
      assert.ok(
        rms['AC254-045-A flipped'] > 2 * rms['AC254-045-A'] && rms['LA1131 flipped'] > rms.LA1131,
        JSON.stringify(rms),
      );
    } finally {
      await wb.close();
    }
  },
);
