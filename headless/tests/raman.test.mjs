import test from 'node:test';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {Workbench} from '../headless/api.mjs';
import {
  createDesign,
  describeDesign,
  exportDesign,
  importDesign,
  patchDesign,
  catalog,
} from '../headless/design.mjs';
import {prepareRaman, sampleElement} from '../headless/raman.mjs';
import {getNativeAddon} from '../headless/native-addon.mjs';

const probe = () => createDesign({preset: 'raman-probe'});
const run = (wb, design, options) => wb.execute({operation: 'raman', design, options});
const native = getNativeAddon()?.nscRaman ? test : test.skip;
const session = (t, threads = 4) => {
  const wb = new Workbench({threads});
  t.after(() => wb.close());
  return wb;
};
const sum = xs => xs.reduce((a, b) => a + b, 0);
const near = (x, y, tol = 1e-10) =>
  assert.ok(Math.abs(x - y) <= tol * Math.max(Math.abs(y), 1e-15), x + ' vs ' + y);

test('Layer and peak edits are durable, independent of optics edits and validated', () => {
  const d = probe(),
    snapshot = structuredClone(d);
  const example = readFileSync(new URL('../examples/raman-focus.optics.json', import.meta.url), 'utf8');
  assert.deepEqual(importDesign(example), createDesign({preset: 'raman-focus'}));
  for (const [preset, template] of Object.entries(catalog().ramanSamples)) {
    const edited = patchDesign(d, [
      {target: 'raman', op: 'remove'},
      {target: 'raman', preset},
      {target: 'object', id: 1, parameters: {3: 0.2}},
    ]);
    assert.deepEqual(describeDesign(importDesign(exportDesign(edited))).raman, template);
    const {raman} = prepareRaman(edited);
    assert.equal(raman.waves.length, template.peaks.length + 1);
    assert.ok(raman.waves.slice(1).every(w => w > 0.785));
  }
  assert.deepEqual(d, snapshot);
  assert.throws(() => exportDesign(d, 'zmx'), /Raman/);
  const removed = patchDesign(d, [{target: 'raman', op: 'remove'}]);
  assert.equal(removed.raman, undefined);
  assert.throws(() => prepareRaman(removed), /Add a sample/);
  for (const sample of [
    {normal: [0, 0, 0]},
    {width: -1},
    {layers: []},
    {peaks: []},
    {peaks: [{shift: 1, fwhm: 1}]},
    {calibrated: true},
  ]) {
    assert.throws(() => patchDesign(d, [{target: 'raman', sample}]), /Raman/);
  }
  for (const options of [
    {detectors: [1]},
    {source: 3},
    {method: 'fast'},
    {grid: 128},
    {rays: 5},
    {paths: 0},
    {seed: -1},
    {unknown: 1},
    {depthMm: 10},
  ]) {
    assert.throws(() => prepareRaman(d, options), /Raman/);
  }
  d.raman.layers[0].muA = [
    [780, 0.1],
    [810, 0.04],
  ];
  assert.throws(() => prepareRaman(d), /does not cover/);
  d.raman.layers[0].muA.push([920, 0.02]);
  const {raman} = prepareRaman(d);
  near(raman.optics[0][0].muA, 0.09);
  near(raman.optics[0][0].muS, 2.5);
  assert.deepEqual(sampleElement({...d.raman, width: 4, normal: [1, 0, 0]}).polylines[0][0], [0, -2, 2.4]);
});

test('Reference backend rejects Raman explicitly', async t => {
  const wb = new Workbench({backend: 'reference'});
  t.after(() => wb.close());
  assert.equal(wb.status().ramanAvailable, false);
  await assert.rejects(run(wb, probe(), {}), {code: 'ENGINE_UNAVAILABLE'});
});

