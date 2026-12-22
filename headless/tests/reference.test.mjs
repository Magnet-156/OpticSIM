// Independent analytic / reference checks of the numerical engines.
// The references in helpers/reference-optics.mjs do not use Optiland, the
// Python adapters or the compiled engine.
import test from 'node:test';
import assert from 'node:assert/strict';
import {Workbench} from '../headless/api.mjs';
import {createDesign, patchDesign, validateDesignInput} from '../headless/design.mjs';
import {
  NBK7,
  sellmeier,
  hexapolar,
  areaWeightedPupil,
  onAxisSpot,
  rmsAboutCentroid,
} from './helpers/reference-optics.mjs';

const near = (actual, expected, relative, label) =>
  assert.ok(
    Math.abs(actual - expected) <= relative * Math.abs(expected),
    `${label}: ${actual} vs ${expected} (relative tolerance ${relative})`,
  );
const FCd = [0.4861327, 0.5875618, 0.6562725];

test('N-BK7 refractive index equals the Schott Sellmeier formula', async () => {
  const wb = new Workbench();
  try {
    const result = await wb.execute({operation: 'material', name: 'N-BK7', wavelengths: [...FCd, 1.064]});
    for (const row of result.indices)
      assert.ok(Math.abs(row.n - sellmeier(NBK7, row.wavelength)) < 1e-12, `${row.wavelength} um`);
    near(result.indices[1].n, 1.5168, 1e-6, 'catalogue nd');
  } finally {
    await wb.close();
  }
});

test('singlet paraxial focal lengths match the thick-lens formula', async () => {
  const wb = new Workbench();
  try {
    const design = createDesign({preset: 'singlet'}); // R1=50, R2=-50, t=5 mm, N-BK7, primary d-line
    const n = sellmeier(NBK7, design.wavelengths[design.primary].value),
      R1 = 50,
      R2 = -50,
      t = 5;
    const power = (n - 1) * (1 / R1 - 1 / R2 + ((n - 1) * t) / (n * R1 * R2));
    const f = 1 / power,
      bfl = f * (1 - ((n - 1) * t) / (n * R1));
    const trace = await wb.execute({operation: 'trace', design, options: {rings: 4}});
    near(trace.metrics.efl, f, 1e-10, 'EFL');
    near(trace.metrics.bfl, bfl, 1e-10, 'BFL');
    near(trace.metrics.fno, f / 10, 1e-10, 'F-number for EPD 10 mm');
  } finally {
    await wb.close();
  }
});

test('sequential refraction: polychromatic on-axis RMS equals exact vector-Snell tracing', async () => {
  const wb = new Workbench();
  try {
    const design = createDesign({preset: 'singlet'});
    for (const rings of [3, 8, 16]) {
      const trace = await wb.execute({operation: 'trace', design, options: {rings}});
      const rows = FCd.flatMap(w =>
        onAxisSpot({
          surfaces: [
            {z0: 0, c: 1 / 50, k: 0, n: sellmeier(NBK7, w)},
            {z0: 5, c: -1 / 50, k: 0, n: 1},
          ],
          zImage: 5 + 46.6333,
          pupilRadius: 5,
          pupil: hexapolar(rings),
        }),
      );
      assert.equal(trace.metrics.launched, rows.length);
      near(trace.metrics.rms, rmsAboutCentroid(rows), 1e-10, `RMS at ${rings} rings`);
    }
  } finally {
    await wb.close();
  }
});

test('sequential reflection: spherical mirror aberration is exact and a paraboloid focuses perfectly', async () => {
  const wb = new Workbench();
  try {
    const paraboloid = createDesign({preset: 'mirror'}); // R=-100, conic -1, image at the focus (-50 mm)
    assert.equal(paraboloid.surfaces[1].conic, -1);
    const perfect = await wb.execute({operation: 'trace', design: paraboloid, options: {rings: 8}});
    assert.ok(perfect.metrics.rms < 1e-12, `paraboloid RMS ${perfect.metrics.rms}`);
    const sphere = patchDesign(paraboloid, [{target: 'surface', id: 's1', conic: 0}]);
    const trace = await wb.execute({operation: 'trace', design: sphere, options: {rings: 8}});
    const rows = onAxisSpot({
      surfaces: [{z0: 0, c: -1 / 100, k: 0, mirror: true}],
      zImage: -50,
      pupilRadius: 5,
      pupil: hexapolar(8),
    });
    near(trace.metrics.rms, rmsAboutCentroid(rows), 1e-10, 'spherical mirror RMS');
    near(
      trace.metrics.geometricRadius,
      Math.max(...rows.map(r => Math.hypot(r[0], r[1]))),
      1e-10,
      'marginal transverse aberration',
    );
    // Third-order estimate at the paraxial focus: h^3 / (2 R^2).
    near(trace.metrics.geometricRadius, 5 ** 3 / (2 * 100 ** 2), 0.02, 'third-order transverse aberration');
  } finally {
    await wb.close();
  }
});

