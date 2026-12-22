// Mechanical layout: mounts on placed parts and lens objects, oriented-box
// overlaps, layout limits in searches, the placements table for CAD, coatings
// defined by value, and the NSC report.
import test from 'node:test';
delete process.env.OWB_CATALOG_DIR;
import assert from 'node:assert/strict';
import {Workbench} from '../headless/api.mjs';
import {createDesign, describeDesign, patchDesign} from '../headless/design.mjs';
import {extractComponent} from '../headless/component.mjs';
import {nscEnvelope, crossesMountWall} from '../headless/envelope.mjs';
import {PARTS, vendorZmx} from './helpers/vendor-zmx.mjs';

const near = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b}`);
const singlet = () => createDesign({preset: 'nsc-singlet'});
const pcx50 = () =>
  extractComponent({text: vendorZmx(PARTS['SYN-PCX-50.zmx']), filename: 'SYN-PCX-50.zmx'}).component;
const apertures = o =>
  ['Front clear radius', 'Front edge radius', 'Rear clear radius', 'Rear edge radius'].map(
    n => o.parameters.find(p => p.name === n).value,
  );
// The preset lens at z = 40 in a Ø14 mm mount, and SYN-PCX-50 at z = 10 in a Ø30 mm mount.
const mounted = () =>
  patchDesign(singlet(), [
    {target: 'object', id: 2, position: [0, 0, 40, 0, 0, 0]},
    {target: 'mount', id: 2, mount: {outerDiameter: 14, bore: 8, length: 5, offset: -1}},
    {
      target: 'component',
      op: 'add',
      component: pcx50(),
      position: [0, 0, 10, 0, 0, 0],
      mount: {outerDiameter: 30, bore: 22, length: 8, offset: -1},
    },
  ]);

test('mounts belong to a part group, cap the lens apertures at the bore and are removed with it', () => {
  const design = mounted(),
    d = describeDesign(design);
  assert.deepEqual(
    d.mounts.map(m => [m.frame, m.objects, m.mount.outerDiameter]),
    [
      [2, [2], 14],
      [4, [4, 5], 30],
    ],
  );
  // Light outside the bore is blocked: apertures are at most the bore radius.
  assert.deepEqual(apertures(d.objects.find(o => o.id === 2)), [4, 4, 4, 4]);
  assert.deepEqual(apertures(d.objects.find(o => o.id === 5)), [11, 11, 11, 11]);
  assert.throws(
    () =>
      patchDesign(design, [
        {target: 'mount', id: 5, mount: {outerDiameter: 30, bore: 22, length: 8, offset: 0}},
      ]),
    /belongs to the group "SYN-PCX-50"; set the mount on its frame, object 4/,
  );
  assert.throws(
    () =>
      patchDesign(design, [
        {target: 'mount', id: 3, mount: {outerDiameter: 5, bore: 6, length: 1, offset: 0}},
      ]),
    /0 < bore < outerDiameter/,
  );
  assert.throws(
    () => patchDesign(design, [{target: 'mount', id: 3, mount: {outerDiameter: 5, bore: 4, length: 1}}]),
    /mount.offset is required/,
  );
  assert.throws(
    () => patchDesign(design, [{target: 'object', op: 'remove', id: 5}]),
    /belongs to the group "SYN-PCX-50"/,
  );
  // A mount can hold further objects, for example a doublet built from two lens objects.
  const held = patchDesign(design, [
    {target: 'object', op: 'add', type: 'NSC_SLEN', position: [0, 0, 43, 0, 0, 0], material: 'N-BK7'},
    {target: 'mount', op: 'remove', id: 2},
    {target: 'mount', id: 2, objects: [6], mount: {outerDiameter: 14, bore: 8, length: 9, offset: -1}},
  ]);
  assert.deepEqual(describeDesign(held).mounts.find(m => m.frame === 2).objects, [2, 6]);
  assert.deepEqual(apertures(describeDesign(held).objects.find(o => o.id === 6)), [4, 4, 4, 4]);
  assert.throws(
    () =>
      patchDesign(design, [
        {target: 'mount', id: 3, objects: [5], mount: {outerDiameter: 5, bore: 4, length: 1, offset: 0}},
      ]),
    /Object 5 already belongs to the group "SYN-PCX-50"/,
  );
  // Removing a mount drops a group that only held it; removing a part removes its group.
  const unmounted = patchDesign(design, [{target: 'mount', op: 'remove', id: 2}]);
  assert.deepEqual(
    describeDesign(unmounted).mounts.map(m => m.frame),
    [4],
  );
  assert.equal(unmounted.nscComponents.length, 1);
  const removed = patchDesign(design, [{target: 'component', op: 'remove', id: 4}]);
  assert.deepEqual(
    describeDesign(removed).objects.map(o => o.type),
    ['NSC_SR2A', 'NSC_SLEN', 'NSC_DETE'],
  );
  assert.deepEqual(
    describeDesign(removed).mounts.map(m => m.frame),
    [2],
  );
});

test('overlaps use boxes aligned with each part: a tilted plate does not swallow its neighbours', () => {
  const c = Math.SQRT1_2,
    R = [
      [1, 0, 0],
      [0, c, -c],
      [0, c, c],
    ]; // 45° about x; columns are the local axes
  const corners = (origin, rotation, half) =>
    [
      [-1, -1, -1],
      [1, -1, -1],
      [1, 1, -1],
      [-1, 1, -1],
      [-1, -1, 1],
      [1, -1, 1],
      [1, 1, 1],
      [-1, 1, 1],
    ].map(s =>
      [0, 1, 2].map(k => origin[k] + [0, 1, 2].reduce((sum, j) => sum + rotation[k][j] * s[j] * half[j], 0)),
    );
  const identity = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  const plate = {
    object: 1,
    type: 'NSC_RBLK',
    comment: 'plate',
    origin: [0, 0, 0],
    rotation: R,
    lines: [corners([0, 0, 0], R, [5, 5, 0.5])],
  };
  const cube = at => ({
    object: 2,
    type: 'NSC_RBLK',
    comment: 'cube',
    origin: at,
    rotation: identity,
    lines: [corners(at, identity, [0.5, 0.5, 0.5])],
  });
  // (0, 3, -3) lies 4.24 mm from the plate's mid-plane, inside its axis-aligned box.
  assert.deepEqual(nscEnvelope([plate, cube([0, 3, -3])]).boxOverlaps, []);
  const touching = nscEnvelope([plate, cube([0, 2, 2])]).boxOverlaps;
  assert.equal(touching.length, 1);
  assert.deepEqual([touching[0].objects, touching[0].mounts], [[1, 2], []]);
  near(touching[0].depth, 0.5 + 0.5 * Math.SQRT2, 1e-9, 'penetration along the plate normal');
});

test('rays through a mount wall are found exactly: between bore and outer radius, within the length', () => {
  const row = {
      origin: [0, 0, 0],
      rotation: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
    },
    mount = {outerDiameter: 4, bore: 2, length: 1, offset: 0};
  const line = (x0, z0, x1, z1) => [
    [x0, 0, z0],
    [x1, 0, z1],
  ];
  assert.equal(crossesMountWall(line(0, -1, 0, 2), row, mount), false); // through the bore
  assert.equal(crossesMountWall(line(1.5, -1, 1.5, 2), row, mount), true); // through the wall
  assert.equal(crossesMountWall(line(3, -1, 3, 2), row, mount), false); // outside the tube
  assert.equal(crossesMountWall(line(0, -1, 3, 2), row, mount), true); // r = z + 1 is 1-2 mm inside the length
  assert.equal(crossesMountWall(line(-0.5, 0.5, 0.5, 0.5), row, mount), false); // across the bore
  assert.equal(
    crossesMountWall(
      [
        [-1.5, -1.5, 0.5],
        [1.5, -1.5, 0.5],
      ],
      row,
      mount,
    ),
    true,
  ); // a chord through the wall
});

test('inspect, layout and the placements table include mounts; mounts collide like parts', async () => {
  const wb = new Workbench();
  try {
    const design = mounted();
    const clear = await wb.execute({operation: 'inspect', design});
    assert.deepEqual(clear.boxOverlaps, []); // each lens sits in its own mount
    assert.deepEqual(clear.envelope.size, [30, 30, 56]); // Ø30 mount; mount front z = 9 to the detector at 65
    assert.equal(clear.envelope.mounts, 2);
    const crowded = await wb.execute({
      operation: 'inspect',
      design: patchDesign(design, [{target: 'object', id: 2, position: [0, 0, 14, 0, 0, 0]}]),
    });
    const pairs = crowded.boxOverlaps.map(o => [o.objects, o.mounts]);
    // At z = 14 the lenses themselves intersect too, as do each lens and the other mount.
    assert.deepEqual(
      pairs.map(p => JSON.stringify(p)).sort(),
      [
        [[], [2, 4]],
        [[2], [4]],
        [[5], [2]],
        [[2, 5], []],
      ]
        .map(p => JSON.stringify(p))
        .sort(),
    );

    const picture = await wb.execute({operation: 'layout', design, rays: false});
    assert.match(picture.svg, /mounts dashed/);
    assert.ok((picture.svg.match(/stroke-dasharray="4 3"/g) ?? []).length >= 16);
    // The 1 mm-radius beam clears an 8 mm bore; a 1 mm bore puts the outer rays through the wall.
    assert.equal(
      (await wb.execute({operation: 'layout', design, rays: {seed: 1}})).mountCrossings,
      undefined,
    );
    const narrow = await wb.execute({
      operation: 'layout',
      design: patchDesign(design, [
        {target: 'mount', id: 2, mount: {outerDiameter: 14, bore: 1, length: 5, offset: -1}},
      ]),
      rays: {seed: 1},
    });
    assert.deepEqual(
      narrow.mountCrossings.map(m => m.mount),
      [2],
    );
    assert.ok(
      narrow.mountCrossings[0].bySource[1] > 0 && narrow.mountCrossings[0].bySource[1] < narrow.drawnRays[1],
    );

    // A part turned 90° about y: its axis is global x; the mount front face is offset along it.
    const turned = patchDesign(design, [{target: 'object', id: 4, position: [1, 2, 10, 0, 90, 0]}]);
    const csv = (await wb.execute({operation: 'export', design: turned, format: 'placements'})).text
      .trim()
      .split('\n')
      .map(line => line.split(','));
    const header = csv[0],
      row = (kind, id) =>
        Object.fromEntries(header.map((h, i) => [h, csv.find(r => r[0] === kind && r[1] === String(id))[i]]));
    assert.deepEqual(header.slice(0, 9), ['kind', 'id', 'name', 'type', 'material', 'group', 'x', 'y', 'z']);
    const lens = row('object', 5),
      mount = row('mount', 4);
    assert.deepEqual([lens.x, lens.y, lens.z].map(Number), [1, 2, 10]);
    near(Math.abs(Number(lens.z_axis_x)), 1, 1e-12, 'lens axis along x');
    near(Number(mount.x), 1 - Number(lens.z_axis_x), 1e-12, 'mount front face 1 mm behind the vertex');
    assert.match(mount.dimensions_mm, /outer diameter=30; bore=22; length=8/);
    assert.match(row('object', 2).dimensions_mm, /Front clear radius=4/);
    await assert.rejects(
      wb.execute({operation: 'export', design: createDesign({preset: 'singlet'}), format: 'placements'}),
      /non-sequential/,
    );
  } finally {
    await wb.close();
  }
});

test('searches reject candidates that exceed maxEnvelope or create new overlaps', async () => {
  const wb = new Workbench();
  try {
    const design = mounted();
    const r = await wb.execute({
      operation: 'evaluate',
      design,
      objective: {metric: 'detectorPower', detector: 3, minThroughput: 0},
      options: {seed: 1},
      constraints: {maxEnvelope: [null, null, 60], noNewOverlaps: true},
      candidates: [
        {label: 'clear', edits: [{target: 'object', id: 3, position: [0, 0, 60, 0, 0, 0]}]},
        {
          label: 'collides',
          edits: [
            {target: 'object', id: 3, position: [0, 0, 60, 0, 0, 0]},
            {target: 'object', id: 2, position: [0, 0, 14, 0, 0, 0]},
          ],
        },
        {label: 'too long', edits: [{target: 'object', id: 3, position: [0, 0, 70, 0, 0, 0]}]},
      ],
    });
    // The baseline: 56 mm from the front of the Ø30 mount (z = 9) to the detector (z = 65).
    assert.equal(r.baseline.valid, true);
    const [clear, collides, long] = r.results;
    assert.equal(clear.valid, true);
    assert.match(collides.reason, /Layout constraint violated: .*intersect by/);
    assert.match(long.reason, /envelope is 61 mm in z \(limit 60 mm\)/);
    await assert.rejects(
      wb.execute({
        operation: 'evaluate',
        design: createDesign({preset: 'singlet'}),
        constraints: {noNewOverlaps: true},
        candidates: [{edits: []}],
      }),
      /non-sequential/,
    );
  } finally {
    await wb.close();
  }
});

test('coatings by value trace as constant reflectance and transmittance', async () => {
  // A flat N-BK7 window: transmission T² τ / (1 − R² τ²) with internal transmittance τ.
  const window = patchDesign(singlet(), [
    {target: 'object', id: 2, parameters: {'Front radius': 0, 'Rear radius': 0}},
  ]);
  const coated = (R, T) =>
    patchDesign(window, [
      {
        target: 'coating',
        op: 'add',
        name: 'c1',
        reflectance: R,
        ...(T === undefined ? {} : {transmittance: T}),
      },
      {target: 'object', id: 2, coatings: {1: 'C1', 2: 'C1'}},
    ]);
  assert.match(coated(0.005).dependencies.at(-1).text, /TABLE C1\nANGL 0\nWAVE 0.2 0.005 0.005 0.995 0.995/);
  assert.throws(
    () => patchDesign(coated(0.005), [{target: 'coating', op: 'add', name: 'C1', reflectance: 0.01}]),
    /already defined/,
  );
  assert.throws(
    () => patchDesign(window, [{target: 'coating', op: 'add', name: 'I.99', reflectance: 0.01}]),
    /not I.xx/,
  );
  assert.throws(
    () =>
      patchDesign(window, [{target: 'coating', op: 'add', name: 'X', reflectance: 0.2, transmittance: 0.9}]),
    /reflectance \+ transmittance <= 1/,
  );
  const wb = new Workbench();
  try {
    const {n, k, wavelength} = (await wb.execute({operation: 'inspect', design: window})).materials.find(
      m => m.name === 'N-BK7',
    ).indices[0];
    const tau = Math.exp((-4 * Math.PI * k * 3) / (wavelength * 1e-3)),
      N = 200000;
    for (const [R, T] of [
      [0.005, 0.995],
      [0.01, 0.9],
      [((n - 1) / (n + 1)) ** 2, null],
    ]) {
      const design = T === null ? window : coated(R, T),
        t = T ?? 1 - R;
      const expected = (t * t * tau) / (1 - R * R * tau * tau),
        sigma = Math.sqrt((expected * (1 - expected)) / N);
      const trace = await wb.execute({operation: 'trace', design, options: {rays: N, seed: 3}});
      assert.ok(
        Math.abs(trace.detectors[0].power - expected) < 5 * sigma,
        `R ${R}, T ${t}: ${trace.detectors[0].power} vs ${expected}`,
      );
      assert.equal(trace.metrics.unresolvedRays, 0);
    }
  } finally {
    await wb.close();
  }
});

test('the NSC report adds the layout check and what each source delivers', async () => {
  const design = patchDesign(mounted(), [
    {
      target: 'object',
      op: 'add',
      type: 'NSC_SR2A',
      comment: 'second source',
      position: [0, 0, 1, 0, 0, 0],
      parameters: {'Power (W)': 2, 'X half-width': 0.5, 'Y half-width': 0.5},
    },
    {target: 'object', id: 2, position: [0, 0, 14, 0, 0, 0]},
  ]);
  const wb = new Workbench();
  try {
    const r = await wb.execute({operation: 'report', design});
    assert.deepEqual(
      r.perSource.map(s => [s.source, s.inputPower]),
      [
        [1, 1],
        [6, 2],
      ],
    );
    assert.ok(r.perSource.every(s => s.detectors.some(d => d.object === 3 && d.power > 0)));
    assert.equal(r.mounts.length, 2);
    assert.ok(r.boxOverlaps.length > 0);
    assert.ok(r.suggestions.some(s => /intersect by .* mm: check for a collision/.test(s)));
  } finally {
    await wb.close();
  }
});
