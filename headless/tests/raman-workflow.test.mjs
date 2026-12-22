import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  Workbench,
  catalog,
  createDesign,
  describeDesign,
  exportDesign,
  importDesign,
  patchDesign,
} from '../headless/index.mjs';
import {McpSession, tools} from '../headless/mcp.mjs';
import {StudioSession} from '../headless/studio/server.mjs';
import {ramanInputs, ramanSpec} from '../headless/studio/public/js/raman-settings.js';
import {getNativeAddon} from '../headless/native-addon.mjs';

// Build an ordinary NSC design with the receiver first, a different laser
// wavelength and no sample. Nothing here loads a Raman example.
const receiver = {
  target: 'object',
  op: 'add',
  type: 'NSC_DETE',
  comment: 'Return',
  material: 'ABSORB',
  position: [0, 0, -0.1, 0, 0, 0],
  parameters: {1: 1, 2: 1, 3: 16, 4: 16},
};
const pump = {
  target: 'object',
  op: 'add',
  type: 'NSC_SR2A',
  comment: 'Near IR',
  position: [0, 0, 0, 0, 0, 0],
  parameters: {3: 0.05, 4: 1, 6: 0.05, 7: 0.05, 8: 0, 9: 0},
};
const system = () =>
  patchDesign(createDesign({preset: 'empty'}), [
    {target: 'system', wavelengths: [{value: 0.83, weight: 1}]},
    receiver,
    pump,
  ]);
const placement = {origin: [0, 0, 1], normal: [0, 0, 1], width: 12};
const spec = {
  preset: 'colon',
  sample: placement,
  options: {method: 'combined', rays: 2048, seed: 53, grid: 12},
  summary: true,
};

test('Raman discovery and Studio require deliberate choices with multiple receivers and lasers', async t => {
  const wb = new Workbench();
  t.after(() => wb.close());
  assert.equal(describeDesign(createDesign({preset: 'singlet'})).ramanSetup, undefined);
  assert.equal(describeDesign(createDesign({preset: 'empty'})).ramanSetup.needs.length, 3);
  const design = system(),
    description = describeDesign(design);
  assert.deepEqual(description.ramanSetup.options, {source: 3, detectors: [2]});
  assert.equal(description.ramanSetup.sources[0].pumpNm, 830);
  assert.equal(description.ramanSetup.sources[0].powerW, 0.05);
  assert.equal(description.ramanSetup.sampleAttached, false);
  const multi = patchDesign(design, [
    {...receiver, position: [3, 0, -0.1, 0, 0, 0]},
    {...pump, position: [3, 0, 0, 0, 0, 0]},
    {target: 'raman', preset: 'oral', sample: placement},
  ]);
  const desc = describeDesign(multi);
  assert.deepEqual(desc.ramanSetup.options, {});
  assert.equal(desc.ramanSetup.needs.length, 2);
  const pending = ramanInputs(desc, {source: 91, detector: 93});
  assert.equal(pending.source, undefined);
  assert.deepEqual(pending.detectors, []);
  assert.match(pending.problem, /laser/);
  const chosen = ramanInputs(desc, {source: 5, detector: 'all'});
  assert.equal(chosen.source, 5);
  assert.deepEqual(chosen.detectors, [2, 4]);
  assert.equal(chosen.problem, undefined);
  const {options} = ramanSpec(desc, {source: 5, detectors: chosen.detectors, paths: true});
  assert.deepEqual(options, {source: 5, detectors: [2, 4]});
  await assert.rejects(wb.execute({operation: 'raman', design: multi}), /options.source.*3, 5/);
  await assert.rejects(
    wb.execute({operation: 'raman', design: multi, options: {source: 5}}),
    /options.detectors.*2, 4/,
  );
  const unready = patchDesign(design, [
    {
      target: 'system',
      wavelengths: [
        {value: 0.83, weight: 1},
        {value: 0.85, weight: 1},
      ],
    },
    {target: 'object', id: 3, parameters: {4: 0}},
  ]);
  const info = describeDesign(unready).ramanSetup;
  assert.equal(info.sources[0].pumpNm, null);
  assert.match(info.sources[0].issue, /monochromatic/);
  await assert.rejects(wb.execute({operation: 'raman', design: unready, ...spec}), /monochromatic/);
});