test('design units: CM prescriptions (including even-asphere coefficients) give identical mm results', async () => {
  const wb = new Workbench();
  try {
    const mm = patchDesign(createDesign({preset: 'singlet'}), [
      {target: 'surface', id: 's1', type: 'EVENASPH', params: [0, -2e-6, 1e-9, 0, 0, 0, 0, 0]},
    ]);
    const cm = structuredClone(mm);
    cm.units = 'CM';
    cm.aperture.value /= 10;
    for (const s of cm.surfaces) {
      if (s.radius) s.radius /= 10;
      if (typeof s.thickness === 'number') s.thickness /= 10;
      s.semiDiameter /= 10;
      for (const key of ['min', 'max', 'x', 'y']) s.aperture[key] /= 10;
      // sag_cm(r_cm) = sag_mm(10 r_cm) / 10, so A_p(cm) = A_p(mm) * 10^(p-1).
      if (s.type === 'EVENASPH') s.params = s.params.map((a, j) => a * 10 ** (2 * (j + 1) - 1));
    }
    const a = await wb.execute({operation: 'trace', design: mm, options: {rings: 8, fields: 'all'}});
    const b = await wb.execute({
      operation: 'trace',
      design: validateDesignInput(cm),
      options: {rings: 8, fields: 'all'},
    });
    for (let i = 0; i < a.fields.length; i++) {
      near(b.fields[i].metrics.rms, a.fields[i].metrics.rms, 1e-9, `field ${i} RMS`);
      near(b.fields[i].metrics.efl, a.fields[i].metrics.efl, 1e-12, 'EFL (mm)');
    }
    assert.notEqual(
      a.fields[0].metrics.rms,
      (await wb.execute({operation: 'trace', design: createDesign({preset: 'singlet'}), options: {rings: 8}}))
        .metrics.rms,
      'the asphere must change the result',
    );
  } finally {
    await wb.close();
  }
});

function slabDesign() {
  return patchDesign(createDesign({preset: 'nsc-singlet'}), [
    {target: 'object', op: 'remove', id: 3},
    {target: 'object', op: 'remove', id: 2},
    {
      target: 'object',
      op: 'add',
      type: 'NSC_RBLK',
      position: [0, 0, 10, 0, 0, 0],
      material: 'N-BK7',
      parameters: {1: 5, 2: 5, 3: 10, 4: 5, 5: 5},
    },
    {
      target: 'object',
      op: 'add',
      type: 'NSC_DETE',
      position: [0, 0, 40, 0, 0, 0],
      parameters: {1: 5, 2: 5, 3: 64, 4: 64},
    },
  ]);
}

