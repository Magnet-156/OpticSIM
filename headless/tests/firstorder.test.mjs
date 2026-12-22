// First-order control of searches: paraxial solves (efl, fNumber, focus) and
// first-order limits, checked against the engine's paraxial values, an
// independent ABCD-matrix model, and third-order (Seidel) bending theory.
import test from 'node:test';
import assert from 'node:assert/strict';
import {Workbench} from '../headless/api.mjs';
import {createDesign, patchDesign} from '../headless/design.mjs';
import {paraxialEfl, prepareSolves} from '../headless/solves.mjs';

const D = 0.5875618;
const near = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b}`);
const firstOrder = async (wb, design) =>
  (await wb.engine.request({action: 'merit', design, options: {rings: 3, fields: [0]}})).fields[0].metrics;
const mono = design => ({
  ...design,
  fields: [{x: 0, y: 0, weight: 1}],
  wavelengths: [{value: D, weight: 1}],
  primary: 0,
});

/** Independent paraxial model: 2x2 matrices on (y, n u), surfaces then gaps. */
function abcd(surfaces, nObject = 1) {
  let M = [
      [1, 0],
      [0, 1],
    ],
    n = nObject;
  const mul = (A, B) => [
    [A[0][0] * B[0][0] + A[0][1] * B[1][0], A[0][0] * B[0][1] + A[0][1] * B[1][1]],
    [A[1][0] * B[0][0] + A[1][1] * B[1][0], A[1][0] * B[0][1] + A[1][1] * B[1][1]],
  ];
  surfaces.forEach((s, i) => {
    M = mul(
      [
        [1, 0],
        [-(s.n - n) * s.c, 1],
      ],
      M,
    );
    if (i < surfaces.length - 1)
      M = mul(
        [
          [1, s.t / s.n],
          [0, 1],
        ],
        M,
      );
    n = s.n;
  });
  return M; // from surface 1 to just after the last surface
}

test('the paraxial model used by solves reproduces the engine focal length (refractive, even asphere, mirror)', async () => {
  const wb = new Workbench();
  try {
    const aspheric = patchDesign(createDesign({preset: 'singlet'}), [
      {target: 'surface', id: 's1', type: 'EVENASPH', params: [0, -1e-6, 2e-9, 0, 0, 0, 0, 0]},
    ]);
    for (const [name, design] of [
      ['singlet', createDesign({preset: 'singlet'})],
      ['doublet', createDesign({preset: 'doublet'})],
      ['mirror', createDesign({preset: 'mirror'})],
      ['even asphere', aspheric],
    ]) {
      const solver = await prepareSolves(wb.engine, design, [
        {type: 'focus', surface: design.surfaces.at(-2).id},
      ]);
      const efl = paraxialEfl(design, m => solver.indices[String(m).toUpperCase()]);
      near(efl, (await firstOrder(wb, design)).efl, 1e-9 * Math.abs(efl), `${name} efl`);
    }
    // A quadratic aspheric term is refused by the engine, and so by the solves.
    const quadratic = patchDesign(createDesign({preset: 'singlet'}), [
      {target: 'surface', id: 's1', type: 'EVENASPH', params: [0.002, 0, 0, 0, 0, 0, 0, 0]},
    ]);
    await assert.rejects(
      prepareSolves(wb.engine, quadratic, [{type: 'efl', surface: 's2', value: 50}]).then(s =>
        s.apply(quadratic),
      ),
      /linear or quadratic aspheric term/,
    );
  } finally {
    await wb.close();
  }
});

test('efl, fNumber and focus solves hit their targets exactly in the engine; finite-conjugate focus matches an ABCD model', async () => {
  const wb = new Workbench();
  try {
    const singlet = createDesign({preset: 'singlet'});
    const solved = (
      await prepareSolves(wb.engine, singlet, [
        {type: 'efl', surface: 's2', value: 60},
        {type: 'focus', surface: 's2'},
      ])
    ).apply(singlet);
    const m = await firstOrder(wb, solved);
    near(m.efl, 60, 1e-9, 'efl');
    near(solved.surfaces[2].thickness, m.bfl, 1e-9, 'focus = engine BFL');
    const f4 = (await prepareSolves(wb.engine, singlet, [{type: 'fNumber', surface: 's1', value: 4}])).apply(
      singlet,
    );
    near((await firstOrder(wb, f4)).fno, 4, 1e-9, 'fNumber');
    const mirror = createDesign({preset: 'mirror'}),
      mirrorId = mirror.surfaces[1].id;
    const curved = (
      await prepareSolves(wb.engine, mirror, [
        {type: 'efl', surface: mirrorId, value: -80},
        {type: 'focus', surface: mirrorId},
      ])
    ).apply(mirror);
    near((await firstOrder(wb, curved)).efl, -80, 1e-9, 'mirror efl');
    near(curved.surfaces[1].thickness, -80, 1e-9, 'mirror focus (negative thickness after the mirror)');
    // Object 200 mm in front: image distance from the ABCD model.
    const finite = patchDesign(singlet, [{target: 'surface', id: 'object', thickness: 200}]);
    const focused = (
      await prepareSolves(wb.engine, finite, [{type: 'focus', surface: 's2', offset: 0.25}])
    ).apply(finite);
    const n = (await wb.execute({operation: 'material', name: 'N-BK7', wavelengths: [D]})).indices[0].n;
    const [[A, B], [C, Dm]] = abcd([
      {c: 1 / 50, t: 5, n},
      {c: -1 / 50, t: 0, n: 1},
    ]);
    // Object ray: y = 200 u0, nu = u0 at surface 1; image where y + s' nu = 0.
    const y = A * 200 + B,
      nu = C * 200 + Dm;
    near(focused.surfaces[2].thickness, -y / nu + 0.25, 1e-9, 'finite-conjugate focus + offset');
  } finally {
    await wb.close();
  }
});

test('bending a singlet at fixed focal length reaches the third-order minimum-spherical shape', async () => {
  const wb = new Workbench();
  try {
    const design = mono({
      ...patchDesign(createDesign({preset: 'singlet'}), [{target: 'surface', id: 's1', thickness: 2}]),
      aperture: {type: 'EPD', value: 5},
    });
    const r = await wb.execute({
      operation: 'optimize',
      design,
      algorithm: 'dls',
      maxEvaluations: 60,
      objective: {fields: 'all'},
      options: {pupilSampling: 'gaussian', rings: 6, arms: 12},
      variables: [{target: 'surface', id: 's1', property: 'curvature', min: -0.05, max: 0.08}],
      solves: [
        {type: 'efl', surface: 's2', value: 50},
        {type: 'focus', surface: 's2'},
      ],
    });
    assert.ok(r.best.value < 0.7 * r.baseline.value);
    near(r.best.firstOrder.efl, 50, 1e-9, 'efl held');
    near(r.baseline.firstOrder.efl, 50, 1e-9, 'baseline solved too');
    near(r.bestDesign.surfaces[2].thickness, r.best.firstOrder.bfl, 1e-9, 'image at paraxial focus');
    for (const row of r.history.filter(h => h.valid))
      near(row.firstOrder.efl, 50, 1e-9, `evaluation ${row.evaluation}`);
    const n = (await wb.execute({operation: 'material', name: 'N-BK7', wavelengths: [D]})).indices[0].n;
    const [c1, c2] = [1 / r.bestDesign.surfaces[1].radius, 1 / r.bestDesign.surfaces[2].radius];
    // Thin-lens Seidel theory, object at infinity: q = 2(n^2 - 1) / (n + 2) = 0.740.
    near((c1 + c2) / (c1 - c2), (2 * (n * n - 1)) / (n + 2), 0.03, 'shape factor');
    assert.deepEqual(r.solves.applied, [
      {type: 'efl', surface: 's2', value: 50},
      {type: 'focus', surface: 's2', offset: 0},
    ]);
  } finally {
    await wb.close();
  }
});

test('first-order limits reject candidates and infeasible baselines; sweep, evaluate and multi-start apply solves', async () => {
  const wb = new Workbench();
  try {
    const design = mono(createDesign({preset: 'singlet'})); // efl 49.21
    await assert.rejects(
      wb.execute({
        operation: 'optimize',
        design,
        variables: [{target: 'surface', id: 's1', property: 'curvature', min: 0, max: 0.05}],
        constraints: {efl: [55, 60]},
      }),
      e => e.code === 'INFEASIBLE_BASELINE' && /efl 49\.2\d* is outside \[55, 60\]/.test(e.message),
    );
    const limited = await wb.execute({
      operation: 'optimize',
      design,
      algorithm: 'pattern',
      maxEvaluations: 40,
      variables: [{target: 'surface', id: 's1', property: 'curvature', min: 0.005, max: 0.05}],
      constraints: {efl: [48.5, 50], fNumber: [4.85, 5]},
    });
    assert.ok(
      limited.best.firstOrder.efl >= 48.5 &&
        limited.best.firstOrder.efl <= 50 &&
        limited.best.firstOrder.fNumber <= 5,
      JSON.stringify(limited.best.firstOrder),
    );
    assert.ok(
      limited.history.some(h => /First-order constraint violated/.test(h.reason ?? '')),
      'some candidates were rejected',
    );
    const swept = await wb.execute({
      operation: 'sweep',
      design,
      variable: {target: 'surface', id: 's1', property: 'curvature', min: 0.01, max: 0.04},
      values: [0.015, 0.02, 0.03],
      solves: [{type: 'efl', surface: 's2', value: 45}],
    });
    for (const row of [swept.baseline, ...swept.results]) near(row.firstOrder.efl, 45, 1e-9, 'sweep efl');
    near((await firstOrder(wb, swept.bestDesign)).efl, 45, 1e-9, 'sweep best design');
    const evaluated = await wb.execute({
      operation: 'evaluate',
      design,
      candidates: [
        {edits: [{target: 'surface', id: 's1', thickness: 4}]},
        {edits: [{target: 'surface', id: 's1', thickness: 6}]},
      ],
      solves: [{type: 'fNumber', surface: 's1', value: 5}],
    });
    for (const row of evaluated.results) near(row.firstOrder.fNumber, 5, 1e-9, 'evaluate f-number');
    const starts = await wb.execute({
      operation: 'optimize',
      design,
      algorithm: 'dls',
      starts: 3,
      maxEvaluations: 90,
      variables: [{target: 'surface', id: 's1', property: 'curvature', min: -0.02, max: 0.06}],
      solves: [{type: 'efl', surface: 's2', value: 50}],
    });
    near(starts.best.firstOrder.efl, 50, 1e-9, 'multi-start efl');
  } finally {
    await wb.close();
  }
});

test('solve requests are validated', async () => {
  const wb = new Workbench();
  try {
    const design = createDesign({preset: 'singlet'}),
      v = [{target: 'surface', id: 's1', property: 'curvature', min: 0, max: 0.05}];
    const reject = (input, pattern) =>
      assert.rejects(wb.execute({operation: 'optimize', design, variables: v, ...input}), pattern);
    await reject({solves: [{type: 'efl', surface: 's1', value: 50}]}, /set by a solve/);
    await reject(
      {
        solves: [
          {type: 'efl', surface: 's2', value: 50},
          {type: 'fNumber', surface: 's2', value: 4},
        ],
      },
      /at most one efl or fNumber/,
    );
    await reject({solves: [{type: 'focus', surface: 'image'}]}, /intermediate surface/);
    await reject({solves: [{type: 'efl', surface: 's2'}]}, /finite nonzero value/);
    await reject({solves: [{type: 'focus', surface: 's2', value: 3}]}, /Unknown focus solve property value/);
    await assert.rejects(
      wb.execute({
        operation: 'optimize',
        design: {...design, aperture: {type: 'imageFNO', value: 5}},
        variables: v,
        solves: [{type: 'fNumber', surface: 's2', value: 4}],
      }),
      /entrance-pupil-diameter/,
    );
    const tilted = patchDesign(design, [{target: 'element', from: 's1', to: 's2', tilt: [0.1, 0, 0]}]);
    await assert.rejects(
      wb.execute({
        operation: 'optimize',
        design: tilted,
        variables: [
          {
            target: 'surface',
            id: tilted.surfaces.find(s => s.id === 's1').id,
            property: 'curvature',
            min: 0,
            max: 0.05,
          },
        ],
        solves: [{type: 'efl', surface: 's2', value: 50}],
      }),
      /centred system/,
    );
    await assert.rejects(
      wb.execute({operation: 'optimize', design, variables: v, constraints: {efl: [60, 50]}}),
      /\[min, max\]/,
    );
  } finally {
    await wb.close();
  }
});