test('Switching Raman templates preserves placement and replaces calibration and spectral data', () => {
  const geometry = {origin: [3, 5, 7], normal: [0, -1, 0], width: 9};
  const calibrated = {...catalog().ramanSamples.custom, ...geometry, calibrated: true};
  const saved = patchDesign(system(), [{target: 'raman', sample: calibrated}]);
  const changed = patchDesign(saved, [{target: 'raman', preset: 'silicon'}]);
  assert.deepEqual(importDesign(exportDesign(changed)).raman, {
    ...catalog().ramanSamples.silicon,
    ...geometry,
  });
  assert.equal(saved.raman.calibrated, true);
  assert.deepEqual(patchDesign(changed, [{target: 'raman', preset: 'oral', sample: {width: 10}}]).raman, {
    ...catalog().ramanSamples.oral,
    ...geometry,
    width: 10,
  });
});

test('One-run settings are discoverable and invalid requests are actionable', async t => {
  const wb = new Workbench();
  t.after(() => wb.close());
  const mcp = new McpSession(wb);
  assert.match((await mcp.call('owb_guide', {topic: 'raman'})).text, /ramanSetup/);
  assert.deepEqual(
    tools.find(t => t.name === 'owb_raman').inputSchema.properties.preset.enum,
    Object.keys(catalog().ramanSamples),
  );
  const design = system();
  for (const [args, match] of [
    [{preset: 'oral'}, /sample.origin/],
    [{sample: placement}, /preset/],
    [{...spec, options: {maps: true}}, /summary/],
    [{...spec, options: {paths: true}}, /summary/],
    [{...spec, options: []}, /options object/],
    [{...spec, preset: 'bad'}, /preset/],
    [{...spec, sample: {...placement, calibrated: true}}, /calibrated/],
  ])
    await assert.rejects(wb.execute({operation: 'raman', design, ...args}), match);
  assert.equal(design.raman, undefined);
  assert.equal(wb.status().counters.requests, 0);
});

test(
  'Raman settings give identical physics in MCP, saved Studio designs, JavaScript and CLI',
  {skip: !getNativeAddon()?.nscRaman},
  async t => {
    const wb = new Workbench({threads: 2});
    t.after(() => wb.close());
    const mcp = new McpSession(wb),
      studio = new StudioSession(wb);
    const design = system(),
      text = exportDesign(design);
    const {designId} = await mcp.call('owb_import', {text});
    assert.equal((await mcp.call('owb_status')).ramanAvailable, true);
    const r = await mcp.call('owb_raman', {designId, ...spec});
    assert.equal((await mcp.call('owb_describe', {designId})).raman, undefined);
    assert.equal(r.source, 3);
    assert.deepEqual(r.detectors, [2]);
    assert.equal(r.pumpNm, 830);
    assert.equal(r.unit, 'a.u.');
    assert.ok(r.warnings.some(w => w.includes('Relative')));
    assert.equal(r.grid.zEdges, undefined);
    const saved = await studio.run('edit', {
      design,
      edits: [{target: 'raman', preset: spec.preset, sample: spec.sample}],
    });
    assert.deepEqual(saved.description.ramanSetup.needs, []);
    const fullOptions = {...spec.options, ...saved.description.ramanSetup.options, paths: true};
    const full = await studio.run('raman', {designId: saved.designId, options: fullOptions});
    const settings = ramanSpec(saved.description, fullOptions);
    assert.deepEqual(settings.options, spec.options);
    const replay = await wb.execute({operation: 'raman', design, ...settings});
    assert.equal(exportDesign(design), text);
    const directory = mkdtempSync(join(tmpdir(), 'owb-raman-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const file = join(directory, 'design.optics.json');
    writeFileSync(file, text);
    const cli = JSON.parse(
      execFileSync(
        process.execPath,
        ['bin/owb.mjs', 'raman', file, '--spec', '-', '--summary', '--seed', '53', '--threads', '2'],
        {
          cwd: new URL('../', import.meta.url),
          input: JSON.stringify({...settings, summary: false, options: {...settings.options, seed: 1}}),
          encoding: 'utf8',
        },
      ),
    );
    for (const mode of ['adjoint', 'forward']) {
      assert.ok(full[mode].maps && full[mode].depth.length);
      assert.ok(r[mode].detected > 0 && r[mode].standardError > 0);
      assert.equal(r[mode].peaks.length, 5);
      for (const result of [r, replay, cli]) {
        assert.equal(result[mode].maps, undefined);
        assert.equal(result[mode].depth, undefined);
        assert.equal(result[mode].paths, undefined);
        assert.equal(result[mode].efficiency, full[mode].efficiency);
        assert.deepEqual(result[mode].peaks, full[mode].peaks);
        assert.deepEqual(result[mode].layers, full[mode].layers);
        assert.deepEqual(result.warnings, full.warnings);
      }
    }
  },
);