test('NSC Fresnel slab: incoherent multiple-reflection transmission, absorption and energy balance', async () => {
  const wb = new Workbench();
  try {
    const design = slabDesign(); // collimated 1 mm radius beam, 10 mm N-BK7 slab, normal incidence
    const audit = await wb.execute({operation: 'inspect', design, options: {rays: 1000}});
    assert.deepEqual(audit.issues, []);
    const {n, k, wavelength} = audit.materials.find(m => m.name === 'N-BK7').indices[0];
    near(n, sellmeier(NBK7, wavelength), 1e-12, 'NSC index');
    const R = ((n - 1) / (n + 1)) ** 2,
      tau = Math.exp((-4 * Math.PI * k * 10) / (wavelength * 1e-3));
    const expected = ((1 - R) ** 2 * tau) / (1 - R * R * tau * tau);
    const N = 200000,
      sigma = Math.sqrt((expected * (1 - expected)) / N);
    let sum = 0;
    for (const seed of [1, 2, 3]) {
      const trace = await wb.execute({operation: 'trace', design, options: {rays: N, seed}});
      const detector = trace.detectors[0];
      assert.ok(
        Math.abs(detector.power - expected) < 5 * sigma,
        `seed ${seed}: detected ${detector.power} vs analytic ${expected}`,
      );
      const m = trace.metrics;
      assert.ok(
        Math.abs(m.absorbedPower + m.escapedPower + m.truncatedPower - m.inputPower) < 1e-12 &&
          Math.abs(m.energyResidual) < 1e-12,
        'absorbed + escaped + truncated = input',
      );
      // Each internal pass k carries (1-R)(R tau)^(k-1) and absorbs a fraction (1 - tau).
      near(m.absorbedPower, ((1 - R) * (1 - tau)) / (1 - R * tau), 0.02, 'bulk absorption');
      // Uniform disk of radius 1 mm: RMS^2 = R^2/2 plus hard-pixel quantization 2 * pitch^2 / 12.
      const pitch = detector.pixels.pitch[0];
      near(detector.rmsRadius, Math.sqrt(0.5 + (pitch * pitch) / 6), 0.003, 'detector RMS of a uniform disk');
      sum += detector.power;
    }
    assert.ok(
      Math.abs(sum / 3 - expected) < (3 * sigma) / Math.sqrt(3),
      `mean detected ${sum / 3} vs ${expected}`,
    );
  } finally {
    await wb.close();
  }
});

test('NSC compiled detector RMS agrees with exact tracing of the same singlet; sequential hexapolar RMS converges to it', async () => {
  const wb = new Workbench();
  try {
    const n = sellmeier(NBK7, 0.5875618),
      surfaces = [
        {z0: 0, c: 1 / 50, k: 0, n},
        {z0: 5, c: -1 / 50, k: 0, n: 1},
      ];
    const exact = rmsAboutCentroid(
      onAxisSpot({surfaces, zImage: 45, pupilRadius: 5, pupil: areaWeightedPupil(2000, 64)}),
    );
    // NSC: 5 mm radius collimated source, lens R=+/-50 mm, 5 mm thick, detector 40 mm behind the rear vertex.
    const nsc = patchDesign(createDesign({preset: 'nsc-singlet'}), [
      {target: 'object', id: 1, parameters: {6: 5, 7: 5}},
      {target: 'object', id: 2, parameters: {5: 5, 3: 6, 4: 6, 8: 6, 9: 6}},
      {target: 'object', id: 3, position: [0, 0, 60, 0, 0, 0], parameters: {1: 3, 2: 3, 3: 1000, 4: 1000}},
    ]);
    const trace = await wb.execute({operation: 'trace', design: nsc, options: {rays: 400000, seed: 7}});
    const detector = trace.detectors[0],
      pitch = detector.pixels.pitch[0];
    near(
      Math.sqrt(detector.rmsRadius ** 2 - (pitch * pitch) / 6),
      exact,
      0.004,
      'NSC detector RMS (pixel-corrected) vs exact',
    );
    // Sequential: identical geometry, d-line only. Equal-weight hexapolar sampling
    // over-weights the pupil edge; the estimate converges to the exact value from above.
    const seq = patchDesign(createDesign({preset: 'singlet'}), [
      {
        target: 'system',
        wavelengths: [{value: 0.5875618, weight: 1}],
        primary: 0,
        fields: [{x: 0, y: 0, weight: 1}],
      },
      {target: 'surface', id: 's2', thickness: 40},
    ]);
    let previous = Infinity;
    for (const rings of [8, 16, 32, 64]) {
      const rms = (await wb.execute({operation: 'trace', design: seq, options: {rings}})).metrics.rms;
      near(
        rms,
        rmsAboutCentroid(onAxisSpot({surfaces, zImage: 45, pupilRadius: 5, pupil: hexapolar(rings)})),
        1e-10,
        `hexapolar RMS at ${rings} rings`,
      );
      assert.ok(rms > exact && rms < previous, `monotone convergence from above at ${rings} rings`);
      previous = rms;
    }
    near(previous, exact, 0.01, 'hexapolar RMS at 64 rings');
  } finally {
    await wb.close();
  }
});

