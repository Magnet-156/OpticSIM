// Loading whole ZMX designs with an audit: unmodelled records stay blocking
// until every one is reviewed; glasses come from the file's GCAT catalogues.
// The last test uses a local catalogue data folder (OWB_CATALOG_DIR) and is skipped
// without one.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Workbench} from '../headless/api.mjs';
import {exportDesign, importDesign} from '../headless/design.mjs';
import {validateDesign} from '../lib/optics/model.ts';
import {PARTS, SYN_AGF, vendorZmx} from './helpers/vendor-zmx.mjs';

const FIXTURE = fileURLToPath(new URL('./fixtures/thorlabs-354710-c.zmx', import.meta.url));
// The files' POLS record is the unpolarized default: it needs no review.
const REVIEWED = ['non-optical', 'COAT', 'ROPD', 'GLRS', 'MNUM', 'MOFF'];
const near = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b}`);

test('a vendor design stays blocked until every unmodelled record is reviewed', async () => {
  const wb = new Workbench();
  try {
    const strict = await wb.execute({operation: 'load', file: FIXTURE});
    assert.equal(strict.audit.ready, false);
    assert.deepEqual([...new Set(strict.audit.blocking.map(b => b.record))].sort(), [
      'BLNK',
      'COAT',
      'GLRS',
      'MNUM',
      'MOFF',
      'POPS',
      'ROPD',
      'TOL',
    ]);
    assert.ok(strict.design.source, 'the original text is kept and re-audited');
    const partial = await wb.execute({operation: 'load', file: FIXTURE, allowRecords: ['non-optical']});
    assert.equal(partial.audit.ready, false, 'a partial review never unblocks');
    assert.ok(partial.audit.dropped.every(d => ['POPS', 'TOL', 'BLNK'].includes(d.record)));
    assert.deepEqual([...new Set(partial.audit.blocking.map(b => b.record))].sort(), [
      'COAT',
      'GLRS',
      'MNUM',
      'MOFF',
      'ROPD',
    ]);
    await assert.rejects(
      wb.execute({operation: 'load', file: FIXTURE, allowRecords: ['GLAS']}),
      /GLAS cannot be allowed/,
    );
    await assert.rejects(
      wb.execute({operation: 'load', file: FIXTURE, allowRecords: ['curv']}),
      /CURV cannot be allowed/,
    );
    const multi = vendorZmx(PARTS['SYN-PCX-50.zmx']).replace('MNUM 1 1', 'MNUM 2 1');
    await assert.rejects(
      wb.execute({operation: 'load', text: multi, filename: 'multi.zmx', allowRecords: REVIEWED}),
      /2 configurations/,
    );
  } finally {
    await wb.close();
  }
});

test('a fully reviewed design is ready, clean, traceable and stays ready after saving', async () => {
  const wb = new Workbench();
  try {
    const text = vendorZmx(PARTS['SYN-ASPH-8.zmx']);
    const loaded = await wb.execute({
      operation: 'load',
      text,
      filename: 'SYN-ASPH-8.zmx',
      allowRecords: REVIEWED,
      agf: [SYN_AGF],
    });
    assert.equal(loaded.audit.ready, true, JSON.stringify(loaded.audit.blocking));
    assert.deepEqual([...new Set(loaded.audit.dropped.map(d => d.record))].sort(), [
      'BLNK',
      'GLRS',
      'MNUM',
      'MOFF',
      'POPS',
      'ROPD',
      'TOL',
    ]);
    assert.ok(loaded.audit.dropped.every(d => d.reason));
    assert.equal(loaded.design.source, undefined);
    assert.equal(loaded.design.originalSource.name, 'SYN-ASPH-8.zmx');
    const records = [...loaded.design.header, ...loaded.design.surfaces.flatMap(s => s.raw)].map(
      l => l.trim().split(/\s+/)[0],
    );
    for (const r of ['POPS', 'ROPD', 'GLRS', 'TOL', 'MOFF'])
      assert.ok(!records.includes(r), `${r} removed from the retained records`);
    assert.deepEqual(loaded.audit.glassSources, [
      {name: 'SYN-TESTGLASS', source: 'AGF', catalog: 'SUPPLIED1', inGcat: false},
    ]);
    // Same optics as the component extraction of the same file.
    const component = await wb.execute({
      operation: 'component',
      text,
      filename: 'SYN-ASPH-8.zmx',
      agf: [SYN_AGF],
    });
    const report = await wb.execute({operation: 'report', design: loaded.design, focusCheck: false});
    near(report.firstOrder.efl, component.properties.efl, 1e-9, 'efl');
    // Saved and re-imported, the design is still free of blocking issues.
    const again = importDesign(exportDesign(loaded.design), 'saved.optics.json');
    assert.deepEqual(
      validateDesign(again).filter(i => i.severity === 'error'),
      [],
    );
  } finally {
    await wb.close();
  }
});

test('glasses come from the catalogues named by GCAT, in GCAT order; missing catalogues are reported', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'owb-glasscat-')),
    wb = new Workbench();
  try {
    await writeFile(join(dir, 'BETA.agf'), SYN_AGF.replace(/^CD 1\.4 /m, 'CD 1.5 '));
    await writeFile(join(dir, 'ALPHA.AGF'), SYN_AGF);
    await writeFile(join(dir, 'UNLISTED.AGF'), SYN_AGF.replace(/^CD 1\.4 /m, 'CD 1.6 '));
    const text = vendorZmx({...PARTS['SYN-ASPH-8.zmx'], gcat: 'BETA ALPHA GAMMA'});
    const loaded = await wb.execute({
      operation: 'load',
      text,
      filename: 'a.zmx',
      allowRecords: REVIEWED,
      glassCatalogs: dir,
    });
    assert.deepEqual(loaded.audit.glassSources, [
      {name: 'SYN-TESTGLASS', source: 'AGF', catalog: 'BETA', inGcat: true, alsoDefinedIn: ['ALPHA']},
    ]);
    assert.equal(loaded.design.glasses.find(g => g.name === 'SYN-TESTGLASS').coefficients[0], 1.5);
    assert.deepEqual(loaded.audit.missingCatalogues, ['GAMMA']);
    assert.deepEqual(
      loaded.audit.catalogues.map(c => c.catalog),
      ['BETA', 'ALPHA'],
      'only GCAT catalogues are read',
    );
    await assert.rejects(
      wb.execute({operation: 'load', text, filename: 'a.zmx', glassCatalogs: join(dir, 'missing')}),
      /Cannot read the glass catalogue folder/,
    );
    await assert.rejects(wb.execute({operation: 'load', text, file: FIXTURE}), /file \(a path\) or text/);
  } finally {
    await wb.close();
    await rm(dir, {recursive: true, force: true});
  }
});

const CATALOG = process.env.OWB_CATALOG_DIR;
test(
  'local catalogue folder: the Thorlabs 354710-C asphere loads with LightPath D-ZK3M and is diffraction limited',
  {skip: CATALOG ? false : 'set OWB_CATALOG_DIR to a catalogue data folder (with Glasscat)'},
  async () => {
    const wb = new Workbench();
    try {
      const loaded = await wb.execute({operation: 'load', file: FIXTURE, allowRecords: REVIEWED});
      assert.equal(loaded.audit.ready, true, JSON.stringify(loaded.audit.blocking));
      assert.deepEqual(
        loaded.audit.glassSources.find(g => g.name === 'D-ZK3M'),
        {name: 'D-ZK3M', source: 'AGF', catalog: 'LIGHTPATH', inGcat: true},
      );
      const report = await wb.execute({operation: 'report', design: loaded.design, focusCheck: false});
      near(report.firstOrder.efl, 1.49, 1e-6, 'efl (the file name says f = 1.49 mm)');
      near(report.firstOrder.bfl, 0.2499991927943, 1e-4, 'image at the vendor back focal distance');
      assert.ok(report.performance.fields[0].strehl > 0.99, `Strehl ${report.performance.fields[0].strehl}`);
    } finally {
      await wb.close();
    }
  },
);