native(
  'Forward and adjoint agree on two scattering layers, accounting closes and path display is passive',
  async t => {
    const wb = session(t),
      d = probe();
    const options = {rays: 60000, seed: 437, grid: 40, paths: true};
    const r = await run(wb, d, options);
    assert.equal(r.unit, 'a.u.');
    assert.equal(r.pumpNm, 785);
    assert.equal(r.inputPower, 0.05);
    near(r.adjoint.peaks[0].wavelengthNm, 852.0897093071534);
    for (const m of [r.forward, r.adjoint]) {
      assert.ok(m.detected > 0 && m.generated > m.detected);
      assert.ok(m.elasticPower > 0 && m.elasticPower < r.inputPower);
      near(sum(m.depth), m.detected);
      near(sum(m.layers.map(l => l.fraction)), 1);
      near(sum(m.maps.origin), m.detected);
      near(m.target, m.detected);
      assert.ok(m.medianDepth > 0 && m.depth90 > m.medianDepth && m.depth90 < 2);
      assert.ok(m.standardError > 0);
      assert.equal(m.truncated, 0);
      assert.ok(m.paths.length && m.paths.length <= 32);
    }
    assert.equal(r.adjoint.maps.collection.length, r.grid.nx * r.grid.nz);
    const [pump, stokes] = r.forward.paths;
    assert.equal(pump.type, 'pump');
    assert.equal(stokes.type, 'stokes');
    assert.deepEqual(pump.points.at(-1), stokes.points[0]);
    near(stokes.points.at(-1)[2], -0.01);
    assert.ok(r.comparison.every(c => c.sigma !== null && Math.abs(c.sigma) < 5));
    assert.ok(r.adjoint.standardError < r.forward.standardError);
    const single = session(t, 1);
    const repeat = await run(single, d, {...options, paths: false, maps: false});
    for (const key of ['adjoint', 'forward']) {
      const {paths, maps, ms, ...a} = r[key],
        {ms: _, ...b} = repeat[key];
      assert.deepEqual(a, b);
    }
    const moved = patchDesign(d, [{target: 'raman', sample: {origin: [12, 0, 0.4]}}]);
    const zero = await run(wb, moved, {...options, rays: 512});
    assert.equal(zero.adjoint.generated, 0);
    assert.equal(zero.forward.detected, 0);
    assert.equal(zero.adjoint.standardError, null);
    assert.equal(zero.adjoint.medianDepth, null);
    assert.ok(zero.warnings.some(w => w.includes('no Raman generation')));
    const blocked = patchDesign(d, [{target: 'object', id: 2, position: [0.4, 0, 0.55, 0, 0, 0]}]);
    await assert.rejects(run(wb, blocked, {rays: 128}), /touches the sample/);
  },
);

native(
  'Fixed seed, peak and laser power linearity, cache reuse, source updates and disabled layers',
  async t => {
    const wb = session(t),
      d = probe();
    const options = {rays: 4000, seed: 5, method: 'adjoint', maps: false, depthMm: 0.3};
    const first = await run(wb, d, options);
    const again = await run(wb, d, options);
    assert.equal(again.preparation, 'reused');
    assert.deepEqual(first.adjoint.peaks, again.adjoint.peaks);
    assert.ok(first.adjoint.target > 0 && first.adjoint.target < first.adjoint.detected);
    const other = await run(wb, d, {...options, seed: 6});
    assert.notEqual(first.adjoint.detected, other.adjoint.detected);
    assert.equal(other.preparation, 'source-update');
    const twice = patchDesign(d, [{target: 'object', id: 1, parameters: {3: 0.1}}]);
    near((await run(wb, twice, options)).adjoint.detected, first.adjoint.detected * 2);
    const layers = structuredClone(d.raman.layers);
    for (const l of layers) l.strengths[0] *= 3;
    const raised = await run(wb, patchDesign(d, [{target: 'raman', sample: {layers}}]), options);
    near(raised.adjoint.peaks[0].detected, 3 * first.adjoint.peaks[0].detected);
    near(raised.adjoint.peaks[1].detected, first.adjoint.peaks[1].detected);
    layers[0].strengths.fill(0);
    const dark = await run(wb, patchDesign(d, [{target: 'raman', sample: {layers}}]), options);
    assert.equal(dark.adjoint.target, 0);
    assert.equal(dark.adjoint.layers[0].detected, 0);
    assert.ok(dark.adjoint.detected > 0);
  },
);

native(
  'Raman search reuses optical translations, targets a depth and verifies with a finer sample grid',
  async t => {
    const wb = session(t);
    const spec = {
      design: probe(),
      objective: {metric: 'ramanSignal', depthMm: 0.3, grid: 16, detector: 3},
      options: {rays: 2500, seed: 26},
    };
    const r = await wb.execute({
      ...spec,
      operation: 'optimize',
      variables: [{target: 'object', id: 2, property: 'position.0', min: 0.24, max: 0.9}],
      maxEvaluations: 8,
      verify: {seeds: 2, rayMultiplier: 2},
    });
    assert.equal(r.objective.unit, 'a.u.');
    assert.equal(r.objective.goal, 'max');
    assert.ok(r.best.value > r.baseline.value);
    assert.ok(r.bestDesign.raman);
    const checked = r.verification;
    assert.equal(checked.best.gridCheck.finer, 32);
    assert.ok(checked.evidence.gridImprovement > 0);
    if (!checked.baseline.converged || !checked.best.converged)
      assert.equal(checked.improvementConfirmed, false);
    const limited = await wb.execute({
      ...spec,
      operation: 'verify',
      objective: {...spec.objective, maxElasticPower: 0},
      verify: {seeds: 2, rayMultiplier: 1},
    });
    assert.equal(limited.valid, false);
    assert.match(limited.samples[0].reason, /maxElasticPower/);
    const v = await wb.execute({
      ...spec,
      operation: 'verify',
      design: r.bestDesign,
      verify: {seeds: 2, rayMultiplier: 2},
    });
    assert.equal(v.gridCheck.finer, 32);
    assert.equal(v.samples.length, 2);
    assert.ok(v.valid);
  },
);