test('Gaussian-quadrature pupil sampling reproduces the exact uniform-pupil RMS with few rays', async () => {
  const wb = new Workbench();
  try {
    const n = sellmeier(NBK7, 0.5875618),
      surfaces = [
        {z0: 0, c: 1 / 50, k: 0, n},
        {z0: 5, c: -1 / 50, k: 0, n: 1},
      ];
    const exact = rmsAboutCentroid(
      onAxisSpot({surfaces, zImage: 45, pupilRadius: 5, pupil: areaWeightedPupil(4000, 64)}),
    );
    const design = patchDesign(createDesign({preset: 'singlet'}), [
      {
        target: 'system',
        wavelengths: [{value: 0.5875618, weight: 1}],
        primary: 0,
        fields: [{x: 0, y: 0, weight: 1}],
      },
      {target: 'surface', id: 's2', thickness: 40},
    ]);
    const gauss = await wb.execute({
      operation: 'trace',
      design,
      options: {rings: 4, pupilSampling: 'gaussian', arms: 8},
    });
    assert.equal(gauss.sampling.raysPerWavelength, 32);
    near(gauss.metrics.rms, exact, 1e-8, 'Gaussian 4x8 RMS');
    const hex = await wb.execute({operation: 'trace', design, options: {rings: 8}});
    assert.ok(hex.metrics.rms / exact - 1 > 0.04, 'equal-weight hexapolar at 8 rings is biased high');
    await assert.rejects(
      wb.execute({operation: 'trace', design, options: {pupilSampling: 'gaussian'}, full: true}),
      e => e.code === 'INVALID_OPTIONS',
    );
    await assert.rejects(
      wb.execute({operation: 'trace', design, options: {arms: 8}}),
      e => e.code === 'INVALID_OPTIONS',
    );
  } finally {
    await wb.close();
  }
});

// An isotropic emitter on the axis of a rectangular aperture of half-widths
// a,b at distance z subtends 4 atan(ab / (z sqrt(z²+a²+b²))) steradians.
// Integrate over a pencil beam, with no index changes or elastic scattering.
test('Raman generation and collection match the independent solid angle integral', async t => {
  const {getNativeAddon} = await import('../headless/native-addon.mjs');
  if (!getNativeAddon()?.nscRaman) return t.skip('Build the native Raman solver to run this reference.');
  const wb = new Workbench({threads: 4});
  t.after(() => wb.close());
  const a = 0.8,
    b = 0.6,
    L = 0.4,
    mu = 0.7,
    coefficient = 1e-6,
    shift = 1000;
  const design = patchDesign(createDesign(), [
    {target: 'system', wavelengths: [{value: 0.785, weight: 1}]},
    {target: 'object', id: 1, parameters: {6: 0.001, 7: 0.001}},
    {target: 'object', id: 2, type: 'NSC_NULL'},
    {target: 'object', id: 3, position: [0, 0, -0.1, 0, 0, 0], parameters: {1: a, 2: b}},
    {
      target: 'raman',
      sample: {
        name: 'Matched slab',
        origin: [0, 0, 0.5],
        normal: [0, 0, 1],
        width: 2,
        calibrated: true,
        peaks: [{shift, fwhm: 8}],
        layers: [
          {
            name: 'Clear',
            n: 1,
            thickness: L,
            muSp: 0,
            muA: [
              [780, mu],
              [785, mu],
              [800, 0],
              [900, 0],
            ],
            g: 0,
            power: 0,
            strengths: [coefficient],
          },
        ],
      },
    },
  ]);
  const ratio = 1 - (785 * shift) / 1e7;
  const generated = (coefficient * ratio * (1 - Math.exp(-mu * L))) / mu;
  let collected = 0;
  for (let i = 0; i < 10000; i++) {
    const t = ((i + 0.5) * L) / 10000,
      z = t + 0.6;
    collected += (Math.exp(-mu * t) * Math.atan((a * b) / (z * Math.sqrt(z * z + a * a + b * b)))) / Math.PI;
  }
  collected *= (L / 10000) * coefficient * ratio;
  const r = await wb.execute({operation: 'raman', design, options: {rays: 300000, seed: 325, grid: 16}});
  assert.equal(r.unit, 'W');
  for (const m of [r.forward, r.adjoint]) {
    near(m.generated, generated, 1e-10, 'path-integrated emission');
    near(m.detected, collected, 0.03, 'aperture collection');
    near(m.peaks[0].wavelengthNm, 785 / ratio, 1e-12, 'Stokes wavelength');
    assert.ok(Math.abs(m.detected - collected) < 5 * m.standardError);
    assert.equal(m.elasticPower, 0);
  }
});

