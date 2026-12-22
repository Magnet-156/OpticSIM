// Regression tests for the sequential-physics defects found in the December
// 2026 bug hunt (bug-hunt-2026-12/sequential.md). Each test is the hunter's
// reproducing case, checked against the reference the report states.
import test from 'node:test';
import assert from 'node:assert/strict';
import {Workbench} from '../headless/api.mjs';
import {createDesign} from '../headless/design.mjs';
import {perturbElement} from '../headless/perturb.mjs';

const D = 0.5875618;
const near = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b}`);
const surf = (id, extra) => ({
  id,
  type: 'STANDARD',
  comment: '',
  radius: 0,
  thickness: 10,
  material: 'AIR',
  semiDiameter: 12.5,
  conic: 0,
  params: Array(8).fill(0),
  stop: false,
  aperture: {type: 'none', min: 0, max: 12.5, x: 12.5, y: 12.5},
  raw: [],
  ...extra,
});
const design = (surfaces, extra = {}) => ({
  format: 'optical-workbench',
  version: 1,
  name: 'hunt',
  units: 'MM',
  aperture: {type: 'EPD', value: 10},
  fieldType: 0,
  fields: [{x: 0, y: 0, weight: 1}],
  wavelengths: [{value: D, weight: 1}],
  primary: 0,
  aiming: 'paraxial',
  surfaces,
  glasses: [],
  issues: [],
  catalogs: ['SCHOTT'],
  header: [],
  ...extra,
});
const object = () => surf('object', {thickness: 'Infinity'});
const image = () => surf('image', {thickness: 0});
/** Biconvex N-BK7 singlet (R = +-50, t = 5), stop on the first surface. */
const singlet = (gap, extra = {}, glass = 'N-BK7') =>
  design(
    [
      object(),
      surf('s1', {radius: 50, thickness: 5, material: glass, stop: true}),
      surf('s2', {radius: -50, thickness: gap}),
      image(),
    ],
    extra,
  );
/** Plano-convex singlet with the stop 15 mm behind it and the image near focus. */
const rearStop = (aiming, extra = {}) =>
  design(
    [
      object(),
      surf('s1', {radius: 40, thickness: 5, material: 'N-BK7'}),
      surf('s2', {thickness: 15}),
      surf('stop', {thickness: 60, stop: true}),
      image(),
    ],
    {
      aperture: {type: 'EPD', value: 8},
      aiming,
      fields: [
        {x: 0, y: 0, weight: 1},
        {x: 0, y: 10, weight: 1},
      ],
      ...extra,
    },
  );
const workbench = () => new Workbench({pythonWorkers: 1});

test('finding 1: robust aiming keeps every ray of a rear-stop lens with the image near focus', async () => {
  const wb = workbench();
  try {
    const run = aiming =>
      wb.execute({operation: 'trace', design: rearStop(aiming), options: {rings: 8, fields: 'all'}});
    const paraxial = await run('paraxial'),
      robust = await run('robust');
    for (const [i, field] of robust.fields.entries()) {
      assert.equal(field.metrics.launched, 217);
      assert.equal(field.metrics.lost, 0, `field ${i}: robust aiming lost ${field.metrics.lost} rays`);
      // The two aiming modes sample slightly different pupils; the spots agree within 3 %.
      const reference = paraxial.fields[i].metrics.rms;
      near(field.metrics.rms, reference, 0.03 * reference, `field ${i} RMS against paraxial aiming`);
    }
    near(paraxial.fields[0].metrics.rms, 0.04137, 2e-5, 'paraxial reference, on axis');
    assert.deepEqual(robust.warnings, []);
    // The on-axis wavefront error was 1e-11 waves from the seven surviving rays; it is 0.654.
    const wave = aiming =>
      wb.execute({operation: 'wavefront', design: rearStop(aiming), options: {fields: [0]}});
    const [wp, wr] = [await wave('paraxial'), await wave('robust')];
    assert.equal(wr.fields[0].lost, 0);
    near(wr.fields[0].wavefrontRms, wp.fields[0].wavefrontRms, 0.01 * wp.fields[0].wavefrontRms, 'wavefront');
    assert.ok(wr.fields[0].wavefrontRms > 0.5, `on-axis wavefront ${wr.fields[0].wavefrontRms}`);
  } finally {
    await wb.close();
  }
});

test('finding 1: rays that cannot be aimed at the stop are reported, not passed off as vignetting', async () => {
  const wb = workbench();
  try {
    // A hemisphere-like front lens (R = 5, t = 5) just ahead of the stop: under robust
    // aiming 48 of the 217 stop points get no launch ray. Before, they were only "lost".
    const steep = aiming =>
      design(
        [
          object(),
          surf('s1', {radius: 5, thickness: 5, material: 'N-BK7'}),
          surf('s2', {thickness: 0.2}),
          surf('stop', {thickness: 20, stop: true}),
          image(),
        ],
        {aperture: {type: 'EPD', value: 9.8}, aiming},
      );
    const robust = await wb.execute({operation: 'trace', design: steep('robust'), options: {rings: 8}});
    assert.ok(robust.metrics.lost > 0, 'the case loses rays');
    const reported = robust.warnings
      .map(w => /aiming did not converge for (\d+) of 217 pupil rays/.exec(w))
      .find(Boolean);
    assert.ok(reported, JSON.stringify(robust.warnings));
    assert.equal(Number(reported[1]), robust.metrics.lost);
    assert.match(reported.input, /not aperture vignetting/);
    // Paraxial aiming has no solver: no aiming message.
    const paraxial = await wb.execute({operation: 'trace', design: steep('paraxial'), options: {rings: 8}});
    assert.ok(!paraxial.warnings.some(w => /aiming/.test(w)), JSON.stringify(paraxial.warnings));
  } finally {
    await wb.close();
  }
});

test('finding 2: off-axis wavefront error under robust aiming uses the real launch points', async () => {
  const wb = workbench();
  try {
    // Hunter's table: robust aiming with the exact plane-wave phase at the real start points.
    const expected = {2: 1.1837, 5: 0.8329, 10: 4.0146};
    for (const angle of [2, 5, 10]) {
      const run = async aiming =>
        (
          await wb.execute({
            operation: 'wavefront',
            design: singlet(46.6333, {
              aiming,
              fields: [
                {x: 0, y: 0, weight: 1},
                {x: 0, y: angle, weight: 1},
              ],
            }),
            options: {fields: [1], rings: 12, arms: 24},
          })
        ).fields[0];
      const [paraxial, robust] = [await run('paraxial'), await run('robust')];
      assert.equal(robust.lost, 0);
      near(robust.wavefrontRms, expected[angle], 5e-4, `${angle} deg, exact launch phase`);
      near(
        robust.wavefrontRms,
        paraxial.wavefrontRms,
        0.015 * paraxial.wavefrontRms,
        `${angle} deg, robust against paraxial aiming`,
      );
    }
    // The wavefront objective and MTF follow the same path.
    const off = aiming =>
      singlet(47, {
        aiming,
        aperture: {type: 'EPD', value: 5},
        fields: [
          {x: 0, y: 0, weight: 1},
          {x: 0, y: 5, weight: 1},
        ],
      });
    const merit = async aiming =>
      (
        await wb.engine.request({
          action: 'merit',
          design: off(aiming),
          options: {rings: 8, arms: 16, fields: [1], pupilSampling: 'gaussian', metric: 'wavefront'},
        })
      ).fields[0].metrics.wavefrontRms;
    const [mp, mr] = [await merit('paraxial'), await merit('robust')];
    near(mr, mp, 0.015 * mp, 'wavefront metric, robust against paraxial');
    const mtf = async aiming =>
      (
        await wb.execute({
          operation: 'mtf',
          design: off(aiming),
          options: {fields: [1], frequencies: [10, 20, 40, 80]},
        })
      ).fields[0];
    const [tp, tr] = [await mtf('paraxial'), await mtf('robust')];
    for (const key of ['tangential', 'sagittal'])
      tp[key].forEach((value, i) =>
        near(tr[key][i], value, 0.02, `MTF ${key} ${i}, robust against paraxial`),
      );
  } finally {
    await wb.close();
  }
});

test('finding 3: wavefront, MTF and the wavefront objective refuse a folded system; element tilts still work', async () => {
  const wb = workbench();
  try {
    const cb = (id, thickness) =>
      surf(id, {type: 'COORDBRK', thickness, params: [0, 0, 45, 0, 0, 0, 0, 0], semiDiameter: 0});
    const unfolded = singlet(47.2);
    const folded = design([
      object(),
      surf('s1', {radius: 50, thickness: 5, material: 'N-BK7', stop: true}),
      surf('s2', {radius: -50, thickness: 20}),
      cb('c1', 0),
      surf('m', {thickness: 0, material: 'MIRROR'}),
      cb('c2', -27.2),
      image(),
    ]);
    const spot = async d =>
      (await wb.execute({operation: 'trace', design: d, options: {rings: 6, pupilSampling: 'gaussian'}}))
        .metrics.rms;
    near(await spot(folded), await spot(unfolded), 1e-9, 'a flat fold mirror leaves the spot unchanged');
    await assert.rejects(wb.execute({operation: 'wavefront', design: folded}), /folded/);
    await assert.rejects(
      wb.execute({operation: 'mtf', design: folded, options: {frequencies: [20]}}),
      /folded/,
    );
    await assert.rejects(
      wb.engine.request({
        action: 'merit',
        design: folded,
        options: {rings: 6, arms: 12, fields: [0], pupilSampling: 'gaussian', metric: 'wavefront'},
      }),
      /folded/,
    );
    // The coordinate-break pairs of an element tilt restore the axis: still analysed.
    const nominal = (await wb.execute({operation: 'wavefront', design: unfolded})).fields[0].wavefrontRms;
    near(nominal, 0.2995, 5e-4, 'unfolded reference');
    const tilted = perturbElement(unfolded, {from: 's1', to: 's2'}, {tx: 0.05, dy: 0.02});
    const w = await wb.execute({operation: 'wavefront', design: tilted});
    near(w.fields[0].wavefrontRms, nominal, 0.05 * nominal, 'tilted element');
    const m = await wb.execute({operation: 'mtf', design: tilted, options: {frequencies: [20]}});
    assert.ok(m.fields[0].tangential[0] > 0.3 && m.fields[0].tangential[0] < 0.7);
  } finally {
    await wb.close();
  }
});

test('finding 4: MTF is tangential and sagittal relative to the field direction', async () => {
  const wb = workbench();
  try {
    const frequencies = [10, 20, 40, 80];
    const run = async (field, change = d => d) =>
      (
        await wb.execute({
          operation: 'mtf',
          design: change(singlet(47, {aperture: {type: 'EPD', value: 5}, fields: [{...field, weight: 1}]})),
          options: {frequencies},
        })
      ).fields[0];
    const y = await run({x: 0, y: 5});
    [0.8727, 0.715, 0.4808, 0.2314].forEach((v, i) =>
      near(y.tangential[i], v, 2e-4, `y field tangential ${i}`),
    );
    [0.896, 0.7516, 0.4612, 0.1916].forEach((v, i) => near(y.sagittal[i], v, 2e-4, `y field sagittal ${i}`));
    const x = await run({x: 5, y: 0});
    assert.deepEqual(x.tangential, y.tangential, 'x field: tangential');
    assert.deepEqual(x.sagittal, y.sagittal, 'x field: sagittal');
    assert.equal(x.x, 5);
    assert.equal(x.orientation, undefined);
    // The diagonal field (tan-combined angle 4.9935 degrees) is the same field rotated by 45 degrees.
    const diagonal = await run({x: 5 / Math.SQRT2, y: 5 / Math.SQRT2});
    for (const key of ['tangential', 'sagittal'])
      y[key].forEach((v, i) => near(diagonal[key][i], v, 0.004, `diagonal ${key} ${i}`));
    assert.ok(Math.abs(diagonal.tangential[3] - diagonal.sagittal[3]) > 0.03, 'the two curves differ');
    // Not rotationally symmetric (elliptical aperture): curves stay along image y and x, and say so.
    const elliptical = d => {
      d.surfaces[2].aperture = {type: 'elliptical', min: 0, max: 12, x: 12, y: 11};
      return d;
    };
    const ex = await run({x: 5, y: 0}, elliptical);
    near(ex.tangential[1], y.sagittal[1], 0.002, 'image-y curve of an x field');
    assert.match(ex.orientation, /image y/);
    assert.match(ex.orientation, /image x/);
    assert.equal((await run({x: 0, y: 5}, elliptical)).orientation, undefined);
  } finally {
    await wb.close();
  }
});

test('finding 5: a glass name resolves to the glass named or is refused, whatever the catalogue order', async () => {
  const wb = workbench();
  try {
    const trace = (glass, catalogs) =>
      wb.execute({operation: 'trace', design: singlet(46.6333, {catalogs}, glass), options: {rings: 4}});
    const reference = await trace('N-BK7', ['SCHOTT']);
    assert.deepEqual(reference.warnings, []);
    near(reference.metrics.efl, 49.213, 1e-4, 'N-BK7 focal length');
    for (const catalogs of [['SCHOTT'], ['OHARA', 'SCHOTT'], ['CDGM', 'HOYA', 'SCHOTT']]) {
      const r = await trace('BK7', catalogs);
      assert.equal(r.metrics.efl, reference.metrics.efl, `BK7 with ${catalogs}`);
      assert.ok(
        r.warnings.some(w => /BK7/.test(w) && /N-BK7/.test(w)),
        `alias warning with ${catalogs}: ${JSON.stringify(r.warnings)}`,
      );
    }
    const refused = /could not be resolved exactly/;
    await assert.rejects(trace('BK7', ['OHARA']), refused);
    for (const glass of ['SF11', 'SF5', 'SF10'])
      await assert.rejects(trace(glass, ['CDGM', 'HOYA', 'SCHOTT']), refused);
    for (const glass of ['BAF10', 'BAK1']) await assert.rejects(trace(glass, ['OHARA', 'SCHOTT']), refused);
    await assert.rejects(trace('BAF10', ['SCHOTT']), refused);
    // The glass named is still found in a later catalogue.
    const ohara = await trace('S-BSL7', ['SCHOTT', 'OHARA']);
    near(ohara.metrics.efl, 49.2573, 1e-4, 'S-BSL7 focal length');
    assert.deepEqual(ohara.warnings, []);
    const material = await wb.execute({
      operation: 'material',
      design: singlet(46.6333, {catalogs: ['OHARA', 'SCHOTT']}),
      name: 'BK7',
    });
    assert.equal(material.resolvedData, 'N-BK7');
    assert.match(material.warning, /N-BK7/);
  } finally {
    await wb.close();
  }
});

test('minor: a zero-weight wavelength outside the glass range does not block the trace; a weighted one names the range', async () => {
  const wb = workbench();
  try {
    const waves = weight => ({
      wavelengths: [
        {value: D, weight: 1},
        {value: 2.6, weight},
      ],
    });
    const options = {rings: 4};
    const reference = await wb.execute({operation: 'trace', design: singlet(46.6333), options});
    const unused = await wb.execute({operation: 'trace', design: singlet(46.6333, waves(0)), options});
    assert.equal(unused.metrics.rms, reference.metrics.rms);
    await assert.rejects(
      wb.execute({operation: 'trace', design: singlet(46.6333, waves(1)), options}),
      error => {
        assert.match(error.message, /N-BK7/);
        assert.match(error.message, /0\.3.*2\.5/, 'the catalogue range is named');
        assert.match(error.message, /2\.6/, 'the offending wavelength is named');
        assert.doesNotMatch(error.message, /Import its AGF/);
        return true;
      },
    );
  } finally {
    await wb.close();
  }
});

test('minor: imageFNO works with an odd number of mirrors', async () => {
  const wb = workbench();
  try {
    const mirror = (aperture, radius = -100) =>
      design(
        [object(), surf('m', {radius, conic: -1, material: 'MIRROR', thickness: -50, stop: true}), image()],
        {aperture},
      );
    const options = {rings: 6};
    const byDiameter = await wb.execute({
      operation: 'trace',
      design: mirror({type: 'EPD', value: 10}),
      options,
    });
    const byFNumber = await wb.execute({
      operation: 'trace',
      design: mirror({type: 'imageFNO', value: 5}),
      options,
    });
    near(byFNumber.metrics.efl, -50, 1e-9, 'engine focal length of the mirror');
    assert.equal(byFNumber.metrics.lost, 0);
    near(byFNumber.metrics.geometricRadius, byDiameter.metrics.geometricRadius, 1e-12, 'same f/5 beam');
    // f/5 means a 10 mm pupil: the marginal ray leaves the mirror at 10 mm diameter.
    const audit = await wb.execute({
      operation: 'validate',
      design: mirror({type: 'imageFNO', value: 5}),
      physics: true,
    });
    near(audit.inspection.entrancePupilDiameterMm, 10, 1e-9, 'entrance pupil');
    // A diverging mirror has no real image f-number: still refused.
    await assert.rejects(
      wb.execute({operation: 'trace', design: mirror({type: 'imageFNO', value: 5}, 100), options}),
      /invalid entrance pupil/,
    );
  } finally {
    await wb.close();
  }
});

test('minor: the diffraction PSF is cropped around its peak at full resolution', async () => {
  const wb = workbench();
  try {
    const mirror = createDesign({preset: 'mirror'});
    mirror.fields = [{x: 0, y: 0, weight: 1}];
    mirror.wavelengths = [{value: 0.55, weight: 1}];
    mirror.primary = 0;
    const airy = 1.22 * 0.55 * 5; // first dark ring of an f/5 pupil, micrometres
    for (const sampling of [64, 128]) {
      const r = await wb.execute({operation: 'diffraction', design: mirror, options: {sampling}});
      const n = r.psf.length,
        pitch = r.extentMicrons[0] / n;
      assert.equal(n, 128);
      assert.ok(
        pitch < airy / 3,
        `sampling ${sampling}: pixel ${pitch} um resolves the Airy core (${airy} um)`,
      );
      let peak = [0, 0];
      r.psf.forEach((row, i) => row.forEach((v, j) => (v > r.psf[peak[0]][peak[1]] ? (peak = [i, j]) : 0)));
      assert.ok(Math.abs(peak[0] - n / 2) <= 1 && Math.abs(peak[1] - n / 2) <= 1, `peak at ${peak}`);
      const row = r.psf[peak[0]].slice(peak[1]);
      let k = 1;
      while (k < row.length - 1 && row[k + 1] < row[k]) k++;
      near(k * pitch, airy, pitch, `sampling ${sampling}: first dark ring`);
      assert.ok(row[k] < 0.005, `dark ring depth ${row[k]}`);
    }
  } finally {
    await wb.close();
  }
});

test('finding 3: a two-mirror periscope is refused although its image frame is not rotated; a 0.2 degree mirror tilt is accepted', async () => {
  const wb = workbench();
  try {
    const cb = (id, tilt, thickness) =>
      surf(id, {type: 'COORDBRK', thickness, params: [0, 0, tilt, 0, 0, 0, 0, 0], semiDiameter: 0});
    // Two parallel 45 degree mirrors: 20 + 15 + 12.2 mm after the lens, the same 47.2 mm path,
    // leaving along the original direction, 15 mm to the side.
    const periscope = design([
      object(),
      surf('s1', {radius: 50, thickness: 5, material: 'N-BK7', stop: true}),
      surf('s2', {radius: -50, thickness: 20}),
      cb('c1', 45, 0),
      surf('m1', {thickness: 0, material: 'MIRROR'}),
      cb('c2', 45, -15),
      cb('c3', -45, 0),
      surf('m2', {thickness: 0, material: 'MIRROR'}),
      cb('c4', -45, 12.2),
      image(),
    ]);
    const spot = async d =>
      (await wb.execute({operation: 'trace', design: d, options: {rings: 6, pupilSampling: 'gaussian'}}))
        .metrics;
    const [folded, straight] = [await spot(periscope), await spot(singlet(47.2))];
    assert.equal(folded.lost, 0);
    near(folded.rms, straight.rms, 1e-9, 'two flat fold mirrors leave the spot unchanged');
    await assert.rejects(wb.execute({operation: 'wavefront', design: periscope}), /folded system.*m1/);
    await assert.rejects(
      wb.execute({operation: 'mtf', design: periscope, options: {frequencies: [20]}}),
      /folded system/,
    );
    await assert.rejects(
      wb.engine.request({
        action: 'merit',
        design: periscope,
        options: {rings: 6, arms: 12, fields: [0], pupilSampling: 'gaussian', metric: 'wavefront'},
      }),
      /folded system/,
    );
    // A tolerance tilt of a mirror element is far below the 5 degree fold limit.
    const mirror = createDesign({preset: 'mirror'});
    mirror.fields = [{x: 0, y: 0, weight: 1}];
    mirror.wavelengths = [{value: D, weight: 1}];
    mirror.primary = 0;
    const nominal = (await wb.execute({operation: 'wavefront', design: mirror})).fields[0].wavefrontRms;
    assert.ok(nominal < 1e-9, `perfect paraboloid ${nominal}`);
    const tilted = perturbElement(mirror, {from: 's1', to: 's1'}, {tx: 0.2});
    const w = (await wb.execute({operation: 'wavefront', design: tilted})).fields[0];
    assert.equal(w.lost, 0);
    // The tilt acts as a 0.2 degree field: third-order coma theta a / (16 N^2), RMS = W131 / (6 sqrt 2).
    const coma = (((0.2 * Math.PI) / 180) * 5) / (16 * 25) / (6 * Math.SQRT2) / (D * 1e-3);
    near(w.wavefrontRms, coma, 0.15 * coma, 'tilted paraboloid against third-order coma');
    const m = await wb.execute({operation: 'mtf', design: tilted, options: {frequencies: [20]}});
    assert.ok(m.fields[0].tangential[0] > 0 && m.fields[0].tangential[0] < 1);
  } finally {
    await wb.close();
  }
});