native('The lens and spectral coating are resolved independently for pump and Stokes lines', async t => {
  const wb = session(t);
  const design = patchDesign(createDesign(), [
    {target: 'system', wavelengths: [{value: 0.785, weight: 1}]},
    {target: 'object', id: 1, parameters: {6: 2.5, 7: 2.5}},
    {target: 'object', id: 3, position: [0, 0, -0.05, 0, 0, 0], parameters: {1: 5, 2: 5}},
    {
      target: 'raman',
      preset: 'custom',
      sample: {
        origin: [0, 0, 65],
        peaks: [
          {shift: 1003, fwhm: 10},
          {shift: 1655, fwhm: 10},
        ],
        layers: [{...catalog().ramanSamples.custom.layers[0], strengths: [1, 1]}],
      },
    },
  ]);
  const options = {rays: 200000, grid: 32, seed: 1};
  const reference = await run(wb, design, options);
  assert.equal(reference.guidedLaunch, true);
  assert.equal(reference.adjoint.histories, 3 * options.rays);
  assert.equal(reference.adjoint.truncated, 0);
  assert.ok(reference.adjoint.internalRoulette > 0);
  const clipped = await run(wb, design, {method: 'forward', maxDepth: 1, rays: 512});
  assert.ok(clipped.forward.truncated > 0);
  assert.ok(clipped.warnings.some(w => w.includes('bounce limit')));
  for (const p of reference.adjoint.peaks) assert.ok(p.detected > 0 && p.standardError / p.detected < 0.05);
  const filtered = patchDesign(design, [
    {target: 'coating', op: 'add', name: 'LIMIT', reflectance: 0},
    {target: 'object', id: 2, coatings: {1: 'LIMIT'}},
  ]);
  const file = filtered.dependencies.find(d => d.kind === 'coatings');
  file.text =
    [
      'TABLE LIMIT',
      ...[0, 90].flatMap(a => [
        'ANGL ' + a,
        'WAVE 0.60 0 0 1 1',
        'WAVE 0.86 0 0 1 1',
        'WAVE 0.89 0 0 0 0',
        'WAVE 1.0 0 0 0 0',
      ]),
    ].join('\n') + '\n';
  const r = await run(wb, filtered, options);
  for (const m of [r.adjoint, r.forward]) {
    assert.ok(m.peaks.every(p => p.generated > 0));
    assert.ok(m.peaks[0].detected > 0);
    assert.equal(m.peaks[1].detected, 0);
  }
  const defocus = patchDesign(design, [{target: 'raman', sample: {origin: [0, 0, 42]}}]);
  const blurred = await run(wb, defocus, {...options, method: 'adjoint', rays: 10000});
  assert.ok(
    Math.max(...reference.adjoint.maps.excitation) > 3 * Math.max(...blurred.adjoint.maps.excitation),
  );
});

native('Sample presets run on the same probe without a mock source, including crystals', async t => {
  const wb = session(t),
    d = probe();
  for (const preset of Object.keys(catalog().ramanSamples)) {
    const edited = patchDesign(d, [{target: 'raman', preset, sample: {origin: [0, 0, 0.4]}}]);
    const r = await run(wb, edited, {rays: 4000, grid: 24, seed: 72});
    assert.ok(r.adjoint.detected > 0, preset);
    assert.ok(r.forward.generated > 0);
    assert.equal(r.adjoint.peaks.length, edited.raman.peaks.length);
    assert.equal(r.source, 1);
    assert.deepEqual(r.detectors, [3]);
  }
});

native('A cancelled high-count run releases the worker and leaves subsequent runs usable', async t => {
  const wb = session(t),
    design = probe();
  await run(wb, design, {rays: 128});
  await assert.rejects(wb.execute({operation: 'raman', design, options: {rays: 1000000}, timeoutMs: 10}), {
    code: 'TIMEOUT',
  });
  const next = await run(wb, design, {rays: 512, method: 'adjoint'});
  assert.ok(next.adjoint.detected > 0);
});

