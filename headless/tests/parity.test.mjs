// Fast paths must reproduce the original calculations exactly:
// - metrics-only sequential evaluation vs the inherited full trace;
// - translation-only NSC scene updates vs a fresh audit/export/preparation;
// - worker-side NSC summaries vs full frames.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {Workbench} from '../headless/api.mjs';
import {Engine} from '../headless/engine.mjs';
import {createDesign, patchDesign, importDesign} from '../headless/design.mjs';
import {decodeOpticalFile} from '../lib/optics/model.ts';
import {achromatPair} from './helpers/designs.mjs';

function sequentialCases() {
  const singlet = createDesign({preset: 'singlet'});
  const sphere = patchDesign(createDesign({preset: 'mirror'}), [{target: 'surface', id: 's1', conic: 0}]);
  return [
    ['singlet', singlet],
    ['doublet', createDesign({preset: 'doublet'})],
    ['paraboloid mirror', createDesign({preset: 'mirror'})],
    ['spherical mirror', sphere],
    [
      'even asphere',
      patchDesign(singlet, [
        {target: 'surface', id: 's1', type: 'EVENASPH', params: [0, -2e-6, 1e-9, 0, 0, 0, 0, 0]},
      ]),
    ],
    ['robust aiming', patchDesign(singlet, [{target: 'system', aiming: 'robust'}])],
    [
      'vignetting aperture',
      patchDesign(singlet, [
        {target: 'surface', id: 's2', aperture: {type: 'circular', min: 0, max: 4.2, x: 4.2, y: 4.2}},
      ]),
    ],
    ['achromat pair', achromatPair()],
  ];
}

test('metrics-only sequential evaluation is bit-identical to the full trace for every field and sampling', async () => {
  const wb = new Workbench();
  try {
    for (const [name, design] of sequentialCases())
      for (const rings of [3, 8]) {
        const summary = await wb.execute({operation: 'trace', design, options: {rings, fields: 'all'}});
        for (let field = 0; field < design.fields.length; field++) {
          const full = await wb.execute({operation: 'trace', design, options: {rings, field}, full: true});
          assert.deepEqual(
            summary.fields[field].metrics,
            full.metrics,
            `${name}, field ${field}, ${rings} rings`,
          );
          assert.deepEqual(
            summary.fields[field].spots,
            full.spots.map(s => ({
              wavelength: s.wavelength,
              weight: s.weight,
              launched: s.launched,
              lost: s.lost,
            })),
            `${name} spot accounting`,
          );
          const single = await wb.execute({operation: 'trace', design, options: {rings, field}});
          assert.deepEqual(single.metrics, full.metrics);
        }
      }
    const vignetted = await wb.execute({
      operation: 'trace',
      design: sequentialCases()[6][1],
      options: {rings: 8},
    });
    assert.ok(vignetted.metrics.lost > 0, 'the aperture case exercises lost-ray accounting');
  } finally {
    await wb.close();
  }
});

test('metrics-only and full traces reject the same invalid prescriptions with the same codes', async () => {
  const wb = new Workbench();
  try {
    const singlet = createDesign({preset: 'singlet'});
    const cases = [
      patchDesign(singlet, [{target: 'surface', id: 's1', material: 'NOT_A_GLASS'}]),
      patchDesign(singlet, [{target: 'surface', id: 's1', thickness: -20}]),
      patchDesign(singlet, [
        {target: 'surface', id: 's2', aperture: {type: 'circular', min: 0, max: 0.001, x: 0.001, y: 0.001}},
        {target: 'surface', id: 's1', aperture: {type: 'circular', min: 0, max: 0.001, x: 0.001, y: 0.001}},
      ]),
    ];
    for (const design of cases) {
      const outcome = async request => {
        try {
          await wb.execute(request);
          return 'ok';
        } catch (error) {
          return error.code;
        }
      };
      const fast = await outcome({operation: 'trace', design, options: {rings: 8}});
      const full = await outcome({operation: 'trace', design, options: {rings: 8}, full: true});
      assert.equal(fast, full);
    }
    const blocked = decodeOpticalFile(await readFile(new URL('./fixtures/achromat_55278.zmx', import.meta.url)));
    await assert.rejects(
      wb.execute({operation: 'trace', design: importDesign(blocked.text, 'achromat_55278.zmx'), options: {}}),
      error =>
        error.code === 'PHYSICS_REJECTED' && /DBDT/.test(error.message) && error.details.issues.length >= 4,
    );
  } finally {
    await wb.close();
  }
});

