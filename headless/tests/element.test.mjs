// Sequential element decentre/tilt (coordinate breaks inserted on a copy),
// checked against independent exact tracing and analytic results.
import test from 'node:test';
import assert from 'node:assert/strict';
import {Workbench} from '../headless/api.mjs';
import {createDesign, patchDesign} from '../headless/design.mjs';
import {perturbElement, mapCompensators} from '../headless/perturb.mjs';
import {sequentialGeometry} from '../headless/geometry.mjs';
import {
  NBK7,
  sellmeier,
  hexapolar,
  onAxisSpot,
  rmsAboutCentroid,
  tiltedNormalX,
  plateDisplacement,
} from './helpers/reference-optics.mjs';
import {achromatPair} from './helpers/designs.mjs';

const near = (actual, expected, tolerance, label) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: ${actual} vs ${expected}`);
const n = sellmeier(NBK7, 0.5875618);
const mono = [
  {
    target: 'system',
    wavelengths: [{value: 0.5875618, weight: 1}],
    primary: 0,
    fields: [{x: 0, y: 0, weight: 1}],
  },
];
/** Singlet focusing through a 5 mm N-BK7 plate (p1..p2) that starts 25 mm after the lens front vertex. */
const plateSystem = () =>
  patchDesign(createDesign({preset: 'singlet'}), [
    ...mono,
    {target: 'surface', id: 's2', thickness: 20},
    {target: 'surface', op: 'add', id: 'p1', before: 'image', thickness: 5, material: 'N-BK7'},
    {target: 'surface', op: 'add', id: 'p2', before: 'image', thickness: 21.6333, material: 'AIR'},
  ]);
const lensSurfaces = [
  {z0: 0, c: 1 / 50, k: 0, n},
  {z0: 5, c: -1 / 50, k: 0, n: 1},
];
const centroidY = rows => rows.reduce((a, r) => a + r[1], 0) / rows.length;

test('tilted plate: image shift and spot equal exact tracing and the analytic plate displacement', async () => {
  const wb = new Workbench();
  try {
    const nominal = await wb.execute({
      operation: 'trace',
      design: plateSystem(),
      options: {rings: 8},
      full: true,
    });
    for (const alpha of [5, -3]) {
      const full = await wb.execute({
        operation: 'trace',
        design: patchDesign(plateSystem(), [{target: 'element', from: 'p1', to: 'p2', tilt: [alpha, 0, 0]}]),
        options: {rings: 8},
        full: true,
      });
      const N = tiltedNormalX(alpha);
      const rows = onAxisSpot({
        surfaces: [
          ...lensSurfaces,
          {point: [0, 0, 25], normal: N, n},
          {point: [0, 5 * N[1], 25 + 5 * N[2]], normal: N, n: 1},
        ],
        zImage: 51.6333,
        pupilRadius: 5,
        pupil: hexapolar(8),
      });
      near(full.metrics.rms, rmsAboutCentroid(rows), 1e-12, `RMS at ${alpha} deg`);
      near(full.metrics.centroid[1], centroidY(rows), 1e-12, `centroid at ${alpha} deg`);
      // The chief ray (pupil centre) travels along the axis: its shift is exact.
      const chief = full.paths[5].points.at(-1);
      near(chief[1], -plateDisplacement(5, n, alpha), 1e-12, `chief-ray shift at ${alpha} deg`);
      // Pivot at the plate front vertex; downstream (image) vertex restored.
      const image = full.surfaces.at(-1).vertex,
        nominalImage = nominal.surfaces.at(-1).vertex;
      image.forEach((v, i) => near(v, nominalImage[i], 1e-12, 'image vertex restored'));
      const rear = full.surfaces.at(-2).vertex;
      [0, -5 * Math.sin((alpha * Math.PI) / 180), 25 + 5 * Math.cos((alpha * Math.PI) / 180)].forEach(
        (v, i) => near(rear[i], v, 1e-12, 'plate rear vertex'),
      );
    }
    // Decentring an unbounded plate changes nothing.
    const decentred = await wb.execute({
      operation: 'trace',
      design: patchDesign(plateSystem(), [{target: 'element', from: 'p1', to: 'p2', decenter: [0.3, -0.7]}]),
      options: {rings: 8},
    });
    near(decentred.metrics.rms, nominal.metrics.rms, 1e-14, 'decentred plate RMS');
    near(decentred.metrics.centroid[1], nominal.metrics.centroid[1], 1e-14, 'decentred plate centroid');
  } finally {
    await wb.close();
  }
});

test('combined tilts follow the rx * ry * rz convention (exact tracing with the composed normal)', async () => {
  const wb = new Workbench();
  try {
    const [a, b] = [4, -2.5].map(deg => (deg * Math.PI) / 180);
    const result = await wb.execute({
      operation: 'trace',
      design: patchDesign(plateSystem(), [{target: 'element', from: 'p1', to: 'p2', tilt: [4, -2.5, 30]}]),
      options: {rings: 6},
    });
    // rx(a) ry(b) rz(c) applied to z = (sin b, -sin a cos b, cos a cos b); rz does not move a plane normal.
    const N = [Math.sin(b), -Math.sin(a) * Math.cos(b), Math.cos(a) * Math.cos(b)];
    const rows = onAxisSpot({
      surfaces: [
        ...lensSurfaces,
        {point: [0, 0, 25], normal: N, n},
        {point: [5 * N[0], 5 * N[1], 25 + 5 * N[2]], normal: N, n: 1},
      ],
      zImage: 51.6333,
      pupilRadius: 5,
      pupil: hexapolar(6),
    });
    near(result.metrics.rms, rmsAboutCentroid(rows), 1e-12, 'RMS');
    near(result.metrics.centroid[0], rows.reduce((s, r) => s + r[0], 0) / rows.length, 1e-12, 'centroid x');
    near(result.metrics.centroid[1], centroidY(rows), 1e-12, 'centroid y');
  } finally {
    await wb.close();
  }
});

test('decentred lens: spot equals exact tracing; the chief ray lands at the decentre (paraxial focal point)', async () => {
  const wb = new Workbench();
  try {
    let design = patchDesign(createDesign({preset: 'singlet'}), [
      ...mono,
      {target: 'surface', op: 'add', id: 'stop', before: 's1', thickness: 5, material: 'AIR', stop: true},
    ]);
    const bfl = (await wb.execute({operation: 'trace', design, options: {rings: 4}})).metrics.bfl;
    design = patchDesign(design, [{target: 'surface', id: 's2', thickness: bfl}]);
    for (const [dx, dy] of [
      [0, 0.5],
      [-0.3, 0.2],
    ]) {
      const full = await wb.execute({
        operation: 'trace',
        design: patchDesign(design, [{target: 'element', from: 's1', to: 's2', decenter: [dx, dy]}]),
        options: {rings: 8},
        full: true,
      });
      const rows = onAxisSpot({
        surfaces: [
          {z0: 5, c: 1 / 50, k: 0, n, decenter: [dx, dy]},
          {z0: 10, c: -1 / 50, k: 0, n: 1, decenter: [dx, dy]},
        ],
        zImage: 10 + bfl,
        pupilRadius: 5,
        pupil: hexapolar(8),
      });
      near(full.metrics.rms, rmsAboutCentroid(rows), 1e-12, 'RMS');
      near(full.metrics.centroid[0], rows.reduce((s, r) => s + r[0], 0) / rows.length, 1e-12, 'centroid x');
      near(full.metrics.centroid[1], centroidY(rows), 1e-12, 'centroid y');
      const chief = full.paths[5].points.at(-1),
        shift = Math.hypot(dx, dy);
      near(
        Math.hypot(chief[0], chief[1]),
        shift,
        1e-3 * shift,
        'chief ray at the decentred focal point (third-order residual)',
      );
    }
  } finally {
    await wb.close();
  }
});

test('zero perturbation is exact; geometry is evaluated on the equivalent layout; downstream design is restored', async () => {
  const wb = new Workbench();
  try {
    const design = achromatPair();
    const zero = perturbElement(design, {from: 's4', to: 's6'});
    assert.equal(zero.surfaces.length, design.surfaces.length + 3);
    assert.equal(design.surfaces.length, 8, 'input unchanged');
    const [a, b] = await Promise.all(
      [design, zero].map(d =>
        wb.execute({
          operation: 'trace',
          design: d,
          options: {rings: 6, pupilSampling: 'gaussian', fields: 'all'},
        }),
      ),
    );
    b.fields.forEach((f, i) => assert.equal(f.metrics.rms, a.fields[i].metrics.rms));
    const tilted = perturbElement(design, {from: 's4', to: 's6'}, {dx: 0.1, ty: 0.5});
    const [g0, g1] = [design, tilted].map(sequentialGeometry);
    assert.equal(g1.supported, true);
    g0.elements.forEach((e, i) => near(g1.elements[i].edge, e.edge, 1e-12, `edge ${e.from}`));
    near(g1.totalTrack, g0.totalTrack, 1e-12, 'track');
    const cb = tilted.surfaces.filter(s => s.type === 'COORDBRK');
    assert.deepEqual(
      cb.map(s => s.params.slice(0, 6)),
      [
        [0.1, 0, 0, 0.5, 0, 0],
        [0, 0, 0, 0, 0, 0],
        [-0.1, 0, 0, -0.5, 0, 1],
      ],
    );
    assert.equal(tilted.surfaces.find(s => s.id === 's6').thickness, 0);
    near(cb[1].thickness, -8.5, 1e-12, 'return to pivot');
    near(cb[2].thickness, 8.5 + 43.7077, 1e-12, 'restore + original gap');
  } finally {
    await wb.close();
  }
});

test('element edits are validated and transactional', () => {
  const design = achromatPair();
  for (const edit of [
    {target: 'element', from: 's6', to: 's4', tilt: [1, 0, 0]},
    {target: 'element', from: 'object', to: 's2', tilt: [1, 0, 0]},
    {target: 'element', from: 's5', to: 'image', tilt: [1, 0, 0]},
    {target: 'element', from: 's1', to: 'nope', tilt: [1, 0, 0]},
    {target: 'element', from: 's1', to: 's2'},
    {target: 'element', from: 's1', to: 's2', tilt: [95, 0, 0]},
    {target: 'element', from: 's1', to: 's2', decenter: [1]},
  ])
    assert.throws(
      () => patchDesign(design, [edit]),
      e => e.code === 'INVALID_EDIT',
      JSON.stringify(edit),
    );
  const once = patchDesign(design, [{target: 'element', from: 's1', to: 's3', tilt: [0.5, 0, 0]}]);
  assert.throws(
    () => patchDesign(once, [{target: 'element', from: 's1', to: 's3', decenter: [0, 0.1]}]),
    /already carries/,
  );
  assert.throws(
    () => patchDesign(once, [{target: 'element', from: 's1', to: 's4', decenter: [0, 0.1]}]),
    /coordinate break/,
  );
  assert.throws(
    () => patchDesign(createDesign(), [{target: 'element', from: 's1', to: 's2', tilt: [1, 0, 0]}]),
    /sequential/,
  );
});

test('compensators on the gap after a perturbed element act on the restoring break, along the system axis', () => {
  const tilted = perturbElement(achromatPair(), {from: 's4', to: 's6'}, {tx: 0.2});
  const {variables, offsets} = mapCompensators(tilted, [
    {target: 'surface', id: 's6', property: 'thickness', min: 40, max: 48},
    {target: 'surface', id: 's3', property: 'thickness', min: 2, max: 9},
  ]);
  assert.deepEqual(variables[0], {
    target: 'surface',
    id: 's4..s6~cb2b',
    property: 'thickness',
    min: 48.5,
    max: 56.5,
  });
  assert.deepEqual(offsets, [8.5, 0]);
  assert.equal(variables[1].id, 's3');
});

test('element tolerances: symmetric decentre sensitivity, mapped compensators, reproducible across workers', async () => {
  const one = new Workbench({pythonWorkers: 1}),
    four = new Workbench({pythonWorkers: 4});
  try {
    const spec = {
      operation: 'tolerance',
      design: achromatPair(),
      objective: {fields: 'all'},
      options: {rings: 5, pupilSampling: 'gaussian', arms: 12},
      trials: 6,
      seed: 4,
      tolerances: [
        {target: 'element', from: 's4', to: 's6', property: 'decenter.x', delta: 0.05},
        {target: 'element', from: 's4', to: 's6', property: 'tilt.x', delta: 0.1, distribution: 'normal'},
        {target: 'element', from: 's1', to: 's3', property: 'decenter.y', delta: 0.05},
        {target: 'surface', id: 's2', property: 'radius', relative: 0.002},
      ],
      compensators: [{target: 'surface', id: 's6', property: 'thickness', min: 40, max: 48}],
      compensation: {maxEvaluations: 8},
    };
    const [a, b] = [await one.execute(spec), await four.execute(spec)];
    const strip = v =>
      JSON.parse(
        JSON.stringify(v, (k, x) => (['timing', 'elapsedMs', 'engineMs'].includes(k) ? undefined : x)),
      );
    assert.deepEqual(strip(b), strip(a));
    // Fields lie along y, so the system is mirror-symmetric in x.
    const dx = a.sensitivity.find(s => s.target === 'element' && s.property === 'decenter.x');
    near(dx.plus.value, dx.minus.value, 1e-12 * dx.plus.value, 'x-decentre symmetry');
    assert.ok(dx.worstChange > 0);
    for (const row of [...a.sensitivity.flatMap(s => [s.plus, s.minus]), ...a.monteCarlo.worstTrials])
      assert.ok(row.compensators[0] >= 40 && row.compensators[0] <= 48, JSON.stringify(row.compensators));
    assert.match(a.assumptions, /element decentres\/tilts/);
    assert.match(a.warnings[0], /paraxial ray aiming/, 'the s1..s3 element carries the stop');
    const rearOnly = await one.execute({...spec, tolerances: spec.tolerances.slice(0, 2), trials: 0});
    assert.equal(rearOnly.warnings, undefined);
    await assert.rejects(
      one.execute({
        ...spec,
        tolerances: [
          {target: 'element', from: 's1', to: 's3', property: 'tilt.x', delta: 0.1},
          {target: 'element', from: 's3', to: 's5', property: 'tilt.y', delta: 0.1},
        ],
      }),
      /overlap/,
    );
    await assert.rejects(
      one.execute({
        ...spec,
        tolerances: [{target: 'element', from: 's1', to: 's3', property: 'spin', delta: 0.1}],
      }),
      e => e.code === 'INVALID_SEARCH',
    );
  } finally {
    await one.close();
    await four.close();
  }
});