native('An explicit pump excludes the old mock source and collection sums across a fiber bundle', async t => {
  const wb = session(t);
  const design = patchDesign(probe(), [
    {target: 'fiber', op: 'remove', id: 2},
    {
      target: 'fiber',
      op: 'add',
      name: 'Pair',
      layout: 'line',
      count: 2,
      pitchUm: 660,
      core: {role: 'collector', diameterUm: 600, coreIndex: 1.457, na: 0.5},
      angular: 'uniform-radiance',
      detectorPixels: 16,
      position: [0, 0, -0.01, 0, 0, 0],
    },
    {
      target: 'system',
      wavelengths: [
        {value: 0.785, weight: 1},
        {value: 0.852, weight: 1},
      ],
    },
    {
      target: 'object',
      op: 'add',
      type: 'NSC_SR2A',
      comment: 'Mock emitter',
      position: [0, 0, 0.4, 180, 0, 0],
      parameters: {3: 5, 4: 2},
    },
  ]);
  assert.throws(() => prepareRaman(design, {}), /one excitation source/);
  const options = {rays: 20000, grid: 24, source: 1, method: 'forward', maps: false};
  const both = await run(wb, design, {...options, detectors: [3, 4], method: 'combined'});
  const one = await run(wb, design, {...options, detectors: [3]});
  const two = await run(wb, design, {...options, detectors: [4]});
  assert.equal(both.inputPower, 0.05);
  near(both.forward.detected, one.forward.detected + two.forward.detected);
  near(both.forward.fiber.frontIncident, one.forward.fiber.frontIncident + two.forward.fiber.frontIncident);
  near(both.forward.fiber.accepted, one.forward.fiber.accepted + two.forward.fiber.accepted);
  assert.deepEqual(
    one.fiberCores.map(c => c.object),
    [3],
  );
  const edited = patchDesign(design, [{target: 'fiber', op: 'setCore', id: 4, na: 0.22}]);
  assert.deepEqual(
    describeDesign(edited).fibers[0].cores.map(c => c.na),
    [0.5, 0.22],
  );
  assert.throws(
    () => patchDesign(design, [{target: 'fiber', op: 'setCore', id: 4, diameterUm: 1000}]),
    /overlaps/,
  );
  assert.ok(
    Math.abs(both.forward.detected - both.adjoint.detected) <
      5 * Math.hypot(both.forward.standardError, both.adjoint.standardError),
  );
  assert.equal(both.pumpNm, 785);
  const check = await wb.execute({
    operation: 'verify',
    design,
    objective: {metric: 'ramanSignal', source: 1, detectors: [3, 4], grid: 24},
    options: {rays: 20000, seed: 42},
    verify: {seeds: 2, rayMultiplier: 1},
  });
  assert.equal(check.samples[0].value, both.adjoint.target);
  // One sums by depth, the other by line.
  near(check.samples[0].value, both.adjoint.detected);
  assert.deepEqual(check.samples[0].detector.objects, [3, 4]);
  assert.ok(
    (
      await wb.execute({operation: 'trace', design, options: {sources: [{object: 1, rays: 512}]}})
    ).warnings.some(w => w.includes('excludes the Raman sample')),
  );
});

native('Tilted off-axis excitation conserves track length across graded lateral cells', async t => {
  const wb = session(t);
  const design = patchDesign(probe(), [
    {target: 'object', id: 1, parameters: {6: 0.001, 7: 0.001, 8: 0, 9: 0}},
    {
      target: 'raman',
      preset: 'custom',
      sample: {
        origin: [2, 0, 1],
        normal: [0.6, 0, 0.8],
        width: 12,
        layers: [{...catalog().ramanSamples.custom.layers[0], n: 1, thickness: 2}],
      },
    },
  ]);
  const r = await run(wb, design, {rays: 2000, grid: 17});
  const {nx, width, xEdges, zEdges} = r.grid;
  assert.equal(xEdges.length, nx + 1);
  assert.equal(xEdges[0], -width / 2);
  assert.equal(xEdges.at(-1), width / 2);
  assert.ok(xEdges[1] - xEdges[0] > xEdges[9] - xEdges[8]);
  const track = (r.inputPower * 2) / 0.8;
  for (const s of [r.adjoint, r.forward]) {
    near(s.generated, track * (1 - (785 * 1000) / 1e7));
    const integral = sum(
      s.maps.excitation.map((value, i) => {
        const x = i % nx,
          z = Math.floor(i / nx);
        return value * (xEdges[x + 1] - xEdges[x]) * width * (zEdges[z + 1] - zEdges[z]);
      }),
    );
    near(integral, track);
    assert.ok(s.maps.excitation.every((value, i) => value === 0 || xEdges[i % nx] < -2.49));
  }
});

const dichroicExample = () =>
  importDesign(readFileSync(new URL('../examples/raman-dichroic.optics.json', import.meta.url), 'utf8'));

