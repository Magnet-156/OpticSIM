// Wavefront error, Strehl ratio and MTF, checked against an independent exact
// optical-path trace to the same reference sphere, analytic defocus and
// diffraction-limited results, and the least-squares consistency of the
// wavefront objective used by the optimiser.
import test from 'node:test';
import assert from 'node:assert/strict';
import {Workbench} from '../headless/api.mjs';
import {createDesign, patchDesign} from '../headless/design.mjs';
import {NBK7, sellmeier, gaussPupil, onAxisWavefront} from './helpers/reference-optics.mjs';

const D = 0.5875618;
const near = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b}`);
const mono = design => ({
  ...design,
  fields: [{x: 0, y: 0, weight: 1}],
  wavelengths: [{value: D, weight: 1}],
  primary: 0,
});
const wavefrontMerit = (wb, design, rings, arms, extra = {}) =>
  wb.engine.request({
    action: 'merit',
    design,
    options: {rings, arms, fields: [0], pupilSampling: 'gaussian', metric: 'wavefront', ...extra},
  });

test('RMS wavefront error matches an exact optical-path trace: defocused paraboloid and a refracting singlet', async () => {
  const wb = new Workbench();
  try {
    // f/5 paraboloid (R = -100, k = -1), stop on the mirror: the exit pupil is the mirror vertex.
    const mirror = mono(
      patchDesign(createDesign({preset: 'mirror'}), [{target: 'surface', id: 's1', thickness: -50.05}]),
    );
    const perfect = (await wavefrontMerit(wb, mono(createDesign({preset: 'mirror'})), 6, 12)).fields[0]
      .metrics;
    assert.ok(perfect.wavefrontRms < 1e-9, `perfect paraboloid: ${perfect.wavefrontRms}`);
    const engineMirror = (await wavefrontMerit(wb, mirror, 6, 12)).fields[0].metrics;
    const refMirror = onAxisWavefront({
      surfaces: [{z0: 0, c: -1 / 100, k: -1, mirror: true}],
      zImage: -50.05,
      zExitPupil: 0,
      pupilRadius: 5,
      wavelengthUm: D,
      pupil: gaussPupil(6, 12),
    });
    near(engineMirror.wavefrontRms, refMirror.rmsTiltRemoved, 1e-7, 'mirror RMS (centroid)');
    // Paraxial defocus: W020 = dz / (8 N^2); RMS = W020 / sqrt(12).
    near(
      engineMirror.wavefrontRms,
      0.05 / (8 * 25) / (D * 1e-3) / Math.sqrt(12),
      0.002,
      'paraxial defocus estimate',
    );
    // Biconvex N-BK7 singlet, stop on s1 (entrance pupil = s1, radius 5 mm).
    const singlet = mono(createDesign({preset: 'singlet'})),
      n = sellmeier(NBK7, D);
    const [t, gap] = [singlet.surfaces[1].thickness, singlet.surfaces[2].thickness];
    // Exit pupil: the stop imaged by s2 from inside the glass: 1/s' = n/(-t) + (1 - n) c2.
    const sPrime = 1 / (n / -t + (1 - n) * (-1 / 50));
    const ref = onAxisWavefront({
      surfaces: [
        {z0: 0, c: 1 / 50, k: 0, n},
        {z0: t, c: -1 / 50, k: 0, n: 1},
      ],
      zImage: t + gap,
      zExitPupil: t + sPrime,
      pupilRadius: 5,
      wavelengthUm: D,
      pupil: gaussPupil(8, 16),
    });
    for (const reference of ['centroid', 'chief']) {
      const m = (await wavefrontMerit(wb, singlet, 8, 16, {reference})).fields[0].metrics;
      near(
        m.wavefrontRms,
        reference === 'centroid' ? ref.rmsTiltRemoved : ref.rms,
        1e-6,
        `singlet RMS (${reference})`,
      );
    }
    assert.ok(ref.rms > 1, 'a strongly aberrated case (more than one wave RMS)');
  } finally {
    await wb.close();
  }
});

test('Strehl: pupil integral matches the reference and defocus theory; unresolvable values are withheld', async () => {
  const wb = new Workbench();
  try {
    const mirror = mono(
      patchDesign(createDesign({preset: 'mirror'}), [{target: 'surface', id: 's1', thickness: -50.05}]),
    );
    const analysis = await wb.execute({operation: 'wavefront', design: mirror});
    const row = analysis.fields[0].wavelengths[0];
    const ref = onAxisWavefront({
      surfaces: [{z0: 0, c: -1 / 100, k: -1, mirror: true}],
      zImage: -50.05,
      zExitPupil: 0,
      pupilRadius: 5,
      wavelengthUm: D,
      pupil: gaussPupil(24, 48),
    });
    near(row.strehl, ref.strehl, 1e-6, 'pupil-integral Strehl');
    // Pure defocus W = a rho^2: S = sinc^2(a) with a = W020 in waves.
    const a = 0.05 / (8 * 25) / (D * 1e-3),
      sinc = Math.sin(Math.PI * a) / (Math.PI * a);
    near(row.strehl, sinc * sinc, 0.01, 'defocus Strehl sinc^2');
    near(row.marechal, Math.exp(-((2 * Math.PI * row.rmsCentroid) ** 2)), 1e-12, 'Marechal estimate');
    // Denser sampling changes the Strehl by less than 1e-6 (converged).
    const dense = await wb.execute({operation: 'wavefront', design: mirror, options: {rings: 40, arms: 64}});
    near(dense.fields[0].wavelengths[0].strehl, row.strehl, 1e-6, 'Strehl converged');
    const doublet = await wb.execute({operation: 'wavefront', design: createDesign({preset: 'doublet'})});
    assert.ok(
      doublet.fields.every(f => f.wavefrontRms > 1 && f.strehl === null),
      'a 3-wave design gets no Strehl number',
    );
  } finally {
    await wb.close();
  }
});

test('FFT MTF of a perfect f/5 paraboloid follows the diffraction limit', async () => {
  const wb = new Workbench();
  try {
    const mirror = mono(createDesign({preset: 'mirror'}));
    const cutoff = 1 / (D * 1e-3 * 5),
      fractions = [0.1, 0.25, 0.5, 0.75, 0.9];
    const r = await wb.execute({
      operation: 'mtf',
      design: mirror,
      options: {frequencies: fractions.map(f => f * cutoff)},
    });
    const w = r.fields[0].wavelengths[0];
    near(w.workingFNumber, 5, 0.02, 'working f-number');
    near(w.cutoff, 1 / (D * 1e-3 * w.workingFNumber), 1e-9, 'cutoff');
    fractions.forEach((f, i) => {
      const nu = (f * cutoff) / w.cutoff,
        dl = (2 / Math.PI) * (Math.acos(nu) - nu * Math.sqrt(1 - nu * nu));
      near(w.diffractionLimit[i], dl, 1e-12, `analytic diffraction limit at ${f}`);
      near(r.fields[0].tangential[i], dl, 0.005, `tangential at ${f} cutoff`);
      near(r.fields[0].sagittal[i], dl, 0.005, `sagittal at ${f} cutoff`);
    });
    const defocused = await wb.execute({
      operation: 'mtf',
      design: patchDesign(mirror, [{target: 'surface', id: 's1', thickness: -50.05}]),
      options: {frequencies: [0.5 * cutoff]},
    });
    assert.ok(
      defocused.fields[0].tangential[0] < 0.6 * r.fields[0].tangential[2],
      'defocus lowers the mid-frequency MTF',
    );
    await assert.rejects(
      wb.execute({operation: 'mtf', design: mirror, options: {frequencies: []}}),
      /frequencies/,
    );
    await assert.rejects(
      wb.execute({
        operation: 'mtf',
        design: createDesign({preset: 'nsc-singlet'}),
        options: {frequencies: [10]},
      }),
      /sequential/,
    );
  } finally {
    await wb.close();
  }
});

test('the wavefront objective: residuals sum to the objective, DLS refocus converges to the minimum-wavefront focus', async () => {
  const wb = new Workbench();
  try {
    const doublet = createDesign({preset: 'doublet'});
    const merit = await wb.engine.request({
      action: 'merit',
      design: doublet,
      options: {
        rings: 6,
        arms: 12,
        fields: [0, 1],
        pupilSampling: 'gaussian',
        metric: 'wavefront',
        residuals: true,
      },
    });
    for (const row of merit.fields)
      near(
        row.metrics.residuals.reduce((s, r) => s + r * r, 0),
        row.metrics.wavefrontRms ** 2,
        1e-12,
        `field ${row.field} residuals`,
      );
    const r = await wb.execute({
      operation: 'optimize',
      design: doublet,
      algorithm: 'dls',
      maxEvaluations: 30,
      objective: {metric: 'wavefront', fields: 'all'},
      variables: [{target: 'surface', id: 's3', property: 'thickness', min: 44, max: 52}],
    });
    assert.equal(r.objective.unit, 'waves');
    assert.ok(r.best.value < 0.25 * r.baseline.value, `${r.baseline.value} -> ${r.best.value}`);
    // The optimum is stationary: small focus changes either side do not improve it.
    const focus = r.best.values[0];
    const sweep = await wb.execute({
      operation: 'sweep',
      design: doublet,
      objective: {metric: 'wavefront', fields: 'all'},
      variable: {target: 'surface', id: 's3', property: 'thickness', min: 44, max: 52},
      values: [focus - 0.02, focus, focus + 0.02],
    });
    assert.ok(
      sweep.results[1].value <= Math.min(sweep.results[0].value, sweep.results[2].value) + 1e-9,
      JSON.stringify(sweep.results.map(x => x.value)),
    );
    await assert.rejects(
      wb.execute({
        operation: 'optimize',
        design: doublet,
        objective: {metric: 'wavefront'},
        options: {pupilSampling: 'hexapolar'},
        variables: [{target: 'surface', id: 's3', property: 'thickness', min: 44, max: 52}],
      }),
      /Gaussian pupil/,
    );
    await assert.rejects(
      wb.execute({
        operation: 'optimize',
        design: doublet,
        objective: {metric: 'rms', reference: 'chief'},
        variables: [{target: 'surface', id: 's3', property: 'thickness', min: 44, max: 52}],
      }),
      /reference applies to the wavefront metric/,
    );
  } finally {
    await wb.close();
  }
});