// In a thin lossless plate, opposite hemispheres give equal contributions to
// each external face after summing all Fresnel reflections. In the accepted
// cone, the emitting spot and paths fit well inside the fibre's clear aperture.
// Integrate the fibre facet transmission over internal solid angle. This
// checks the n^-2 factor in reciprocity independently of the transport code.
test('Raman collection in a refractive slab matches the NA-limited solid angle and facet loss', async t => {
  const {getNativeAddon} = await import('../headless/native-addon.mjs');
  if (!getNativeAddon()?.nscRaman) return t.skip('Build the native Raman solver to run this reference.');
  const wb = new Workbench({threads: 4});
  t.after(() => wb.close());
  const n = 1.5,
    na = 0.5,
    core = 1.457,
    thickness = 0.01,
    shift = 1000;
  const design = patchDesign(createDesign({preset: 'raman-probe'}), [
    {target: 'object', id: 1, parameters: {6: 0.001, 7: 0.001, 8: 0, 9: 0}},
    {target: 'object', id: 2, position: [0, 0, -0.01, 0, 0, 0]},
    {
      target: 'raman',
      preset: 'custom',
      sample: {
        origin: [0, 0, 0.1],
        width: 0.8,
        layers: [{name: 'Clear', n, thickness, muSp: 0, muA: 0, g: 0, power: 0, strengths: [1]}],
      },
    },
  ]);
  let efficiency = 0;
  const solidFraction = (1 - Math.sqrt(1 - (na / n) ** 2)) / 2;
  for (let i = 0; i < 10000; i++) {
    const c = 1 - ((2 * i + 1) * solidFraction) / 10000;
    const sin2 = n ** 2 * (1 - c * c);
    const airCos = Math.sqrt(1 - sin2),
      coreCos = Math.sqrt(1 - sin2 / core ** 2);
    const rs = (airCos - core * coreCos) / (airCos + core * coreCos);
    const rp = (core * airCos - coreCos) / (core * airCos + coreCos);
    efficiency += ((1 - (rs * rs + rp * rp) / 2) * solidFraction) / 10000;
  }
  const r = await wb.execute({
    operation: 'raman',
    design,
    options: {rays: 200000, seed: 55, grid: 8, maps: false},
  });
  for (const s of [r.forward, r.adjoint]) {
    // Pump entry transmission cancels the internal round-trip series.
    near(s.generated, 0.05 * thickness * (1 - (785 * shift) / 1e7), 0.005, 'pump path length');
    near(s.efficiency, efficiency, 0.06, 'refractive slab in front of a collecting fibre');
  }
});