test('The portable dichroic project matches its preset and preserves core edits and alignment', () => {
  const d = dichroicExample(),
    preset = createDesign({preset: 'raman-dichroic'});
  // Each new bundle has a fresh component UUID. Its core and object IDs are stable.
  preset.nscComponents[0].id = d.nscComponents[0].id;
  assert.deepEqual(preset, d);
  const c = {target: 'fiber', op: 'setCore', id: 6};
  const trial = patchDesign(d, [{...c, diameterUm: 400, na: 0.3}]);
  const described = describeDesign(importDesign(exportDesign(trial)));
  assert.equal(described.fibers[0].cores[0].diameterUm, 400);
  assert.equal(described.fibers[0].cores[0].na, 0.3);
  assert.deepEqual(described.objects[4].position, [0, -0.331, -29.2, 0, 0, 0]);
  assert.equal(described.objects[5].reference, 5);
  assert.equal(described.objects[5].parameters[0].value, 0.2);
  assert.deepEqual(trial.raman, d.raman);
  assert.deepEqual(trial.dependencies, d.dependencies);
  assert.deepEqual(patchDesign(trial, [{...c, diameterUm: 600, na: 0.22}]), d);
  for (const edit of [{id: 5, na: 0.22}, {diameterUm: -1}, {na: 1.6}, {na: -0.1}, {role: 'inactive'}, {}])
    assert.throws(() => patchDesign(d, [{...c, ...edit}]));
  for (const [name, axis] of [
    ['y', 1],
    ['z', 2],
  ]) {
    const sweep = JSON.parse(
      readFileSync(new URL('../examples/sweep-raman-fiber-' + name + '.json', import.meta.url)),
    );
    assert.equal(sweep.variable.property, 'position.' + axis);
    assert.equal(sweep.variable.id, 5);
    assert.equal(sweep.objective.detector, 6);
    assert.ok(sweep.values.includes(described.objects[4].position[axis]));
  }
});

native('Dichroic pump and Stokes paths share the objective and terminate inside the core and NA', async t => {
  const wb = session(t),
    d = dichroicExample();
  const audit = await wb.execute({operation: 'inspect', design: d});
  assert.deepEqual(audit.issues, []);
  assert.deepEqual(audit.boxOverlaps, []);
  const r = await run(wb, d, {rays: 20000, grid: 32, paths: true, seed: 42});
  assert.deepEqual(r.fiberCores, [{object: 6, na: 0.22, diameterUm: 600, coreIndex: 1.457}]);
  const a = r.adjoint,
    f = r.forward;
  assert.ok(a.efficiency > 0.0005 && a.efficiency < 0.0007);
  assert.ok(a.efficiencyStandardError > 0 && a.efficiencyStandardError < f.efficiencyStandardError);
  assert.ok(
    Math.abs(a.efficiency - f.efficiency) <
      5 * Math.hypot(a.efficiencyStandardError, f.efficiencyStandardError),
  );
  assert.equal(a.fiber, undefined);
  assert.ok(f.fiber.couplingStandardError > 0);
  assert.ok(f.fiber.frontHits > f.acceptedPackets);
  for (const m of [f, ...f.peaks]) {
    const b = m.fiber;
    near(m.detected, b.accepted);
    near(b.frontIncident, b.facetReflection + b.outsideNaTransmission + b.accepted);
    near(b.coupling, m.detected / b.frontIncident);
    assert.ok(b.coupling > 0 && b.coupling < 1);
    assert.ok(m.efficiencyStandardError > 0);
  }
  for (const key of ['frontHits', 'frontIncident', 'facetReflection', 'outsideNaTransmission', 'accepted'])
    near(f.fiber[key], sum(f.peaks.map(p => p.fiber[key])));
  const [pump, stokes] = f.paths;
  assert.equal(pump.type, 'pump');
  assert.equal(stokes.type, 'stokes');
  assert.ok(stokes.wavelength > pump.wavelength);
  const [start, mirror, front, back, surface] = pump.points;
  near(start[1], 20);
  near(mirror[1], -mirror[2]);
  near(mirror[1], front[1]);
  assert.ok(front[2] >= 12 && front[2] < 13 && back[2] > 15 && back[2] <= 16);
  near(surface[2], 34.9);
  assert.deepEqual(pump.points.at(-1), stokes.points[0]);
  assert.ok(stokes.points[0][2] >= 34.9 && stokes.points[0][2] <= 38.2);
  const [exit, ob, of, plate, substrate, c1, c2, core] = stokes.points.slice(-8);
  near(exit[2], 34.9);
  assert.ok(ob[2] > 15 && ob[2] <= 16 && of[2] >= 12 && of[2] < 13);
  near(plate[1], -plate[2]);
  near(substrate[1] + substrate[2], -Math.SQRT2);
  assert.ok(c1[2] <= -10 && c1[2] > -11 && c2[2] < -12.8 && c2[2] >= -13.8);
  near(core[2], -29.2);
  assert.ok(Math.hypot(core[0], core[1] + 0.331) <= 0.3);
  const delta = core.map((x, i) => x - c2[i]);
  assert.ok(Math.hypot(delta[0], delta[1]) / Math.hypot(...delta) <= 0.22);
});

