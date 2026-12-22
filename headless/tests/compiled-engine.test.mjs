// Compiled-engine behaviour added in 0.10.0: rays the engine cannot resolve end
// on their own (the trace continues and books their power), prepared scenes are
// reused across seeds and ray counts without changing any result, and engine
// rejections carry a plain-language hint.
import test from 'node:test';
delete process.env.OWB_CATALOG_DIR;
import assert from 'node:assert/strict';
import {Workbench} from '../headless/api.mjs';
import {createDesign, patchDesign} from '../headless/design.mjs';
import {engineHint} from '../headless/errors.mjs';
import {MAX_UNRESOLVED_FRACTION} from '../headless/search.mjs';

const singlet = () => createDesign({preset: 'nsc-singlet'});
// A fibre collector buried inside a glass block: the engine's fibre entrance
// needs a transparent ambient medium, so every ray reaching the core stops there.
const buried = () =>
  patchDesign(singlet(), [
    {
      target: 'object',
      op: 'add',
      type: 'NSC_RBLK',
      comment: 'glass block',
      position: [0, 0, 60, 0, 0, 0],
      material: 'N-BK7',
      parameters: {
        'Front X half-width': 3,
        'Front Y half-width': 3,
        Length: 10,
        'Rear X half-width': 3,
        'Rear Y half-width': 3,
      },
    },
    {
      target: 'fiber',
      op: 'add',
      name: 'buried',
      layout: 'round',
      count: 1,
      core: {role: 'collector', diameterUm: 400, coreIndex: 1.457, na: 0.39},
      angular: 'uniform-radiance',
      detectorPixels: 8,
      position: [0, 0, 64, 180, 0, 0],
    },
  ]);

test('rays the engine cannot resolve stop on their own; the trace continues and books their power', async () => {
  const wb = new Workbench({threads: 1});
  try {
    const r = await wb.execute({operation: 'trace', design: buried(), options: {seed: 1}});
    const m = r.metrics;
    assert.ok(
      m.unresolvedRays > 1000 && m.unresolvedRays < m.launched,
      `${m.unresolvedRays} of ${m.launched}`,
    );
    assert.ok(m.unresolvedPower > 0.5 && m.unresolvedPower < 1);
    assert.ok(
      Math.abs(m.inputPower - m.absorbedPower - m.escapedPower - m.truncatedPower - m.unresolvedPower) <
        1e-12,
    );
    assert.ok(Math.abs(m.energyResidual) < 1e-12);
    assert.ok(r.unresolved.length > 0 && r.unresolved.length <= 8);
    for (const event of r.unresolved) {
      assert.equal(event.reason, 'Fiber entrance requires a transparent ambient medium');
      assert.equal(event.source, 1);
      assert.ok(
        Math.abs(event.position[2] - 64) < 1e-9 && Math.hypot(event.position[0], event.position[1]) <= 0.2,
      );
    }
    // A stopped ray is not also counted by the detector where it stopped.
    const core = r.detectors.find(d => d.fiber);
    assert.deepEqual([core.power, core.hits, core.fiber.frontPower, core.fiber.acceptedPower], [0, 0, 0, 0]);
    assert.ok(r.warnings.some(w => /stopped at an interaction the engine could not resolve/.test(w)));

    const clean = await wb.execute({operation: 'trace', design: singlet(), options: {seed: 1}});
    assert.deepEqual([clean.metrics.unresolvedRays, clean.metrics.unresolvedPower], [0, 0]);
    assert.ok(!clean.warnings?.some(w => /could not resolve/.test(w)));

    // Searches do not accept a candidate that loses more than MAX_UNRESOLVED_FRACTION this way.
    assert.equal(MAX_UNRESOLVED_FRACTION, 1e-3);
    const sweep = await wb.execute({
      operation: 'sweep',
      design: buried(),
      variable: {target: 'object', id: 2, property: 'position.2', min: 10, max: 20},
      values: [14],
      objective: {metric: 'detectorPower', detector: 3, minThroughput: 0},
      options: {seed: 1},
    });
    assert.equal(sweep.results[0].valid, false);
    assert.match(
      sweep.results[0].reason,
      /stopped at interactions the engine could not resolve \(limit 0\.1%\)/,
    );
    assert.equal(sweep.best, null);
  } finally {
    await wb.close();
  }
});

