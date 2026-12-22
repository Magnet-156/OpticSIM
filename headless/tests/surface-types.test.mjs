// Surface types added in 0.17.0: TOROIDAL, BICONICX and PARAXIAL (ideal lens).
// Each reference is independent of the engine: the standard sag formulas written
// out below, the thick-lens formula (as a y-nu paraxial trace) for each
// section, the thin-lens equation, and results recorded before the change.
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
import {readVariable, setVariable} from '../headless/search/objective.mjs';
import {paraxialEfl} from '../headless/solves.mjs';
import {sequentialGeometry} from '../headless/geometry.mjs';

const D = 0.5875618;
const near = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b} (tol ${tol})`);
const wb = new Workbench();
after(() => wb.close());

/** A sequential system: object, the given surfaces (the first is the stop), image. */
function system({
  surfaces,
  epd = 0.2,
  fields = [{x: 0, y: 0, weight: 1}],
  units = 'MM',
  object = 'Infinity',
  fieldType = 0,
}) {
  const d = createDesign({preset: 'singlet'});
  const template = d.surfaces[1];
  const row = (s, i) => ({
    ...structuredClone(template),
    comment: '',
    radius: 0,
    conic: 0,
    material: 'AIR',
    raw: [],
    ...s,
    params: [...(s.params ?? []), ...Array(8).fill(0)].slice(0, 8),
    stop: i === 0,
  });
  d.surfaces = [{...d.surfaces[0], thickness: object}, ...surfaces.map(row), d.surfaces.at(-1)];
  d.units = units;
  d.aperture = {type: 'EPD', value: epd};
  d.fields = fields;
  d.fieldType = fieldType;
  d.wavelengths = [{value: D, weight: 1}];
  d.primary = 0;
  return validateDesignInput(d);
}
const index = async name => (await wb.execute({operation: 'material', name, wavelengths: [D]})).indices[0].n;
const trace = (design, field = 0, rings = 6) =>
  wb.execute({operation: 'trace', design, options: {rings, field}, full: true});
const points = r => r.spots.flatMap(s => s.points);
const extent = (pts, axis) => Math.max(...pts.map(p => Math.abs(p[axis])));
const engineSag = async (design, surface, pts) =>
  (await wb.execute({operation: 'inspect', design, options: {sag: {surface, points: pts}}})).sag;

/** TOROIDAL: YZ curve (curvature c, conic k, terms a_p y^(2p) from PARM p+1, p >= 2
 * here) rotated about an axis parallel to y at the radius of rotation R (0 = cylinder). */
function toroidalSag({radius, conic, params}, x, y) {
  const c = radius ? 1 / radius : 0;
  let zy = (c * y * y) / (1 + Math.sqrt(1 - (1 + conic) * c * c * y * y));
  for (let p = 1; p < params.length; p++) zy += params[p] * y ** (2 * p);
  const R = params[0];
  return R ? R - Math.sign(R) * Math.sqrt((R - zy) ** 2 - x * x) : zy;
}
/** BICONICX: z = (cx x^2 + cy y^2) / (1 + sqrt(1 - (1+kx) cx^2 x^2 - (1+ky) cy^2 y^2)). */
function biconicSag({radius, conic, params}, x, y) {
  const cy = radius ? 1 / radius : 0,
    cx = params[0] ? 1 / params[0] : 0,
    kx = params[1];
  return (
    (cx * x * x + cy * y * y) /
    (1 + Math.sqrt(1 - (1 + kx) * cx * cx * x * x - (1 + conic) * cy * cy * y * y))
  );
}
/** Back focal distance of a collimated beam from a y-nu trace (thick-lens formula). */
function backFocus(surfaces) {
  let y = 1,
    nu = 0,
    n = 1;
  surfaces.forEach((s, i) => {
    nu -= y * (s.n - n) * s.c;
    n = s.n;
    if (i < surfaces.length - 1) y += (s.t * nu) / s.n;
  });
  return {bfl: -y / (nu / n), efl: -1 / nu};
}
const OFF_AXIS = [
  [1.5, 3.2],
  [-2.7, 1.1],
  [4, -4.5],
  [0, 5],
  [5, 0],
];

test('TOROIDAL sag in the engine equals the standard formula at off-axis points (x != y), mm and cm', async () => {
  const cases = [
    {radius: 40, conic: -0.5, params: [25, 0, 1e-5, -2e-8]},
    {radius: -60, conic: 0.3, params: [-30, 0, -4e-6]},
    {radius: 50, conic: 0, params: [0, 0, 2e-6]}, // cylinder: power in y only
    {radius: 0, conic: 0, params: [35]}, // flat YZ curve rotated: power in x only
  ];
  for (const units of ['MM', 'CM'])
    for (const s of cases) {
      const d = system({
        surfaces: [
          {id: 's1', type: 'TOROIDAL', thickness: 5, material: 'N-BK7', ...s},
          {id: 's2', thickness: 50},
        ],
        units,
      });
      const got = await engineSag(d, 's1', OFF_AXIS);
      OFF_AXIS.forEach(([x, y], i) =>
        near(
          got[i],
          toroidalSag(s, x, y),
          1e-10,
          `${units} R=${s.radius} Rrot=${s.params[0]} at (${x}, ${y})`,
        ),
      );
    }
});

test('BICONICX sag in the engine equals the standard formula at off-axis points (x != y), mm and cm', async () => {
  const cases = [
    {radius: 30, conic: -0.8, params: [45, 0.5]},
    {radius: -80, conic: 0, params: [25, -1]},
    {radius: 40, conic: 0, params: [0, 0]}, // x radius 0: flat in x
  ];
  for (const units of ['MM', 'CM'])
    for (const s of cases) {
      const d = system({
        surfaces: [
          {id: 's1', type: 'BICONICX', thickness: 5, material: 'N-BK7', ...s},
          {id: 's2', thickness: 50},
        ],
        units,
      });
      const got = await engineSag(d, 's1', OFF_AXIS);
      OFF_AXIS.forEach(([x, y], i) =>
        near(got[i], biconicSag(s, x, y), 1e-10, `${units} Ry=${s.radius} Rx=${s.params[0]} at (${x}, ${y})`),
      );
    }
});

test('TOROIDAL with R_rot = R_y and BICONICX with Rx = Ry, kx = ky trace as the equivalent STANDARD surfaces', async () => {
  const fields = [
    {x: 0, y: 0, weight: 1},
    {x: 0, y: 3, weight: 1},
    {x: 2, y: 1.5, weight: 1},
  ];
  const lens = (type, conic) =>
    system({
      epd: 10,
      fields,
      surfaces: [
        {
          id: 's1',
          type,
          radius: 50,
          conic,
          thickness: 5,
          material: 'N-BK7',
          params: type === 'STANDARD' ? [] : type === 'TOROIDAL' ? [50] : [50, conic],
        },
        {
          id: 's2',
          type,
          radius: -50,
          conic,
          thickness: 46.6333,
          params: type === 'STANDARD' ? [] : type === 'TOROIDAL' ? [-50] : [-50, conic],
        },
      ],
    });
  for (const [type, conic] of [
    ['TOROIDAL', 0],
    ['BICONICX', -0.3],
  ])
    for (const field of [0, 1, 2]) {
      const a = points(await trace(lens('STANDARD', conic), field)),
        b = points(await trace(lens(type, conic), field));
      assert.equal(a.length, b.length);
      a.forEach((p, i) => {
        near(b[i][0], p[0], 1e-9, `${type} field ${field} ray ${i} x`);
        near(b[i][1], p[1], 1e-9, `${type} field ${field} ray ${i} y`);
      });
    }
});

test('plano-convex cylinder lens: line focus at the thick-lens back focus of the y section, x extent unchanged', async () => {
  const n = await index('N-BK7'),
    R = 50,
    t = 5;
  const {bfl, efl} = backFocus([
    {c: 1 / R, t, n},
    {c: 0, t: 0, n: 1},
  ]);
  near(bfl, R / (n - 1) - t / n, 1e-12, 'thick-lens formula');
  const at = gap =>
    system({
      surfaces: [
        {id: 's1', type: 'TOROIDAL', radius: R, thickness: t, material: 'N-BK7', params: [0]},
        {id: 's2', thickness: gap},
      ],
    });
  const r = await trace(at(bfl));
  const p = points(r);
  assert.ok(extent(p, 1) < 1e-6, `y extent at the line focus ${extent(p, 1)}`);
  near(extent(p, 0), 0.1, 1e-12, 'x half-width = EPD/2');
  assert.ok(extent(points(await trace(at(bfl + 1))), 1) > 5e-4, 'defocused by 1 mm the line widens');
  near(r.metrics.efl, efl, 1e-9 * efl, 'engine EFL = y-section EFL');
  assert.ok(
    r.warnings.some(w => /y section/.test(w)),
    'first-order values are labelled as the y section',
  );
});

test('biconic lens with Rx != Ry: two foci, each at the thick-lens back focus of its section', async () => {
  const n = await index('N-BK7'),
    t = 5;
  const fy = backFocus([
      {c: 1 / 40, t, n},
      {c: 0, t: 0, n: 1},
    ]).bfl,
    fx = backFocus([
      {c: 1 / 80, t, n},
      {c: 0, t: 0, n: 1},
    ]).bfl;
  const at = gap =>
    system({
      surfaces: [
        {id: 's1', type: 'BICONICX', radius: 40, thickness: t, material: 'N-BK7', params: [80, 0]},
        {id: 's2', thickness: gap},
      ],
    });
  const py = points(await trace(at(fy))),
    px = points(await trace(at(fx)));
  assert.ok(extent(py, 1) < 1e-6, `y focus: y extent ${extent(py, 1)}`);
  assert.ok(extent(py, 0) > 0.04, `y focus: x still converging ${extent(py, 0)}`);
  assert.ok(extent(px, 0) < 1e-6, `x focus: x extent ${extent(px, 0)}`);
  assert.ok(extent(px, 1) > 0.04, `x focus: y diverging again ${extent(px, 1)}`);
});

test("ideal lens (PARAXIAL): zero RMS at f, image height f tan(theta), and 1/s' = 1/f + 1/s", async () => {
  const f = 100;
  const lens = system({
    epd: 20,
    fields: [
      {x: 0, y: 0, weight: 1},
      {x: 0, y: 5, weight: 1},
      {x: 3, y: 0, weight: 1},
    ],
    surfaces: [{id: 'lens', type: 'PARAXIAL', thickness: f, params: [f, 1]}],
  });
  const axial = await trace(lens, 0);
  assert.ok(axial.metrics.rms < 1e-12, `on-axis RMS ${axial.metrics.rms}`);
  near(axial.metrics.efl, f, 1e-9, 'EFL');
  const y5 = await trace(lens, 1),
    x3 = await trace(lens, 2);
  assert.ok(y5.metrics.rms < 1e-12 && x3.metrics.rms < 1e-12, 'off-axis RMS is zero');
  near(Math.abs(y5.metrics.centroid[1]), f * Math.tan((5 * Math.PI) / 180), 1e-9, 'image height, 5 deg in y');
  near(Math.abs(x3.metrics.centroid[0]), f * Math.tan((3 * Math.PI) / 180), 1e-9, 'image height, 3 deg in x');
  // Finite conjugate: object 300 in front (s = -300), image at s' = 1/(1/f + 1/s) = 150, m = s'/s = -0.5.
  const s = -300,
    sp = 1 / (1 / f + 1 / s);
  near(sp, 150, 1e-12, 'thin-lens equation');
  const finite = system({
    epd: 20,
    object: -s,
    fieldType: 1,
    fields: [
      {x: 0, y: 0, weight: 1},
      {x: 0, y: 10, weight: 1},
    ],
    surfaces: [{id: 'lens', type: 'PARAXIAL', thickness: sp, params: [f, 1]}],
  });
  const a = await trace(finite, 0),
    b = await trace(finite, 1);
  assert.ok(
    a.metrics.rms < 1e-9 && b.metrics.rms < 1e-9,
    `finite-conjugate RMS ${a.metrics.rms}, ${b.metrics.rms}`,
  );
  near(b.metrics.centroid[1], (10 * sp) / s, 1e-9, 'image height = m h');
});

test('ideal lens: wavefront, MTF, PSF and the wavefront metric are refused; transmission lists it without loss', async () => {
  const lens = system({
    epd: 20,
    surfaces: [{id: 'lens', type: 'PARAXIAL', thickness: 100, params: [100, 1]}],
  });
  for (const [operation, options] of [
    ['wavefront', {}],
    ['mtf', {frequencies: [10]}],
    ['diffraction', {}],
  ])
    await assert.rejects(wb.execute({operation, design: lens, options}), /ideal lens/, operation);
  await assert.rejects(
    wb.engine.request({
      action: 'merit',
      design: lens,
      options: {fields: [0], metric: 'wavefront', pupilSampling: 'gaussian'},
    }),
    /ideal lens/,
  );
  const t = await wb.execute({operation: 'transmission', design: lens, options: {rings: 3, arms: 6}});
  const row = t.fields[0].wavelengths[0];
  const entry = row.ledger.find(e => e.id === 'lens');
  assert.equal(entry.kind, 'ideal lens');
  assert.equal(entry.transmittance, 1);
  near(row.total, 1, 1e-12, 'no loss in air through an ideal lens');
});

test('ZMX export then import, and the native format, return the same surfaces; hand-written ZMX loads', async () => {
  const d = system({
    epd: 4,
    surfaces: [
      {
        id: 's1',
        type: 'TOROIDAL',
        radius: 40,
        conic: -0.5,
        thickness: 5,
        material: 'N-BK7',
        params: [25, 0, 1e-5, -2e-8],
      },
      {id: 's2', type: 'BICONICX', radius: -60, conic: 0.2, thickness: 10, params: [-90, -0.4]},
      {id: 's3', type: 'PARAXIAL', thickness: 40, params: [80, 1]},
    ],
  });
  const keep = s => ({
    type: s.type,
    radius: s.radius,
    conic: s.conic,
    thickness: s.thickness,
    params: s.params,
    material: s.material,
  });
  const zmx = importDesign(exportDesign(d, 'zmx'), 'x.zmx');
  assert.deepEqual(zmx.surfaces.map(keep), d.surfaces.map(keep));
  const native = importDesign(exportDesign(d, 'native'), 'x.optics.json');
  assert.deepEqual(native.surfaces, d.surfaces);

  // Records as ZMX files writes them (see the Cylinder/Toroid/Telecentric samples):
  // PARM 0, and toroidal XDAT with no Zernike terms.
  const text = [
    'VERS 140522 7 36720',
    'MODE SEQ',
    'NAME hand',
    'UNIT MM X W X CM MR CPMM',
    'ENPD 4',
    'GCAT SCHOTT',
    'RAIM 0 0 1 1 0 0 0 0 0',
    'FTYP 0 0 1 1 0 0 0',
    'XFLN 0',
    'YFLN 0',
    'FWGN 1',
    'WAVM 1 0.5875618 1',
    'PWAV 1',
    'SURF 0',
    '  TYPE STANDARD',
    '  CURV 0.0 0 0 0 0 ""',
    '  DISZ INFINITY',
    'SURF 1',
    '  STOP',
    '  TYPE TOROIDAL',
    '  CURV 2.0E-2 0 0 0 0 ""',
    '  PARM 0 0',
    '  PARM 1 1.0E+5',
    '  PARM 2 0',
    '  XDAT 1 0.000000000000E+000 0 0 1.000000000000E+000 0.000000000000E+000 0 ""',
    '  XDAT 2 1.000000000000E+002 0 0 1.000000000000E+000 0.000000000000E+000 0 ""',
    '  DISZ 5',
    '  GLAS N-BK7 0 0 0 0 0 0 0 0 0 0',
    '  DIAM 5 0 0 0 1 ""',
    'SURF 2',
    '  TYPE BICONICX',
    '  CURV -1.0E-2 0 0 0 0 ""',
    '  PARM 1 -2.0E+2',
    '  PARM 2 0',
    '  DISZ 10',
    '  DIAM 5 0 0 0 1 ""',
    'SURF 3',
    '  TYPE PARAXIAL',
    '  CURV 0.0 0 0.0 0.0 0',
    '  PARM 1 1.0E+2',
    '  PARM 2 1',
    '  DISZ 50',
    '  DIAM 5 0 0 0 1 ""',
    'SURF 4',
    '  TYPE STANDARD',
    '  CURV 0.0 0 0 0 0 ""',
    '  DISZ 0',
    '',
  ].join('\r\n');
  const hand = importDesign(text, 'hand.zmx');
  assert.deepEqual(
    hand.surfaces.slice(1, 4).map(s => [s.type, s.params[0], s.params[1]]),
    [
      ['TOROIDAL', 1e5, 0],
      ['BICONICX', -200, 0],
      ['PARAXIAL', 100, 1],
    ],
  );
  assert.deepEqual(
    (await wb.execute({operation: 'validate', design: hand})).description.compatibilityIssues.filter(
      i => i.severity === 'error',
    ),
    [],
  );
  assert.ok((await trace(hand)).metrics.launched > 0);
  // Zernike terms on a toroid are not modelled: they block the design.
  const zernike = importDesign(
    text.replace('XDAT 1 0.000000000000E+000', 'XDAT 1 4.000000000000E+000'),
    'z.zmx',
  );
  assert.ok(
    (await wb.execute({operation: 'validate', design: zernike})).description.compatibilityIssues.some(
      i => i.severity === 'error' && /Zernike/.test(i.message),
    ),
  );
});

test('describe, inspect and catalog name the new types and their parameters', async () => {
  const d = system({
    surfaces: [
      {id: 's1', type: 'TOROIDAL', radius: 40, thickness: 5, material: 'N-BK7', params: [25]},
      {id: 's2', type: 'BICONICX', radius: -60, thickness: 10, params: [-90, -0.4]},
      {id: 's3', type: 'PARAXIAL', thickness: 40, params: [80, 1]},
    ],
  });
  const described = (await wb.execute({operation: 'describe', design: d})).surfaces;
  assert.deepEqual(described[1].shape, {radiusX: 25, yTerms: [0, 0, 0, 0, 0, 0, 0]});
  assert.deepEqual(described[2].shape, {radiusX: -90, conicX: -0.4});
  assert.deepEqual(described[3].shape, {focalLength: 80, opdMode: 1});
  const {surfaceTypes} = await wb.execute({operation: 'catalog'});
  for (const type of ['TOROIDAL', 'BICONICX', 'PARAXIAL']) assert.ok(surfaceTypes[type], type);
  const inspected = await wb.execute({operation: 'inspect', design: d});
  assert.equal(inspected.valid, true);
  assert.deepEqual(
    inspected.surfaces.map(s => [s.id, s.type]),
    [
      ['s1', 'TOROIDAL'],
      ['s2', 'BICONICX'],
      ['s3', 'PARAXIAL'],
    ],
  );
});

test('crossed cylinders: MTF uses the x and y working f-numbers, matches the diffraction limit of each, and notes the orientation', async () => {
  // Cylinder A (power in y), then cylinder B (power in x) placed so both foci meet.
  const n = await index('N-BK7'),
    t = 3,
    gap = 10,
    RA = 50;
  const y = backFocus([
    {c: 1 / RA, t, n},
    {c: 0, t: gap, n: 1},
    {c: 0, t, n},
    {c: 0, t: 0, n: 1},
  ]).bfl;
  // In x, A is a plate and B a plano-convex lens: back focus R/(n-1) - t/n.
  const RB = (n - 1) * (y + t / n);
  const d = system({
    epd: 2,
    fields: [
      {x: 0, y: 0, weight: 1},
      {x: 0.2, y: 0, weight: 1},
    ],
    surfaces: [
      {id: 'a1', type: 'TOROIDAL', radius: RA, thickness: t, material: 'N-BK7', params: [0]},
      {id: 'a2', thickness: gap},
      {id: 'b1', type: 'BICONICX', radius: 0, thickness: t, material: 'N-BK7', params: [RB, 0]},
      {id: 'b2', thickness: y},
    ],
  });
  const fy = backFocus([
      {c: 1 / RA, t, n},
      {c: 0, t: gap, n: 1},
      {c: 0, t, n},
      {c: 0, t: 0, n: 1},
    ]).efl,
    fx = RB / (n - 1);
  const m = await wb.execute({operation: 'mtf', design: d, options: {frequencies: [5, 10, 15], numRays: 64}});
  const w = m.fields[0].wavelengths[0];
  near(w.workingFNumberY, fy / 2, 1e-3 * (fy / 2), 'y working f-number ~ fy / EPD');
  near(w.workingFNumberX, fx / 2, 1e-3 * (fx / 2), 'x working f-number ~ fx / EPD');
  const circ = nu => (nu >= 1 ? 0 : (2 / Math.PI) * (Math.acos(nu) - nu * Math.sqrt(1 - nu * nu)));
  [5, 10, 15].forEach((nu, i) => {
    near(m.fields[0].tangential[i], circ(nu * D * 1e-3 * (fy / 2)), 0.005, `tangential ${nu}`);
    near(m.fields[0].sagittal[i], circ(nu * D * 1e-3 * (fx / 2)), 0.005, `sagittal ${nu}`);
  });
  assert.ok(/toroidal or biconic/.test(m.fields[1].orientation ?? ''), 'orientation note on the x field');
  // A single cylinder has no focus in x: refused.
  const single = system({
    surfaces: [
      {id: 's1', type: 'TOROIDAL', radius: 50, thickness: 5, material: 'N-BK7', params: [0]},
      {id: 's2', thickness: 90},
    ],
  });
  await assert.rejects(
    wb.execute({operation: 'mtf', design: single, options: {frequencies: [5]}}),
    /no focus in x/,
  );
});

test('flipping an element with a toroidal face twice restores it; rescale scales the new lengths', () => {
  const part = {
    surfaces: [
      {id: 'o'},
      {
        id: 'c1',
        type: 'TOROIDAL',
        radius: 40,
        conic: -0.5,
        thickness: 5,
        material: 'N-BK7',
        params: [25, 0, 1e-5, 0, 0, 0, 0, 0],
      },
      {
        id: 'c2',
        type: 'BICONICX',
        radius: -60,
        conic: 0.2,
        thickness: 3,
        material: 'AIR',
        params: [-90, -0.4, 0, 0, 0, 0, 0, 0],
      },
      {id: 'i'},
    ],
  };
  const once = componentSurfaces(part, {flip: true});
  assert.deepEqual(
    once.map(s => [s.id, s.radius, s.params[0], s.params[1], s.params[2]]),
    [
      ['c2', 60, 90, -0.4, 0],
      ['c1', -40, -25, 0, -1e-5],
    ],
  );
  const twice = componentSurfaces({surfaces: [{}, ...once, {}]}, {flip: true});
  assert.deepEqual(
    twice.map(s => [s.id, s.radius, s.conic, s.params, s.material]),
    part.surfaces.slice(1, 3).map(s => [s.id, s.radius, s.conic, s.params, s.material]),
  );
  const k = 10;
  const scaled = rescale(
    [
      ...part.surfaces
        .slice(1, 3)
        .map(s => ({...s, semiDiameter: 5, aperture: {type: 'none', min: 0, max: 5, x: 5, y: 5}})),
      {
        type: 'PARAXIAL',
        radius: 0,
        conic: 0,
        thickness: 50,
        semiDiameter: 5,
        params: [80, 1, 0, 0, 0, 0, 0, 0],
        aperture: {type: 'none', min: 0, max: 5, x: 5, y: 5},
      },
    ],
    k,
  );
  assert.deepEqual(scaled[0].params.slice(0, 3), [250, 0, 1e-5 * k ** -3]);
  assert.deepEqual(scaled[1].params.slice(0, 2), [-900, -0.4]);
  assert.deepEqual(scaled[2].params.slice(0, 2), [800, 1]);
});

test('variables and edits for radiusX, curvatureX, conicX and focalLength; solves use the y section and the ideal lens power', async () => {
  const d = system({
    epd: 10,
    surfaces: [
      {id: 't', type: 'TOROIDAL', radius: 40, thickness: 5, material: 'N-BK7', params: [25]},
      {id: 'b', type: 'BICONICX', radius: -60, thickness: 10, params: [-90, -0.4]},
      {id: 'p', type: 'PARAXIAL', thickness: 40, params: [80, 1]},
    ],
  });
  const v = (id, property) => ({target: 'surface', id, property, min: -1000, max: 1000});
  assert.equal(readVariable(d, v('t', 'radiusX')).value, 25);
  assert.equal(readVariable(d, {...v('b', 'curvatureX'), min: -1, max: 1}).value, -1 / 90);
  assert.equal(readVariable(d, {...v('b', 'conicX'), min: -5, max: 5}).value, -0.4);
  assert.equal(readVariable(d, v('p', 'focalLength')).value, 80);
  assert.throws(() => readVariable(d, v('p', 'conicX')), /BICONICX/);
  const changed = setVariable(
    setVariable(d, v('p', 'focalLength'), 50),
    {...v('b', 'curvatureX'), min: -1, max: 1},
    0,
  );
  assert.deepEqual(changed.surfaces[3].params.slice(0, 2), [50, 1]);
  assert.equal(changed.surfaces[2].params[0], 0);
  const edited = patchDesign(d, [
    {target: 'surface', id: 't', radiusX: 30},
    {target: 'surface', id: 'p', focalLength: 60},
  ]);
  assert.equal(edited.surfaces[1].params[0], 30);
  assert.equal(edited.surfaces[3].params[0], 60);
  assert.throws(() => patchDesign(d, [{target: 'surface', id: 'p', radiusX: 3}]), /TOROIDAL or BICONICX/);
  // Paraxial model of the solves: ideal lens power 1/f; toroid and biconic by their y curvature.
  const ideal = system({epd: 10, surfaces: [{id: 'p', type: 'PARAXIAL', thickness: 100, params: [100, 1]}]});
  near(
    paraxialEfl(ideal, () => 1),
    100,
    1e-12,
    'ideal lens',
  );
  const n = await index('N-BK7');
  const cyl = system({
    surfaces: [
      {id: 's1', type: 'TOROIDAL', radius: 50, thickness: 5, material: 'N-BK7', params: [0]},
      {id: 's2', thickness: 90},
    ],
  });
  near(
    paraxialEfl(cyl, m => (m === 'N-BK7' ? n : 1)),
    50 / (n - 1),
    1e-9,
    'cylinder y-section EFL',
  );
  // A short optimisation of the ideal lens focal length onto a fixed image plane at 100.
  const result = await wb.execute({
    operation: 'optimize',
    design: patchDesign(ideal, [{target: 'surface', id: 'p', focalLength: 90}]),
    variables: [{target: 'surface', id: 'p', property: 'focalLength', min: 50, max: 150}],
    objective: {metric: 'rms', fields: 'all'},
    options: {rings: 4, pupilSampling: 'gaussian'},
    algorithm: 'dls',
    maxEvaluations: 40,
  });
  near(result.bestDesign.surfaces[1].params[0], 100, 1e-3, 'optimised focal length');
});

test('geometry: the edge thickness of a biconic element is the smallest around the rim', () => {
  const d = system({
    epd: 10,
    surfaces: [
      {
        id: 's1',
        type: 'BICONICX',
        radius: 40,
        thickness: 5,
        material: 'N-BK7',
        params: [80, 0],
        semiDiameter: 10,
      },
      {id: 's2', thickness: 90, semiDiameter: 10},
    ],
  });
  const e = sequentialGeometry(d).elements[0];
  near(e.edge, 5 - biconicSag({radius: 40, conic: 0, params: [80, 0]}, 0, 10), 1e-12, 'edge at the y rim');
});

test('existing designs: the doublet preset gives bit-identical results to 0.16.0', async () => {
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
    transmission: [
      [0.8984295976175114, 0.9019464887630527, 0.9026439257577186],
      [0.8984226687635269, 0.901940245194158, 0.9026375452067398],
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
  now.transmission = (
    await wb.execute({operation: 'transmission', design: d, options: {rings: 3, arms: 6}})
  ).fields.map(f => f.wavelengths.map(x => x.total));
  assert.deepEqual(now, before);
});