// A narrow beam in a clear, index-matched layer emits isotropically at
// uniform depths. For a given polar angle only the first part of the slab
// may illuminate a finite core. Integrate in cos(theta) independently of
// both the ray tracer and the volume grid.
test('Raman fiber entrance budget matches a finite disk, NA cone and Fresnel quadrature', async t => {
  const {getNativeAddon} = await import('../headless/native-addon.mjs');
  if (!getNativeAddon()?.nscRaman) return t.skip('Build the native Raman solver to run this reference.');
  const wb = new Workbench({threads: 4});
  t.after(() => wb.close());
  const radius = 0.3,
    gap = 0.11,
    thickness = 0.1,
    na = 0.5,
    index = 1.457,
    bins = 100000;
  const design = patchDesign(createDesign({preset: 'raman-probe'}), [
    {target: 'object', id: 1, parameters: {6: 1e-5, 7: 1e-5, 8: 0, 9: 0}},
    {target: 'object', id: 2, position: [0, 0, -0.01, 0, 0, 0]},
    {
      target: 'raman',
      preset: 'custom',
      sample: {
        origin: [0, 0, 0.1],
        width: 1,
        layers: [{name: 'Clear', n: 1, thickness, muSp: 0, muA: 0, g: 0, power: 0, strengths: [1]}],
      },
    },
  ]);
  const expected = {frontIncident: 0, facetReflection: 0, outsideNaTransmission: 0, accepted: 0};
  for (let i = 0; i < bins; i++) {
    const c = (i + 0.5) / bins,
      s = Math.sqrt(1 - c * c);
    const incident = Math.min(1, Math.max(0, ((radius * c) / s - gap) / thickness)) / (2 * bins);
    const transmittedCos = Math.sqrt(1 - (s / index) ** 2);
    const rs = (c - index * transmittedCos) / (c + index * transmittedCos);
    const rp = (index * c - transmittedCos) / (index * c + transmittedCos);
    const reflectance = (rs * rs + rp * rp) / 2;
    expected.frontIncident += incident;
    expected.facetReflection += incident * reflectance;
    expected[s <= na ? 'accepted' : 'outsideNaTransmission'] += incident * (1 - reflectance);
  }
  const r = await wb.execute({
    operation: 'raman',
    design,
    options: {rays: 200000, grid: 8, seed: 117, method: 'forward', maps: false},
  });
  const f = r.forward.fiber;
  for (const [key, value] of Object.entries(expected)) near(f[key] / r.forward.generated, value, 0.03, key);
  const coupling = expected.accepted / expected.frontIncident;
  assert.ok(Math.abs(f.coupling - coupling) < 5 * f.couplingStandardError);
  assert.ok(Math.abs(r.forward.efficiency - expected.accepted) < 5 * r.forward.efficiencyStandardError);
});

// A lossless, AR-coated silica slab with an absorbing rim. Every ray in
// the fiber's cone clears the plate edges and the core. Integrate the
// unpolarized fiber transmission over *internal* solid angle directly.
test('Bulk glass Raman agrees with a refracted NA cone and the photon-energy ratio', async t => {
  const {getNativeAddon} = await import('../headless/native-addon.mjs');
  if (!getNativeAddon()?.nscRaman) return t.skip('Build the native Raman solver to run this reference.');
  const wb = new Workbench({threads: 4});
  t.after(() => wb.close());
  const base = createDesign({preset: 'raman-probe'});
  base.glasses = createDesign({preset: 'raman-edge'}).glasses;
  const thickness = 0.04,
    na = 0.5,
    core = 1.457,
    shift = 440,
    coefficient = 2e-8;
  const slab = patchDesign(base, [
    {target: 'object', id: 1, parameters: {6: 0.15, 7: 0.15, 8: 0, 9: 0}},
    {target: 'object', id: 2, position: [0, 0, -0.01, 0, 0, 0]},
    {target: 'coating', op: 'add', name: 'AR', reflectance: 0},
    {target: 'coating', op: 'add', name: 'BLOCK', reflectance: 0, transmittance: 0},
    {
      target: 'object',
      op: 'add',
      type: 'NSC_RBLK',
      position: [0, 0, 0.01, 0, 0, 0],
      material: 'F_SILICA',
      parameters: {1: 0.25, 2: 0.25, 3: thickness, 4: 0.25, 5: 0.25},
      coatings: {0: 'BLOCK', 1: 'AR', 2: 'AR'},
    },
    {
      target: 'raman',
      preset: 'custom',
      sample: {
        origin: [0, 0, 0.2],
        width: 1,
        layers: [{name: 'Clear', n: 1, thickness: 0.01, muSp: 0, muA: 0, g: 0, power: 0, strengths: [0]}],
      },
    },
  ]);
  const ratio = 1 - (0.785 * shift) / 1e4;
  const wave = 0.785 / ratio;
  const term = (B, pole) => B / (1 - (pole / wave) ** 2);
  const n = Math.sqrt(
    1 + term(0.6961663, 0.0684043) + term(0.4079426, 0.1162414) + term(0.8974794, 9.896161),
  );
  const cap = 1 - Math.sqrt(1 - (na / n) ** 2);
  let probability = 0;
  for (let i = 0; i < 10000; i++) {
    const c = 1 - ((i + 0.5) * cap) / 10000,
      transverse = n ** 2 * (1 - c * c);
    const airCos = Math.sqrt(1 - transverse),
      coreCos = Math.sqrt(1 - transverse / core ** 2);
    const rs = (airCos - core * coreCos) / (airCos + core * coreCos);
    const rp = (core * airCos - coreCos) / (core * airCos + coreCos);
    probability += (cap * (1 - (rs * rs + rp * rp) / 2)) / 20000;
  }
  const options = {
    rays: 120000,
    seed: 324,
    grid: 16,
    method: 'adjoint',
    maps: false,
    glass: [{object: 4, peaks: [{shift, coefficient}]}],
  };
  const r = await wb.execute({operation: 'raman', design: slab, options});
  const [glass] = r.glass.optics,
    [p] = glass.peaks;
  const pump = 0.05 * thickness;
  near(glass.pumpTrackWmm, pump, 1e-10, 'integrated glass pump track');
  near(p.wavelengthNm, 1000 * wave, 1e-12, 'glass wavelength');
  near(p.generatedW, pump * ratio * coefficient, 1e-10, 'glass energy');
  near(p.efficiency, probability, 0.015, 'glass collection probability');
  near(p.detectedW, pump * ratio * coefficient * probability, 0.015, 'glass detected watts');
  assert.ok(p.standardErrorW > 0 && p.efficiencyStandardError > 0);
  assert.equal(r.adjoint.detected, 0);
  assert.equal(r.adjoint.generated, 0);
  assert.equal(r.adjoint.peaks.length, 1);
  // A finite attenuation length checks the integrated track and avoids
  // treating the incident power as uniform along the slab.
  const mu = 0.12;
  const loss = structuredClone(slab);
  loss.glasses[0].transmission = [
    [0.7, Math.exp(-mu * thickness), thickness],
    [0.785, Math.exp(-mu * thickness), thickness],
    [0.8, 1, thickness],
    [1, 1, thickness],
  ];
  const attenuated = await wb.execute({operation: 'raman', design: loss, options});
  near(
    attenuated.glass.optics[0].pumpTrackWmm,
    (0.05 * (1 - Math.exp(-mu * thickness))) / mu,
    1e-9,
    'absorbing plate pump integral',
  );
});