native('Dichroic bands independently control excitation, Raman transmission and pump leakage', async t => {
  const wb = session(t),
    d = dichroicExample();
  const options = {rays: 12000, grid: 24, seed: 42, maps: false};
  const withBand = (row, replacement) => {
    const copy = structuredClone(d);
    const file = copy.dependencies.find(f => f.name === 'RAMAN-LP.DAT');
    assert.ok(file.text.includes(row));
    file.text = file.text.replaceAll(row, replacement);
    return run(wb, copy, options);
  };
  const base = await run(wb, d, options);
  const pump = '0.99 0.99 0.01 0.01';
  const off = await withBand(pump, '0 0 0 0');
  const stop = await withBand('0.02 0.02 0.98 0.98', '0 0 0 0');
  const reject = await withBand(pump, '1 1 0 0');
  for (const k of ['adjoint', 'forward']) {
    assert.ok(base[k].detected > 0 && base[k].elasticPower > 0);
    assert.equal(off[k].generated, 0);
    assert.equal(off[k].efficiency, null);
    assert.equal(off[k].efficiencyStandardError, null);
    assert.equal(stop[k].generated, base[k].generated);
    assert.equal(stop[k].detected, 0);
    assert.equal(stop[k].elasticPower, base[k].elasticPower);
    assert.equal(reject[k].elasticPower, 0);
    assert.ok(reject[k].detected > 0);
  }
  assert.equal(stop.forward.fiber.coupling, null);
  assert.equal(stop.forward.fiber.couplingStandardError, null);
  const trial = edits => run(wb, patchDesign(d, edits), {...options, method: 'adjoint'});
  const decentered = await trial([{target: 'object', id: 5, position: [0, 0.269, -29.2, 0, 0, 0]}]);
  const wider = await trial([{target: 'fiber', op: 'setCore', id: 6, na: 0.3}]);
  near(decentered.adjoint.generated, base.adjoint.generated);
  near(wider.adjoint.generated, base.adjoint.generated);
  assert.ok(decentered.adjoint.detected < base.adjoint.detected * 0.5);
  assert.ok(wider.adjoint.detected > base.adjoint.detected * 1.25);
});

const edgeExample = () =>
  importDesign(readFileSync(new URL('../examples/raman-edge.optics.json', import.meta.url), 'utf8'));

test('The edge preset keeps the same fiber and stores the filter curves, glass and rim in the portable file', () => {
  const d = edgeExample(),
    preset = createDesign({preset: 'raman-edge'});
  preset.nscComponents[0].id = d.nscComponents[0].id;
  assert.deepEqual(preset, d);
  const a = describeDesign(d),
    b = describeDesign(dichroicExample());
  assert.deepEqual(a.objects.slice(0, 6), b.objects);
  assert.deepEqual(a.raman, b.raman);
  const filter = a.objects.at(-1);
  assert.equal(filter.id, 7);
  assert.equal(filter.material, 'F_SILICA');
  assert.deepEqual(
    filter.coatings.map(c => c.name),
    ['BLACK_RIM', 'IDEAL_AR', 'EDGE785'],
  );
  const q = prepareRaman(d, {glass: true}).raman;
  const setup = describeDesign(d).ramanSetup;
  assert.deepEqual(setup.detectors[0].fiber, {role: 'collector', diameterUm: 600, na: 0.22});
  assert.deepEqual(
    setup.glassObjects.map(o => o.object),
    q.glass.map(o => o.object),
  );
  assert.equal(q.waves.length, 9);
  assert.deepEqual(
    q.glass.map(v => v.object),
    [2, 3, 4, 7],
  );
  assert.deepEqual(
    q.glass[0].peaks.filter(p => p.referenceBand).map(p => p.shift),
    [501, 632, 1080],
  );
  assert.deepEqual(
    q.glass[3].peaks.filter(p => p.referenceBand).map(p => p.shift),
    [440],
  );
  assert.equal(
    prepareRaman(d, {glass: [{object: 2, peaks: [{shift: 1003, coefficient: 1e-8}]}]}).raman.waves.length,
    5,
  );
  for (const glass of [
    null,
    1,
    [],
    {},
    [{object: 6, peaks: [{shift: 20}]}],
    [{object: 2, peaks: []}],
    [{object: 2, peaks: [{shift: -4}]}],
    [{object: 2, peaks: [{shift: 1000, coefficient: -1}]}],
    [{object: 3, peaks: [{shift: 100}, {shift: 100}]}],
    [
      {object: 3, peaks: [{shift: 100}]},
      {object: 3, peaks: [{shift: 200}]},
    ],
    [{object: 3, peaks: Array.from({length: 32}, (_, i) => ({shift: i + 100}))}],
  ])
    assert.throws(() => prepareRaman(d, {glass}), /Raman/);
  assert.throws(() => prepareRaman(d, {method: 'forward', glass: true}), /adjoint/);
});