test('prepared scenes are reused across seeds and ray counts with results identical to fresh preparations (single thread)', async () => {
  const base = singlet(),
    moved = patchDesign(base, [{target: 'object', id: 2, position: [0, 0.1, 14, 0, 0, 0]}]);
  const movedAgain = patchDesign(base, [
    {target: 'object', id: 2, position: [0.2, 0, 15.5, 0, 0, 0]},
    {target: 'object', id: 3, position: [0, 0, 62, 0, 0, 0]},
  ]);
  const rays = (n, seed) => ({sources: [{object: 1, rays: n}], ...(seed === undefined ? {} : {seed})});
  const steps = [
    [base, rays(20000, 3), 'full'],
    [base, rays(20000, 7), 'source-update'],
    // Moves after re-seeding patch the placements and keep the request's sources.
    [moved, rays(20000, 7), 'translation-patch'],
    [movedAgain, rays(50000, 3), 'translation-patch'],
    // Back to the prepared design: a placement patch, preferred to the cached scene.
    [base, rays(30000, 9), 'translation-patch'],
    [base, rays(50000, 9), 'source-update'],
    [base, {seed: 4}, 'full'],
    // Other options than the Python scene: no patch, so the cached scene.
    [base, rays(30000, 9), 'cached-scene'],
  ];
  const outcome = r => JSON.stringify({metrics: r.metrics, detectors: r.detectors, paths: r.paths});
  const wb = new Workbench({threads: 1});
  try {
    for (const [design, options, expected] of steps) {
      const reused = await wb.execute({operation: 'trace', design, options, full: true});
      assert.equal(reused.preparation, expected, JSON.stringify(options));
      const fresh = new Workbench({threads: 1});
      try {
        const reference = await fresh.execute({operation: 'trace', design, options, full: true});
        assert.equal(reference.preparation, 'full');
        assert.equal(outcome(reused), outcome(reference), `${expected} ${JSON.stringify(options)}`);
      } finally {
        await fresh.close();
      }
    }
    // An omitted seed is the exporter's default seed, 42.
    const explicit = await wb.execute({operation: 'trace', design: base, options: rays(20000, 42)});
    const implicit = await wb.execute({operation: 'trace', design: base, options: rays(20000)});
    assert.deepEqual([explicit.preparation, implicit.preparation], ['source-update', 'source-update']);
    assert.deepEqual(implicit.detectors, explicit.detectors);
    const {full, translationPatch, cachedScene, sourceUpdate} = wb.status().counters.preparations;
    assert.deepEqual(
      {full, translationPatch, cachedScene, sourceUpdate},
      {full: 2, translationPatch: 3, cachedScene: 1, sourceUpdate: 4},
    );
  } finally {
    await wb.close();
  }
});

test('engine rejections carry a plain-language hint', async () => {
  assert.match(
    engineHint('Boundary media remain unresolved at the point'),
    /grazes a rim, or touches coincident or overlapping solids/,
  );
  assert.match(engineHint('Nonconvex polynomial asphere on object 4'), /convex over the clear aperture/);
  assert.match(
    engineHint('Lens requires valid equal clear and edge apertures and noncrossing surfaces.'),
    /one aperture radius/,
  );
  assert.match(engineHint('no unique response at 785 nm'), /calibrated for other glasses or directions/);
  assert.match(
    engineHint(
      'Fresnel: non-passive response: reflectance plus transmittance exceed 1 (compiled physical evaluator code 2)',
    ),
    /above 1 at this angle and wavelength/,
  );
  assert.match(
    engineHint('catalogue reference temperature is not 20 C'),
    /thermal normalisation is not implemented/,
  );
  assert.equal(engineHint('something else'), undefined);
  const wb = new Workbench();
  try {
    const unequal = patchDesign(singlet(), [{target: 'object', id: 2, parameters: {'Front edge radius': 6}}]);
    await assert.rejects(
      wb.execute({operation: 'trace', design: unequal}),
      e => /separate clear\/edge apertures/.test(e.message) && /one aperture radius/.test(e.hint),
    );
  } finally {
    await wb.close();
  }
});
