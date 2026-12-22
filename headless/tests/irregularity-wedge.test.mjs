// 0.18.0: the "Irregular" surface (IRREGULA), surface irregularity,
// wedge, TIR and surface decentre as edits and tolerances. Each reference is
// independent of the engine: the sag formula written out below, Snell's law
// at a tilted face followed by an ideal lens, the existing element decentre
// (coordinate breaks), pupil integrals of the irregularity terms over the
// unit disc, and results recorded before the change.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {Workbench} from '../headless/api.mjs';
import {
  createDesign,
  exportDesign,
  importDesign,
  patchDesign,
  validateDesignInput,
} from '../headless/design.mjs';
import {componentSurfaces, rescale} from '../headless/component.mjs';
import {perturbElement} from '../headless/perturb.mjs';
import {achromatPair} from './helpers/designs.mjs';

const D = 0.5875618;
const near = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b} (tol ${tol})`);
const wb = new Workbench();
after(() => wb.close());

/** A sequential system: object, the given surfaces (the first is the stop), image. */
function system({surfaces, epd = 2, fields = [{x: 0, y: 0, weight: 1}], units = 'MM'}) {
  const d = createDesign({preset: 'singlet'});
  const template = d.surfaces[1];
  const row = (s, i) => ({
    ...structuredClone(template),
    comment: '',
    radius: 0,
    conic: 0,
    material: 'AIR',
    semiDiameter: 10,
    raw: [],
    ...s,
    params: [...(s.params ?? []), ...Array(8).fill(0)].slice(0, 8),
    stop: i === 0,
  });
  d.surfaces = [{...d.surfaces[0], thickness: 'Infinity'}, ...surfaces.map(row), d.surfaces.at(-1)];
  d.units = units;
  d.aperture = {type: 'EPD', value: epd};
  d.fields = fields;
  d.fieldType = 0;
  d.wavelengths = [{value: D, weight: 1}];
  d.primary = 0;
  return validateDesignInput(d);
}
const index = async name => (await wb.execute({operation: 'material', name, wavelengths: [D]})).indices[0].n;
const trace = (design, field = 0, rings = 6) =>
  wb.execute({operation: 'trace', design, options: {rings, field}, full: true});
const points = r => r.spots.flatMap(s => s.points);
const engineSag = async (design, surface, pts) =>
  (await wb.execute({operation: 'inspect', design, options: {sag: {surface, points: pts}}})).sag;

/** Irregular sag: standard sag + Zs rho^4 + Za rho'y^2 + Zc rho^2 rho'y with
 * rho = (x, y) / rmax and rho'y = rho_y cos(theta) - rho_x sin(theta), in the
 * surface's own (decentred, tilted) frame. */
function irregularSag({radius, conic, semiDiameter, params}, x, y) {
  const c = radius ? 1 / radius : 0,
    r2 = x * x + y * y;
  const [, , , , zs, za, zc, theta] = params;
  const px = x / semiDiameter,
    py = y / semiDiameter,
    rho2 = px * px + py * py,
    t = (theta * Math.PI) / 180,
    u = py * Math.cos(t) - px * Math.sin(t);
  return (
    (c * r2) / (1 + Math.sqrt(1 - (1 + conic) * c * c * r2)) + zs * rho2 * rho2 + za * u * u + zc * rho2 * u
  );
}
const OFF_AXIS = [
  [1.5, 3.2],
  [-2.7, 1.1],
  [4, -4.5],
  [0, 5],
  [5, 0],
  [-3.3, -6.1],
];

test('IRREGULA sag in the engine equals the standard formula at off-axis points (theta != 0), mm and cm; all terms zero is STANDARD', async () => {
  const cases = [
    {radius: 40, conic: -0.5, semiDiameter: 10, params: [0.1, -0.2, 0.3, -0.4, 2e-3, -3e-3, 1.5e-3, 30]},
    {radius: -60, conic: 0.3, semiDiameter: 8, params: [0, 0, 0, 0, -1e-3, 4e-3, -2e-3, -115]},
    {radius: 0, conic: 0, semiDiameter: 12, params: [0, 0, 0, 0, 5e-4, 5e-4, 0, 72]},
  ];
  for (const units of ['MM', 'CM'])
    for (const s of cases) {
      const d = system({
        surfaces: [
          {id: 's1', type: 'IRREGULA', thickness: 5, material: 'N-BK7', ...s},
          {id: 's2', thickness: 50},
        ],
        units,
      });
      const got = await engineSag(d, 's1', OFF_AXIS);
      OFF_AXIS.forEach(([x, y], i) =>
        near(
          got[i],
          irregularSag(s, x, y),
          1e-10,
          `${units} R=${s.radius} theta=${s.params[7]} at (${x}, ${y})`,
        ),
      );
    }
  // All eight terms zero: the same rays as the STANDARD surface, bit for bit.
  const lens = type =>
    system({
      surfaces: [
        {id: 's1', thickness: 2},
        {id: 's2', type, radius: 50, thickness: 4, material: 'N-BK7'},
        {id: 's3', radius: -50, thickness: 45},
      ],
      epd: 8,
      fields: [
        {x: 0, y: 0, weight: 1},
        {x: 1, y: 2, weight: 1},
      ],
    });
  for (const field of [0, 1]) {
    const [a, b] = [await trace(lens('STANDARD'), field), await trace(lens('IRREGULA'), field)];
    assert.deepEqual(points(b), points(a));
    assert.deepEqual(b.metrics, a.metrics);
  }
  // The terms are normalised to the semi-diameter: a missing one is refused.
  const missing = system({
    surfaces: [
      {id: 's1', type: 'IRREGULA', thickness: 5, material: 'N-BK7', semiDiameter: 0},
      {id: 's2', thickness: 50},
    ],
  });
  const issues = (await wb.execute({operation: 'validate', design: missing})).description.compatibilityIssues;
  assert.ok(
    issues.some(i => /semi-diameter/.test(i.message ?? i)),
    JSON.stringify(issues),
  );
  await assert.rejects(trace(missing), /semi-diameter/);
});

test('wedge: a tilted window face deviates a collimated beam by asin(n sin a) - a; f tan of it at an ideal lens; TIR gives the same', async () => {
  const n = await index('N-BK7');
  const alpha = 0.5,
    f = 100,
    sd = 10;
  const window = edits =>
    patchDesign(
      system({
        surfaces: [
          {id: 's1', thickness: 5, material: 'N-BK7'},
          {id: 's2', thickness: 2, semiDiameter: sd},
          {id: 'lens', type: 'PARAXIAL', thickness: f, params: [f]},
        ],
      }),
      edits,
    );
  const a = (alpha * Math.PI) / 180;
  const shift = f * Math.tan(Math.asin(n * Math.sin(a)) - a);
  // Tilt about x by +a turns the face normal to (0, -sin a, cos a): the beam
  // leaves towards +y. Tilt about y by +a: towards -x.
  const aboutX = await trace(window([{target: 'surface', id: 's2', wedge: [alpha, 0]}]));
  near(aboutX.metrics.centroid[1], shift, 1e-9 * shift, 'wedge about x: centroid y');
  near(aboutX.metrics.centroid[0], 0, 1e-12, 'wedge about x: centroid x');
  const aboutY = await trace(window([{target: 'surface', id: 's2', wedge: [0, alpha]}]));
  near(aboutY.metrics.centroid[0], -shift, 1e-9 * shift, 'wedge about y: centroid x');
  const tir = 2 * sd * Math.tan(a);
  const byTir = await trace(window([{target: 'surface', id: 's2', tir: [tir, 0]}]));
  near(byTir.metrics.centroid[1], shift, 1e-9 * shift, 'TIR about x: centroid y');
  const edited = window([{target: 'surface', id: 's2', tir: [0, tir]}]).surfaces[2];
  assert.equal(edited.type, 'IRREGULA');
  near(edited.params[3], alpha, 1e-12, 'TIR -> tilt about y');
  // Only STANDARD (or already irregular) surfaces take these edits.
  assert.throws(() => window([{target: 'surface', id: 'lens', wedge: [alpha, 0]}]), /STANDARD/);
});

test('IRREGULA decentre and tilt trace as the existing element decentre/tilt of that one surface (from = to)', async () => {
  const lens = () =>
    system({
      surfaces: [
        {id: 's1', thickness: 2},
        {id: 's2', radius: 50, thickness: 4, material: 'N-BK7'},
        {id: 's3', radius: -50, thickness: 45},
      ],
      epd: 8,
      fields: [
        {x: 0, y: 0, weight: 1},
        {x: 1, y: -2, weight: 1},
      ],
    });
  const cases = [
    [{dx: 0.15, dy: -0.1}, [0.15, -0.1, 0, 0]],
    [{tx: 0.4, ty: -0.3}, [0, 0, 0.4, -0.3]],
    [{dx: -0.05, dy: 0.2, tx: -0.25, ty: 0.35}, [-0.05, 0.2, -0.25, 0.35]],
  ];
  for (const id of ['s2', 's3'])
    for (const [offsets, params] of cases) {
      const element = perturbElement(lens(), {from: id, to: id}, offsets);
      const irregular = patchDesign(lens(), [
        {target: 'surface', id, type: 'IRREGULA', params: [...params, 0, 0, 0, 0]},
      ]);
      for (const field of [0, 1]) {
        const [a, b] = [points(await trace(element, field)), points(await trace(irregular, field))];
        assert.equal(b.length, a.length);
        a.forEach((p, i) =>
          p.forEach((v, j) =>
            near(b[i][j], v, 1e-9, `${id} ${JSON.stringify(offsets)} field ${field} ray ${i}`),
          ),
        );
      }
    }
});

test('irregularity: astigmatism alone and the half-spherical half-astigmatism model give the RMS of their pupil integrals', async () => {
  const n = await index('N-BK7');
  const R2 = -(n - 1) * 100; // f = 100 mm
  const lens = system({
    surfaces: [
      {id: 's1', thickness: 4, material: 'N-BK7', semiDiameter: 5},
      {id: 's2', radius: R2, conic: -n * n, thickness: 100, semiDiameter: 6},
    ],
    epd: 10, // the beam fills the semi-diameter of the stop face
  });
  const rms = async d =>
    (await wb.execute({operation: 'wavefront', design: d, options: {}})).fields[0].wavefrontRms;
  const nominal = await rms(lens);
  assert.ok(nominal < 1e-4, `the plano-hyperbolic lens is free of on-axis error (${nominal} waves)`);
  const lambda = D * 1e-3; // mm
  // OPD = (n - 1) dz at the air-glass face. Astigmatism alone, a rho_y^2: over the
  // unit disc <rho_y^2> = 1/4, <rho_y^4> = 1/8, so the RMS about the mean
  // (piston removed; tilt is zero by symmetry) is sqrt(1/8 - 1/16) = 1/4.
  const a = 2.5e-4;
  const astig = patchDesign(lens, [
    {target: 'surface', id: 's1', type: 'IRREGULA', params: [0, 0, 0, 0, 0, a, 0, 0]},
  ]);
  const expectedAstig = ((n - 1) * a) / 4 / lambda;
  near(await rms(astig), expectedAstig, 0.01 * expectedAstig, 'astigmatism only');
  // Half and half, W fringes at 0.6328 um: Zs = Za = 0.6328e-3 W / 4 mm.
  // <(rho^4 + rho_y^2)^2> = 1/5 + 2/8 + 1/8 = 23/40, mean 1/3 + 1/4 = 7/12:
  // RMS = sqrt(23/40 - 49/144) = 13 / sqrt(720).
  const W = 0.5,
    z = (0.6328e-3 * W) / 4;
  const half = patchDesign(lens, [{target: 'surface', id: 's1', irregularity: {fringes: W}}]);
  assert.equal(half.surfaces[1].type, 'IRREGULA');
  assert.deepEqual(
    half.surfaces[1].params.map(v => +v.toPrecision(12)),
    [0, 0, 0, 0, z, z, 0, 0].map(v => +v.toPrecision(12)),
  );
  const expectedHalf = ((n - 1) * z * 13) / Math.sqrt(720) / lambda;
  near(await rms(half), expectedHalf, 0.01 * expectedHalf, 'half spherical, half astigmatism');
  // The angle turns the astigmatism; the RMS is unchanged.
  const turned = patchDesign(lens, [{target: 'surface', id: 's1', irregularity: {fringes: W, angle: 40}}]);
  near(await rms(turned), expectedHalf, 0.01 * expectedHalf, 'turned by 40 degrees');
  // A small tilt from this feature does not count as a fold; any non-zero term
  // makes the system not rotationally symmetric (MTF orientation note).
  const tilted = patchDesign(turned, [
    {target: 'surface', id: 's1', wedge: [0.05, 0]},
    {target: 'system', fields: [{x: 1, y: 0, weight: 1}]},
  ]);
  await rms(tilted);
  // Transmission takes its normals from the same surface (no loss of rays).
  const tr = await wb.execute({operation: 'transmission', design: tilted, options: {rings: 2, arms: 6}});
  assert.ok(tr.fields[0].wavelengths[0].total > 0.85, JSON.stringify(tr.fields[0].wavelengths[0].total));
  const mtf = await wb.execute({operation: 'mtf', design: tilted, options: {frequencies: [10]}});
  assert.match(mtf.fields[0].orientation, /not rotationally symmetric/);
  const plain = patchDesign(lens, [
    {target: 'surface', id: 's1', type: 'IRREGULA'},
    {target: 'system', fields: [{x: 1, y: 0, weight: 1}]},
  ]);
  const flat = await wb.execute({operation: 'mtf', design: plain, options: {frequencies: [10]}});
  assert.equal(flat.fields[0].orientation, undefined);
});

test('tolerances: irregularity, wedge, TIR and surface decentre rows with units, in RSS and Monte Carlo; seeded angles', async () => {
  const spec = {
    operation: 'tolerance',
    design: achromatPair(),
    objective: {fields: 'all'},
    options: {rings: 4, pupilSampling: 'gaussian', arms: 8},
    trials: 4,
    seed: 3,
    budget: {relative: 0.05},
    tolerances: [
      {target: 'surface', surface: 's3', property: 'irregularity', delta: 1},
      {target: 'surface', surface: 's4', property: 'irregularity', delta: 0.5, wavelength: 0.5461, angle: 30},
      {target: 'surface', surface: 's3', property: 'wedge.x', delta: 0.05},
      {target: 'surface', surface: 's4', property: 'tir.y', delta: 0.01},
      {target: 'surface', surface: 's6', property: 'decenter.x', delta: 0.02},
      {target: 'surface', id: 's2', property: 'radius', relative: 0.002},
    ],
  };
  const a = await wb.execute(spec);
  const unit = {irregularity: 'fringes', 'wedge.x': 'degrees', 'tir.y': 'mm', 'decenter.x': 'mm'};
  for (const [property, u] of Object.entries(unit)) {
    const row = a.sensitivity.find(s => s.property === property);
    assert.ok(row, property);
    assert.equal(row.unit, u, property);
    assert.equal(row.target, 'surface');
    assert.ok(row.worstChange > 0, `${property} changes the objective`);
  }
  const irr = a.sensitivity.filter(s => s.property === 'irregularity');
  assert.deepEqual(irr.map(s => [s.surface, s.wavelength, s.angle]).sort(), [
    ['s3', 0.6328, 0],
    ['s4', 0.5461, 30],
  ]);
  const sum = a.sensitivity.reduce((s, r) => s + r.worstChange ** 2, 0);
  near(a.rss.change, Math.sqrt(sum), 1e-12 * a.rss.change, 'RSS over all rows');
  assert.equal(a.inverse.rows.length, 6);
  assert.ok(a.inverse.rows.find(r => r.property === 'tir.y').unit === 'mm');
  assert.match(a.assumptions, /half spherical, half astigmatism/);
  // Monte Carlo: reproducible for a seed, different for another; the drawn angle is reported.
  const strip = v =>
    JSON.parse(
      JSON.stringify(v, (k, x) => (['timing', 'elapsedMs', 'engineMs'].includes(k) ? undefined : x)),
    );
  const again = await wb.execute(spec);
  assert.deepEqual(strip(again.monteCarlo), strip(a.monteCarlo));
  const other = await wb.execute({...spec, seed: 4});
  assert.notDeepEqual(strip(other.monteCarlo.worstTrials), strip(a.monteCarlo.worstTrials));
  for (const t of a.monteCarlo.worstTrials) {
    const angles = Object.fromEntries(t.irregularityAngles.map(r => [r.surface, r.angle]));
    assert.ok(angles.s3 >= 0 && angles.s3 < 180, `drawn angle ${angles.s3}`);
    assert.equal(angles.s4, 30, 'a given angle is kept');
  }
  const drawn = t => t.irregularityAngles.find(r => r.surface === 's3').angle;
  assert.notEqual(drawn(a.monteCarlo.worstTrials[0]), drawn(other.monteCarlo.worstTrials[0]));
  // Other surface types are refused with a reason.
  const toroid = patchDesign(achromatPair(), [{target: 'surface', id: 's3', type: 'TOROIDAL'}]);
  await assert.rejects(
    wb.execute({...spec, design: toroid, tolerances: spec.tolerances.slice(0, 1), trials: 0}),
    /STANDARD/,
  );
});

test('ZMX export then import, native format, flip and flip back, rescale', async () => {
  const params = [0.1, -0.2, 0.3, -0.4, 2e-3, -3e-3, 1.5e-3, 30];
  const d = system({
    surfaces: [
      {id: 's1', type: 'IRREGULA', radius: 40, conic: -0.5, thickness: 5, material: 'N-BK7', params},
      {id: 's2', radius: -60, thickness: 40},
    ],
  });
  const keep = s => ({
    type: s.type,
    radius: s.radius,
    conic: s.conic,
    thickness: s.thickness,
    semiDiameter: s.semiDiameter,
    params: s.params,
    material: s.material,
  });
  const text = exportDesign(d, 'zmx');
  assert.match(text, /TYPE IRREGULA[\s\S]*?DIAM 10 1 /, 'the semi-diameter is written as fixed');
  const zmx = importDesign(text, 'x.zmx');
  assert.deepEqual(zmx.surfaces.map(keep), d.surfaces.map(keep));
  assert.ok(!zmx.issues.some(i => i.severity === 'error'), JSON.stringify(zmx.issues));
  const native = importDesign(exportDesign(d, 'native'), 'x.optics.json');
  assert.deepEqual(native.surfaces, d.surfaces);
  // An automatic semi-diameter changes with the rays: refused for IRREGULA.
  const automatic = importDesign(text.replace(/DIAM 10 1 /, 'DIAM 10 0 '), 'x.zmx');
  assert.ok(automatic.issues.some(i => i.severity === 'error' && /automatic/.test(i.message)));
  // Flip: the part turned about the y axis: x -> -x, z -> -z.
  const part = {surfaces: [{}, ...d.surfaces.slice(1, 3), {}]};
  const once = componentSurfaces(part, {flip: true});
  assert.deepEqual(once[1].params, [-0.1, -0.2, -0.3, -0.4, -2e-3, 3e-3, -1.5e-3, -30]);
  const twice = componentSurfaces({surfaces: [{}, ...once, {}]}, {flip: true});
  assert.deepEqual(twice.map(keep), d.surfaces.slice(1, 3).map(keep));
  const [scaled] = rescale([d.surfaces[1]], 10);
  assert.deepEqual(
    scaled.params.map(v => +v.toPrecision(12)),
    [1, -2, 0.3, -0.4, 2e-2, -3e-2, 1.5e-2, 30],
  );
  assert.equal(scaled.semiDiameter, 100);
  // describe names the eight numbers.
  const described = await wb.execute({operation: 'describe', design: d});
  const shown = JSON.stringify(described);
  assert.match(shown, /irregularAngle/);
});

test('existing designs: the doublet preset gives bit-identical results to 0.17.0', async () => {
  const d = createDesign({preset: 'doublet'});
  const before = {
    trace0: [
      0.09720080646302917, 0.12886505097603612, 4.30970363562988e-17, 1.3213713977167085e-17,
      51.07401298173904, 47.97832162884409, 5.107401298173904,
    ],
    trace1: [
      0.11112957718767463, 0.15797684283832147, 6.01732205729455e-17, 2.7425054673722595, 51.07401298173904,
      47.97832162884409, 5.107401298173904,
    ],
    wavefront: [3.1767282574926674, 3.618367049505538],
    mtf: [
      0.044371613096246834, 0.006256321568177607, 0.04437161309633479, 0.0062563215682547805,
      0.05781833269201701, 0.007148318746317588, 0.06018577635450773, 0.008212381451362627,
    ],
  };
  const now = {};
  for (const field of [0, 1]) {
    const r = await wb.execute({operation: 'trace', design: d, options: {rings: 6, field}});
    now['trace' + field] = [
      r.metrics.rms,
      r.metrics.geometricRadius,
      ...r.metrics.centroid,
      r.metrics.efl,
      r.metrics.bfl,
      r.metrics.fno,
    ];
  }
  now.wavefront = (await wb.execute({operation: 'wavefront', design: d, options: {}})).fields.map(
    f => f.wavefrontRms,
  );
  now.mtf = (
    await wb.execute({operation: 'mtf', design: d, options: {frequencies: [10, 40]}})
  ).fields.flatMap(f => [...f.tangential, ...f.sagittal]);
  assert.deepEqual(now, before);
});