native(
  'A paired edge run resolves pump leakage, per-line insertion loss and internal glass generation',
  async t => {
    const wb = session(t),
      d = edgeExample(),
      snapshot = structuredClone(d);
    const audit = await wb.execute({operation: 'inspect', design: d});
    assert.deepEqual(audit.issues, []);
    assert.deepEqual(audit.boxOverlaps, []);
    const options = {rays: 30000, grid: 32, paths: true, seed: 73, maps: false};
    const r = await run(wb, d, {...options, glass: true, compareWithout: 7});
    const noGlass = await run(wb, d, options);
    const original = await run(wb, dichroicExample(), options);
    assert.deepEqual(d, snapshot);
    assert.equal(noGlass.glass, undefined);
    assert.equal(noGlass.insertion, undefined);
    assert.equal(r.insertion.object, 7);
    for (const mode of ['adjoint', 'forward']) {
      const a = r[mode],
        b = r.insertion[mode];
      assert.equal(a.truncated, 0);
      assert.ok(a.pumpSplits > 0);
      assert.equal(a.omissions, undefined);
      assert.equal(b.laserBeforeW, original[mode].elasticPower);
      assert.equal(b.ramanBefore, original[mode].detected);
      assert.equal(b.laserAfterW, a.elasticPower);
      assert.equal(a.elasticPower, noGlass[mode].elasticPower);
      assert.deepEqual(a.peaks, noGlass[mode].peaks);
      assert.deepEqual(a.paths, noGlass[mode].paths);
      assert.equal(a.laserIncidence.bypass, 0);
      near(a.laserIncidence.viaOptic, a.elasticPower);
      assert.ok(a.laserIncidence.p95Deg > 0 && a.laserIncidence.p95Deg < 5);
      assert.ok(b.rejectionDb > 59.7 && b.rejectionDb < 60.3);
      assert.ok(b.rejectionDbSE > 0 && b.rejectionDbSE < 0.15);
      assert.ok(b.laserAfterW > 8e-12 && b.laserAfterW < 2e-11);
      near(b.ramanLoss, 1 - a.detected / original[mode].detected);
      assert.ok(b.ramanLossSE > 0);
      near(b.rejectionDb, 10 * Math.log10(b.laserBeforeW / b.laserAfterW));
    }
    assert.ok(r.insertion.adjoint.ramanLoss > 0.04 && r.insertion.adjoint.ramanLoss < 0.08);
    assert.ok(r.insertion.adjoint.peaks.every(p => p.loss > 0.025 && p.loss < 0.09 && p.lossSE > 0));
    near(r.forward.stokesIncidence.viaOptic + r.forward.stokesIncidence.bypass, r.forward.detected);
    const stokes = r.forward.paths.find(p => p.type === 'stokes');
    const [entry, exit, coupler] = stokes.points.slice(-5);
    near(entry[2], -7.9);
    near(exit[2], -9.4);
    assert.ok(coupler[2] <= -10);
    const [objective, dichroic, coupling, edge] = r.glass.optics;
    assert.equal(r.glass.responseUnit, 'W·mm');
    assert.ok(objective.pumpTrackWmm > 0.18 && objective.pumpTrackWmm < 0.23);
    assert.ok(edge.pumpTrackWmm > 0);
    assert.ok(
      objective.peaks.every(
        p => p.detectedW === undefined && p.efficiency > 0 && p.standardErrorPerCoefficient > 0,
      ),
    );
    const line = v => v.peaks.find(p => p.shift === 1080).detectedPerCoefficient;
    assert.ok(line(objective) > 100 * line(dichroic));
    const control = r.insertion.controlGlass.optics;
    assert.ok(line(objective) / line(control[0]) > 0.9 && line(objective) / line(control[0]) < 0.98);
    assert.ok(line(coupling) / line(control[2]) < 2e-6);
    assert.ok(line(coupling) > 0);
    assert.equal(r.adjoint.peaks.length, 4);
    assert.equal(r.forward.peaks.length, 4);
    const airEdits = JSON.parse(
      readFileSync(new URL('../examples/raman-air-blank-edits.json', import.meta.url)),
    );
    const blank = patchDesign(d, airEdits);
    const air = await run(wb, blank, {...options, glass: true, method: 'adjoint', paths: false});
    assert.equal(air.adjoint.detected, 0);
    assert.equal(air.adjoint.generated, 0);
    const fraction = line(air.glass.optics[0]) / line(objective);
    assert.ok(fraction > 0.82 && fraction < 1);
    await assert.rejects(run(wb, d, {compareWithout: 6}), /standalone/);
  },
);