// The beam fills only the middle of the window and both detectors are
// larger than the beam. Even 128 histories must resolve the OD6 branch.
test('A reflective OD6 edge sends the exact transmitted and reflected powers to opposite detectors', async t => {
  const {getNativeAddon} = await import('../headless/native-addon.mjs');
  if (!getNativeAddon()?.nscRaman) return t.skip('Build the native Raman solver to run this reference.');
  const wb = new Workbench({threads: 2});
  t.after(() => wb.close());
  const base = createDesign();
  const edge = createDesign({preset: 'raman-edge'});
  base.glasses = edge.glasses;
  base.dependencies = edge.dependencies;
  const power = 0.05;
  const design = patchDesign(base, [
    {target: 'system', wavelengths: [{value: 0.785, weight: 1}]},
    {target: 'object', id: 1, parameters: {3: power, 6: 0.1, 7: 0.1, 8: 0, 9: 0}},
    {
      target: 'object',
      id: 2,
      type: 'NSC_CBLK',
      material: 'F_SILICA',
      position: [0, 0, 1, 0, 0, 0],
      parameters: {1: 1, 2: 1, 3: 1},
      coatings: {1: 'EDGE785', 2: 'IDEAL_AR'},
    },
    {target: 'object', id: 3, material: 'ABSORB', position: [0, 0, 3, 0, 0, 0], parameters: {1: 1, 2: 1}},
    {
      target: 'object',
      op: 'add',
      type: 'NSC_DETE',
      material: 'ABSORB',
      position: [0, 0, -0.1, 0, 0, 0],
      parameters: {1: 1, 2: 1},
    },
    {target: 'raman', preset: 'custom', sample: {origin: [0, 0, 5]}},
  ]);
  for (const [detector, fraction] of [
    [3, 1e-6],
    [4, 1 - 1e-6],
  ]) {
    const r = await wb.execute({
      operation: 'raman',
      design,
      options: {method: 'adjoint', detectors: [detector], rays: 128, grid: 8, maps: false},
    });
    near(r.adjoint.elasticPower, power * fraction, 1e-10, 'split branch power');
    assert.equal(r.adjoint.pumpSplits, 128);
    assert.equal(r.adjoint.truncated, 0);
  }
});
