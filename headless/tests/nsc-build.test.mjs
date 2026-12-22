// Non-sequential building blocks for edit lists: objects with every field,
// coatings, parameters by name, type changes, fibre bundles (the engine's
// fibre collectors), catalogue lenses placed as NSC objects, the inspect
// envelope and overlap report, and the fiberPower objective.
import test from 'node:test';
// These tests define their glass sources themselves: no Glasscat folder.
delete process.env.OWB_CATALOG_DIR;
import assert from 'node:assert/strict';
import {Workbench} from '../headless/api.mjs';
import {createDesign, describeDesign, patchDesign} from '../headless/design.mjs';
import {extractComponent} from '../headless/component.mjs';
import {nscEnvelope} from '../headless/envelope.mjs';
import {PARTS, vendorZmx} from './helpers/vendor-zmx.mjs';

const near = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b}`);
const singlet = () => createDesign({preset: 'nsc-singlet'});
const object = (design, id) => describeDesign(design).objects.find(o => o.id === id);
const param = (o, name) => o.parameters.find(p => p.name === name).value;
const pcx50 = () =>
  extractComponent({text: vendorZmx(PARTS['SYN-PCX-50.zmx']), filename: 'SYN-PCX-50.zmx'}).component;
// One 200 µm / NA 0.39 collector core; the anchor's +z is the outward normal of the end face.
const collector = (position, extra = {}) => ({
  target: 'fiber',
  op: 'add',
  name: 'collector',
  layout: 'round',
  count: 1,
  core: {role: 'collector', diameterUm: 200, coreIndex: 1.457, na: 0.39},
  angular: 'uniform-radiance',
  detectorPixels: 16,
  position,
  ...extra,
});

test('objects are added with every field in one edit; ids, parameter names and coating faces are checked', () => {
  const base = singlet(),
    before = JSON.stringify(base);
  const design = patchDesign(base, [
    {
      target: 'object',
      op: 'add',
      id: 4,
      type: 'NSC_RBLK',
      comment: 'plate',
      reference: 2,
      position: [0, 0, 30, 0, 0, 0],
      material: 'N-BK7',
      parameters: {'Front X half-width': 2, 'front y half-width': 2, Length: 1, 4: 2, 'Rear Y half-width': 2},
      coatings: {1: 'AR1', 2: 'AR1'},
    },
  ]);
  assert.equal(JSON.stringify(base), before);
  const plate = object(design, 4);
  assert.deepEqual(
    [plate.type, plate.name, plate.reference, plate.material],
    ['NSC_RBLK', 'plate', 2, 'N-BK7'],
  );
  assert.deepEqual(plate.position, [0, 0, 30, 0, 0, 0]);
  assert.deepEqual(
    plate.parameters.slice(0, 5).map(p => p.value),
    [2, 2, 1, 2, 2],
  );
  assert.deepEqual(plate.coatings, [
    {face: 1, name: 'AR1'},
    {face: 2, name: 'AR1'},
  ]);
  assert.match(design.source.text, /NSCS 1 2 AR1/);

  assert.throws(
    () => patchDesign(design, [{target: 'object', op: 'add', id: 9, type: 'NSC_NULL'}]),
    /gets index 5, not 9/,
  );
  assert.throws(
    () => patchDesign(design, [{target: 'object', id: 4, parameters: {Width: 1}}]),
    /Unknown parameter "Width" for NSC_RBLK\. Use an index or one of: Front X half-width/,
  );
  assert.throws(
    () => patchDesign(design, [{target: 'object', id: 4, coatings: {3: 'AR1'}}]),
    /Face 3 is not a coatable face of NSC_RBLK/,
  );
  assert.throws(
    () => patchDesign(design, [{target: 'object', id: 4, coatings: {1: 'two words'}}]),
    /single words/,
  );
  const cleared = object(patchDesign(design, [{target: 'object', id: 4, coatings: {1: null}}]), 4);
  assert.deepEqual(
    cleared.coatings.find(c => c.face === 1),
    {face: 1, name: '_NONE_'},
  );

  // A type change keeps placement, reference, comment and material; parameters start from the new type.
  const cylinder = object(
    patchDesign(design, [
      {
        target: 'object',
        id: 4,
        type: 'NSC_CBLK',
        parameters: {'Front radius': 1.5, Length: 2, 'Rear radius': 1.5},
      },
    ]),
    4,
  );
  assert.deepEqual(
    [cylinder.type, cylinder.name, cylinder.reference, cylinder.material],
    ['NSC_CBLK', 'plate', 2, 'N-BK7'],
  );
  assert.deepEqual(cylinder.position, [0, 0, 30, 0, 0, 0]);
  assert.deepEqual(
    cylinder.parameters.map(p => [p.name, p.value]),
    [
      ['Front radius', 1.5],
      ['Length', 2],
      ['Rear radius', 1.5],
    ],
  );
});

test('fibre collectors: the end face accepts light arriving against its +z, with Fresnel loss at the core', async () => {
  const wb = new Workbench({threads: 1});
  try {
    const facing = patchDesign(singlet(), [collector([0, 0, 65.5, 180, 0, 0])]);
    const fibers = describeDesign(facing).fibers;
    assert.equal(fibers.length, 1);
    assert.deepEqual(
      fibers[0].cores.map(c => [c.role, c.diameterUm, c.na, c.object]),
      [['collector', 200, 0.39, 5]],
    );
    assert.equal(fibers[0].anchor, 4);
    const away = patchDesign(facing, [{target: 'fiber', id: 4, position: [0, 0, 65.5, 0, 0, 0]}]);
    const [front, back] = await Promise.all(
      [facing, away].map(design => wb.execute({operation: 'trace', design, options: {seed: 1}})),
    );
    const fiber = front.detectors.find(d => d.object === 5).fiber;
    assert.ok(fiber.frontPower > 0.5, `front power ${fiber.frontPower}`);
    // The focused cone (NA about 0.1) lies inside NA 0.39, so only the end-face reflection is lost:
    // T = 1 - ((1.457 - 1) / 2.457)^2 = 0.96540 at normal incidence, slightly less across the cone.
    near(fiber.acceptedPower / fiber.frontPower, 0.9654, 1e-3, 'transmitted share');
    assert.ok(fiber.acceptedPower / fiber.frontPower <= 0.96541);
    assert.equal(back.detectors.find(d => d.object === 5).fiber.acceptedPower, 0);
    assert.equal(back.detectors.find(d => d.object === 5).fiber.frontPower, 0);

    // A line of three cores; set re-specifies the layout in place, remove deletes the bundle.
    const line = patchDesign(singlet(), [
      collector([0, 0, 65.5, 180, 0, 0], {layout: 'line', count: 3, pitchUm: 250}),
    ]);
    assert.deepEqual(
      describeDesign(line).fibers[0].cores.map(c => c.xUm),
      [-250, 0, 250],
    );
    const two = patchDesign(line, [
      {
        target: 'fiber',
        id: 4,
        layout: 'line',
        count: 2,
        pitchUm: 300,
        core: {role: 'collector', diameterUm: 100, coreIndex: 1.457, na: 0.22},
        angular: 'uniform-radiance',
        detectorPixels: 16,
      },
    ]);
    assert.deepEqual(
      describeDesign(two).fibers[0].cores.map(c => [c.xUm, c.diameterUm, c.na]),
      [
        [-150, 100, 0.22],
        [150, 100, 0.22],
      ],
    );
    const removed = patchDesign(two, [{target: 'fiber', op: 'remove', id: 4}]);
    assert.equal(describeDesign(removed).fibers, undefined);
    assert.equal(describeDesign(removed).objects.length, 3);
    assert.throws(
      () =>
        patchDesign(singlet(), [
          {
            target: 'fiber',
            op: 'add',
            layout: 'round',
            count: 1,
            core: {role: 'collector', diameterUm: 200, coreIndex: 1.457},
            angular: 'uniform-radiance',
            detectorPixels: 16,
          },
        ]),
      /core\.na is required/,
    );
    assert.throws(
      () => patchDesign(singlet(), [{target: 'fiber', id: 2, position: [0, 0, 1, 0, 0, 0]}]),
      /not the anchor of a fibre bundle/,
    );
  } finally {
    await wb.close();
  }
});

test('catalogue lenses placed as NSC objects equal the same lens built by hand and focus where the prescription says', async () => {
  const part = pcx50();
  // Source and detector only. The detector is 0.4 mm wide so that the widely spread
  // ghosts (two internal reflections in the lens) do not enter its RMS radius.
  const base = patchDesign(singlet(), [
    {target: 'object', op: 'remove', id: 3},
    {
      target: 'object',
      id: 2,
      type: 'NSC_DETE',
      position: [0, 0, 65, 0, 0, 0],
      parameters: {'X half-width': 0.2, 'Y half-width': 0.2},
    },
  ]);
  assert.deepEqual(
    describeDesign(base).objects.map(o => o.type),
    ['NSC_SR2A', 'NSC_DETE'],
  );
  const placed = patchDesign(base, [
    {target: 'component', op: 'add', component: part, position: [0, 0, 10, 0, 0, 0], coating: 'AR1'},
  ]);
  const [anchor, lens] = describeDesign(placed).objects.slice(2);
  assert.deepEqual([anchor.type, anchor.reference, anchor.position], ['NSC_NULL', 0, [0, 0, 10, 0, 0, 0]]);
  assert.deepEqual(
    [lens.type, lens.reference, lens.position, lens.material],
    ['NSC_SLEN', 3, [0, 0, 0, 0, 0, 0], 'N-BK7'],
  );
  assert.deepEqual(
    lens.parameters.map(p => p.value),
    [25.84, 0, 12.7, 12.7, 5.3, 0, 0, 12.7, 12.7],
  );
  assert.deepEqual(lens.coatings, [
    {face: 1, name: 'AR1'},
    {face: 2, name: 'AR1'},
  ]);
  const flipped = describeDesign(
    patchDesign(base, [{target: 'component', op: 'add', component: part, flip: true, clearRadius: 5}]),
  ).objects.at(-1);
  assert.deepEqual(
    flipped.parameters.map(p => p.value),
    [0, 0, 5, 5, 5.3, -25.84, 0, 5, 5],
  );

  const byHand = patchDesign(base, [
    {
      target: 'object',
      op: 'add',
      type: 'NSC_SLEN',
      position: [0, 0, 10, 0, 0, 0],
      material: 'N-BK7',
      parameters: {
        'Front radius': 25.84,
        'Front clear radius': 12.7,
        'Front edge radius': 12.7,
        'Centre thickness': 5.3,
        'Rear radius': 0,
        'Rear clear radius': 12.7,
        'Rear edge radius': 12.7,
      },
    },
  ]);
  const uncoated = patchDesign(base, [
    {target: 'component', op: 'add', component: part, position: [0, 0, 10, 0, 0, 0]},
  ]);
  // f = 25.84 / 0.5168 = 50 at 0.5876 µm; back focus 50 - 5.3 / 1.5168 from the plane face at z = 15.3.
  const focus = 15.3 + 50 - 5.3 / 1.5168;
  const at = (design, z) => patchDesign(design, [{target: 'object', id: 2, position: [0, 0, z, 0, 0, 0]}]);
  const wb = new Workbench({threads: 1});
  try {
    const trace = design => wb.execute({operation: 'trace', design, options: {seed: 5}});
    const [hand, part3, partFocus] = [
      await trace(at(byHand, focus + 3)),
      await trace(at(uncoated, focus + 3)),
      await trace(at(uncoated, focus)),
    ];
    assert.deepEqual(part3.detectors, hand.detectors);
    // A uniform 1 mm-radius collimated beam converges at 1/f = 1/50 rad: 3 mm past focus the
    // spot is a disc of radius 3/50 mm with RMS radius (3/50)/sqrt(2).
    near(part3.detectors[0].rmsRadius, 3 / 50 / Math.SQRT2, 0.001, 'defocused RMS radius');
    assert.ok(
      partFocus.detectors[0].rmsRadius < 0.003,
      `RMS radius at focus ${partFocus.detectors[0].rmsRadius}`,
    );
  } finally {
    await wb.close();
  }

  const ball = extractComponent({
    text: vendorZmx({
      name: 'SYN-BALL',
      enpd: 3,
      surfaces: [
        {stop: true, radius: 2, thickness: 4, glass: 'N-BK7', semi: 2},
        {radius: -2, thickness: 1, semi: 2},
      ],
    }),
    filename: 'SYN-BALL.zmx',
  }).component;
  assert.throws(
    () => patchDesign(base, [{target: 'component', op: 'add', component: ball}]),
    /reaches a face radius 2 \(a ball or hemispherical lens\)/,
  );
  assert.ok(
    describeDesign(
      patchDesign(base, [{target: 'component', op: 'add', component: ball, clearRadius: 1.5}]),
    ).objects.at(-1).parameters[2].value === 1.5,
  );
  assert.throws(
    () => patchDesign(createDesign({preset: 'singlet'}), [{target: 'component', op: 'add', component: part}]),
    /pure non-sequential design/,
  );
});

test('inspect reports the layout envelope and intersecting solids', async () => {
  const placed = patchDesign(singlet(), [
    {target: 'object', id: 2, position: [0, 0, 40, 0, 0, 0]},
    {target: 'component', op: 'add', component: pcx50(), position: [0, 0, 10, 0, 0, 0]},
  ]);
  const wb = new Workbench();
  try {
    const clear = await wb.execute({operation: 'inspect', design: placed});
    // The Ø25.4 mm part is the widest object.
    near(clear.envelope.size[0], 25.4, 0.05, 'width');
    // Sources are not drawn objects: the box starts at the part's front vertex.
    near(clear.envelope.min[2], 10, 1e-9, 'front');
    near(clear.envelope.max[2], 65, 1e-9, 'back');
    assert.deepEqual(clear.boxOverlaps, []);
    assert.equal(clear.boxOverlapsNote, undefined);
    const crowded = await wb.execute({
      operation: 'inspect',
      design: patchDesign(placed, [{target: 'object', id: 2, position: [0, 0, 12, 0, 0, 0]}]),
    });
    assert.equal(crowded.boxOverlaps.length, 1);
    assert.deepEqual(crowded.boxOverlaps[0].objects, [2, 5]);
    assert.ok(crowded.boxOverlaps[0].depth > 1, `depth ${crowded.boxOverlaps[0].depth}`);
    assert.match(crowded.boxOverlapsNote, /may collide/);
  } finally {
    await wb.close();
  }
  assert.deepEqual(nscEnvelope([]), {});
});

test('fiberPower maximises the power accepted by a collector core; parameters can be named in variables', async () => {
  const design = patchDesign(singlet(), [
    collector([0, 0, 75, 180, 0, 0], {
      core: {role: 'collector', diameterUm: 100, coreIndex: 1.457, na: 0.22},
    }),
  ]);
  const wb = new Workbench();
  try {
    const result = await wb.execute({
      operation: 'optimize',
      design,
      variables: [{target: 'object', id: 4, property: 'position.2', min: 55, max: 75}],
      objective: {metric: 'fiberPower', detector: 5},
      options: {seed: 1},
      maxEvaluations: 30,
    });
    assert.equal(result.objective.unit, 'W');
    assert.match(result.objective.measurement, /within its NA, after Fresnel reflection/);
    assert.ok(
      result.best.value > 0.5 && result.best.value > 2 * result.baseline.value,
      JSON.stringify({baseline: result.baseline.value, best: result.best.value}),
    );
    await assert.rejects(
      wb.execute({
        operation: 'optimize',
        design,
        variables: [{target: 'object', id: 4, property: 'position.2', min: 55, max: 75}],
        objective: {metric: 'fiberPower', detector: 3},
        maxEvaluations: 3,
      }),
      /not a fibre collector/,
    );
    const sweep = await wb.execute({
      operation: 'sweep',
      design,
      variable: {target: 'object', id: 2, property: 'parameter.Front radius', min: 30, max: 80},
      values: [40, 60],
      objective: {metric: 'fiberPower', detector: 5, minThroughput: 0},
      options: {seed: 1},
    });
    assert.deepEqual(
      sweep.results.map(r => r.parameterValue),
      [40, 60],
    );
    assert.notEqual(sweep.results[0].value, sweep.results[1].value);
    assert.equal(param(object(sweep.bestDesign, 2), 'Front radius'), sweep.best.parameterValue);
  } finally {
    await wb.close();
  }
});

test('a part moves as one through its anchor; tolerance re-aligns a fibre through its anchor', async () => {
  const wb = new Workbench();
  try {
    // Moving a placed part's anchor moves its lens object by the same amount.
    const base = patchDesign(singlet(), [
      {target: 'object', id: 2, position: [0, 0, 40, 0, 0, 0]},
      {target: 'component', op: 'add', component: pcx50(), position: [0, 0, 10, 0, 0, 0]},
    ]);
    const origin = async design =>
      (await wb.execute({operation: 'inspect', design})).geometry.find(g => g.object === 5).origin;
    const shifted = patchDesign(base, [{target: 'object', id: 4, position: [0.3, -0.2, 11, 0, 0, 0]}]);
    const [a, b] = [await origin(base), await origin(shifted)];
    [0.3, -0.2, 1].forEach((d, i) => near(b[i] - a[i], d, 1e-12, `axis ${i}`));

    // A 100 µm collector at the singlet's focus; the lens decentres by up to 0.04 mm.
    const design = patchDesign(singlet(), [
      collector([0, 0, 64, 180, 0, 0], {
        core: {role: 'collector', diameterUm: 100, coreIndex: 1.457, na: 0.22},
      }),
    ]);
    const spec = {
      design,
      objective: {metric: 'fiberPower', detector: 5},
      options: {seed: 1},
      tolerances: [{target: 'object', id: 2, property: 'position.0', delta: 0.04}],
      trials: 4,
      seed: 2,
    };
    const plain = await wb.execute({operation: 'tolerance', ...spec});
    // Lost coupling is the measured value of a power objective, not a failed trial.
    const nominal = plain.nominal.value,
      [row] = plain.sensitivity;
    assert.ok(
      row.plus.valid &&
        row.minus.valid &&
        row.plus.value < 0.95 * nominal &&
        row.minus.value < 0.95 * nominal,
      JSON.stringify(row),
    );
    assert.equal(plain.monteCarlo.failed, 0);
    const aligned = await wb.execute({
      operation: 'tolerance',
      ...spec,
      compensators: [{target: 'object', id: 4, property: 'position.0', min: -0.3, max: 0.3}],
    });
    const [comp] = aligned.sensitivity;
    for (const side of ['plus', 'minus'])
      near(comp[side].value, nominal, 1e-3 * nominal, `${side} re-aligned`);
    // The fibre follows the image: a lens shift of +-0.04 mm moves the focus the same way.
    assert.ok(
      comp.plus.compensators[0] > 0.02 && comp.minus.compensators[0] < -0.02,
      JSON.stringify([comp.plus.compensators, comp.minus.compensators]),
    );
    assert.ok(aligned.monteCarlo.statistics.worst > 0.999 * nominal);
  } finally {
    await wb.close();
  }
});

test('tolerance budget: the largest deviation within an allowed loss, per tolerance (inverse sensitivity)', async () => {
  const wb = new Workbench();
  try {
    const design = patchDesign(singlet(), [
      collector([0, 0, 64, 180, 0, 0], {
        core: {role: 'collector', diameterUm: 100, coreIndex: 1.457, na: 0.22},
      }),
    ]);
    const objective = {metric: 'fiberPower', detector: 5},
      options = {seed: 1};
    const r = await wb.execute({
      operation: 'tolerance',
      design,
      objective,
      options,
      trials: 0,
      budget: {relative: 0.05},
      tolerances: [
        {target: 'object', id: 2, property: 'position.0', delta: 0.1},
        {target: 'object', id: 3, property: 'position.0', delta: 0.5},
      ],
    });
    const nominal = r.nominal.value,
      allowance = 0.05 * nominal;
    near(r.inverse.allowance, allowance, 1e-12, 'allowance');
    const [lens, idle] = r.inverse.rows;
    // The detector behind the collector receives nothing that reaches the core: its whole delta is allowed.
    assert.deepEqual([idle.id, idle.reachedDelta, idle.allowable], [3, true, 0.5]);
    assert.equal(lens.id, 2);
    assert.ok(lens.allowable > 0.005 && lens.allowable < 0.1, `allowable ${lens.allowable}`);
    // Check the definition directly: within budget at the limit, outside it 10 % further out.
    const coupled = async dx => {
      const t = await wb.execute({
        operation: 'trace',
        design: patchDesign(design, [{target: 'object', id: 2, position: [dx, 0, 15, 0, 0, 0]}]),
        options,
      });
      return t.detectors.find(d => d.object === 5).fiber.acceptedPower;
    };
    for (const sign of [1, -1])
      assert.ok(nominal - (await coupled(sign * lens.allowable)) <= allowance * (1 + 1e-9));
    assert.ok(
      Math.max(
        nominal - (await coupled(1.1 * lens.allowable)),
        nominal - (await coupled(-1.1 * lens.allowable)),
      ) > allowance,
    );
    await assert.rejects(
      wb.execute({
        operation: 'tolerance',
        design,
        objective,
        options,
        trials: 0,
        budget: {relative: 0.05, absolute: 0.1},
        tolerances: [{target: 'object', id: 2, property: 'position.0', delta: 0.1}],
      }),
      /exactly one of relative/,
    );
    // An RMS objective keeps the default throughput floor: a limit set by lost light says so.
    const rms = await wb.execute({
      operation: 'tolerance',
      design,
      objective: {metric: 'detectorRms', detector: 5},
      options,
      trials: 0,
      budget: {relative: 0.05},
      tolerances: [{target: 'object', id: 2, property: 'position.0', delta: 0.1}],
    });
    assert.match(rms.inverse.rows[0].infeasible, /Throughput/);
  } finally {
    await wb.close();
  }
});