native(
  'An opaque edge blocks the pump without erasing upstream glass Raman or the sample signal',
  async t => {
    const wb = session(t),
      d = edgeExample();
    const file = d.dependencies.find(f => f.name === 'RAMAN-LP.DAT');
    file.text = file.text.replaceAll('0.999999 0.999999 0.000001 0.000001', '1 1 0 0');
    const response = await run(wb, d, {
      method: 'adjoint',
      rays: 20000,
      grid: 24,
      seed: 73,
      maps: false,
      compareWithout: 7,
      glass: [
        {object: 2, peaks: [{shift: 1080, coefficient: 1e-8}]},
        {object: 4, peaks: [{shift: 1080, coefficient: 1e-8}]},
        {object: 7, peaks: [{shift: 440, coefficient: 1e-8}]},
      ],
    });
    assert.equal(response.adjoint.elasticPower, 0);
    assert.equal(response.insertion.adjoint.rejectionDb, null);
    assert.equal(response.insertion.adjoint.rejectionDbSE, null);
    assert.equal(response.adjoint.laserIncidence.meanDeg, null);
    assert.ok(response.adjoint.detected > 0);
    const [lens, coupler, filter] = response.glass.optics;
    assert.ok(lens.peaks[0].detectedW > 0);
    near(lens.peaks[0].detectedW, lens.peaks[0].detectedPerCoefficient * 1e-8);
    assert.ok(response.insertion.controlGlass.optics[1].peaks[0].detectedW > 0);
    for (const v of [coupler, filter]) {
      assert.equal(v.pumpTrackWmm, 0);
      assert.equal(v.peaks[0].detectedW, 0);
      assert.equal(v.peaks[0].standardErrorW, null);
      assert.equal(v.peaks[0].efficiency, null);
    }
  },
);

test('The fused silica preset preserves the filtered probe except for the objective and fibre focus', async () => {
  const {probes, settings} = await import('../examples/compare-raman-objectives.mjs');
  const d = probes.silicaThin,
    preset = createDesign({preset: 'raman-silica'});
  preset.nscComponents[0].id = d.nscComponents[0].id;
  assert.deepEqual(preset, d);
  assert.deepEqual(importDesign(exportDesign(d)), d);
  assert.ok(catalog().presets.includes('raman-silica'));
  assert.equal(createDesign({preset: 'raman-silica', name: 'Probe A'}).name, 'Probe A');
  const a = describeDesign(d),
    b = describeDesign(probes.original);
  const fixed = desc => desc.objects.filter(o => ![2, 5].includes(o.id));
  assert.deepEqual(fixed(a), fixed(b));
  assert.deepEqual(a.raman, b.raman);
  assert.deepEqual(a.objects[1].coatings, b.objects[1].coatings);
  assert.deepEqual(a.objects[1].position, [0, 0, 15.423, 0, 0, 0]);
  assert.deepEqual(a.objects[4].position, [0, -0.331, -28.75, 0, 0, 0]);
  assert.equal(a.objects[1].material, 'F_SILICA');
  assert.deepEqual(
    a.objects[1].parameters.slice(0, 9).map(p => Number(p.value)),
    [16.09, 0, 4.05, 4.05, 2.6, -16.09, 0, 4.05, 4.05],
  );
  const configuration = design => prepareRaman(design, settings(73)).raman;
  const q = configuration(d);
  assert.deepEqual(q.waves, configuration(probes.original).waves);
  assert.deepEqual(
    q.glass[0].peaks.filter(p => p.referenceBand).map(p => p.shift),
    [440],
  );
  assert.ok(q.glass[0].peaks.some(p => p.shift === 1080 && p.coefficient === undefined));
});

native(
  'Refocused thin silica increases sample collection and reduces objective response per unit conversion',
  async t => {
    const {probes, settings, summarize, pumpSpot} = await import('../examples/compare-raman-objectives.mjs');
    const wb = session(t);
    const original = await pumpSpot(wb, probes.original, 0.25, 20000);
    const thin = await pumpSpot(wb, probes.silicaThin, 0.25, 20000);
    assert.ok(thin.rmsInPixels > 10 && thin.rmsRadiusUm < original.rmsRadiusUm);
    assert.ok(thin.powerW > 0.048 && thin.powerW >= original.powerW * 0.999);
    const options = {...settings(71, true), grid: 32, rays: 12000};
    const runs = {};
    for (const [key, design] of Object.entries(probes)) runs[key] = [await run(wb, design, options)];
    const result = summarize(runs).probes;
    const bg = probe => probe.objectiveBands.find(p => p.shift === 1080);
    assert.ok(
      result.silicaRefocused.adjoint.collectedFraction.mean >
        result.silicaUnfocused.adjoint.collectedFraction.mean,
    );
    assert.ok(result.silicaThin.adjoint.vsOriginal.ratio > 1.08);
    assert.ok(bg(result.silicaThin).vsOriginal.ratio < 0.75);
    assert.ok(bg(result.silicaRefocused).vsOriginal.ratio > 1);
    near(bg(result.silicaThin).breakEvenConversionRatio * bg(result.silicaThin).vsOriginal.ratio, 1);
    assert.equal(bg(result.silicaThin).vsOriginal.pairedStandardError, null);
    assert.ok(result.silicaThin.adjoint.laserW.mean < 2e-11);
  },
);