function nscCase() {
  return patchDesign(createDesign({preset: 'nsc-singlet'}), [
    {target: 'object', id: 1, parameters: {6: 3, 7: 3}},
    {target: 'object', id: 3, parameters: {1: 2, 2: 2, 3: 256, 4: 256}},
  ]);
}
const at = (design, edits) => patchDesign(design, edits);
const detectorRow = result => {
  const d = result.detectors[0];
  return {hits: d.hits, power: d.power, rmsRadius: d.rmsRadius, centroid: d.centroid};
};

test('NSC translation-only updates reproduce a fresh full preparation exactly (single thread)', async () => {
  const base = nscCase(),
    options = {rays: 20000, seed: 11};
  const moves = [
    [{target: 'object', id: 3, position: [0, 0, 63.5, 0, 0, 0]}],
    [{target: 'object', id: 2, position: [0.2, -0.1, 15.5, 0, 0, 0]}],
    [{target: 'object', id: 1, position: [0.3, 0, -1, 0, 0, 0]}],
    [
      {target: 'object', id: 2, position: [0, 0, 14, 0, 0, 0]},
      {target: 'object', id: 3, position: [0, 0, 62, 0, 0, 0]},
    ],
  ];
  const patched = new Engine({threads: 1});
  try {
    const first = await patched.request({action: 'trace', design: base, options}, {detail: 'summary'});
    assert.equal(first.preparation, 'full');
    for (const edits of moves) {
      const design = at(base, edits);
      const viaPatch = await patched.request({action: 'trace', design, options}, {detail: 'summary'});
      assert.equal(viaPatch.preparation, 'translation-patch');
      const fresh = new Engine({threads: 1, placementUpdates: false});
      try {
        const reference = await fresh.request({action: 'trace', design, options}, {detail: 'summary'});
        assert.equal(reference.preparation, 'full');
        assert.deepEqual(detectorRow(viaPatch), detectorRow(reference), JSON.stringify(edits));
        assert.deepEqual(viaPatch.metrics, reference.metrics);
      } finally {
        await fresh.close();
      }
    }
    // Changes beyond placement fall back to a full audited preparation.
    const radius = await patched.request(
      {action: 'trace', design: at(base, [{target: 'object', id: 2, parameters: {1: 45}}]), options},
      {detail: 'summary'},
    );
    assert.equal(radius.preparation, 'full');
    assert.match(radius.timing.placementFallback, /more than finite NSOP XYZ/);
    const tilt = await patched.request(
      {
        action: 'trace',
        design: at(base, [{target: 'object', id: 3, position: [0, 0, 65, 1, 0, 0]}]),
        options,
      },
      {detail: 'summary'},
    );
    assert.equal(tilt.preparation, 'full');
    // The unchanged design was prepared first and comes back from the scene cache.
    const again = await patched.request({action: 'trace', design: base, options}, {detail: 'summary'});
    assert.equal(again.preparation, 'cached-scene');
    assert.deepEqual([detectorRow(again), again.metrics], [detectorRow(first), first.metrics]);
    const counters = patched.status().counters;
    assert.equal(counters.preparations.translationPatch, moves.length);
    assert.equal(counters.preparations.cachedScene, 1);
  } finally {
    await patched.close();
  }
});

test('NSC summaries computed beside the tracer equal full frames; multithreaded runs agree to rounding', async () => {
  const design = nscCase(),
    options = {rays: 50000, seed: 3};
  const single = new Engine({threads: 1}),
    threaded = new Engine({threads: 10});
  try {
    const summary = await single.request({action: 'trace', design, options}, {detail: 'summary'});
    const full = await single.request({action: 'trace', design, options}, {detail: 'full'});
    assert.equal(full.preparation, 'reused');
    assert.deepEqual(detectorRow(summary), detectorRow(full));
    assert.equal(full.detectors[0].grid.length, 256);
    const parallel = await threaded.request({action: 'trace', design, options}, {detail: 'summary'});
    assert.equal(parallel.detectors[0].hits, summary.detectors[0].hits);
    for (const key of ['power', 'rmsRadius'])
      assert.ok(
        Math.abs(parallel.detectors[0][key] - summary.detectors[0][key]) <=
          1e-12 * Math.abs(summary.detectors[0][key]),
        key,
      );
  } finally {
    await single.close();
    await threaded.close();
  }
});
