// Regression tests for the non-sequential defects found in the December 2026
// bug hunt (bug-hunt-2026-12/non-sequential.md, and finding 6 of
// import-export.md). Each test is the hunter's reproducing case, run on the
// compiled and on the reference tracer where both apply.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {Workbench} from '../headless/api.mjs';
import {createDesign, patchDesign, importDesign} from '../headless/design.mjs';
import {summarizeResult} from '../headless/summary.mjs';

const near = (actual, expected, tolerance, label) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: ${actual} vs ${expected}`);
const benches = {
  compiled: new Workbench({threads: 1, pythonWorkers: 1}),
  reference: new Workbench({backend: 'reference', pythonWorkers: 1}),
};
after(() => Promise.all(Object.values(benches).map(wb => wb.close())));
const trace = (wb, design, options = {seed: 3}) => wb.execute({operation: 'trace', design, options});
const rejectedNaming =
  (...patterns) =>
  e =>
    ['PHYSICS_REJECTED', 'PHYSICS_AUDIT_FAILED'].includes(e.code) && patterns.every(p => p.test(e.message));

// ---- Scene builder: objects in mm and degrees, written as NSC .zmx text
// (the hunter's repro/non-sequential/lib.mjs, kept so that its seeds give the same scenes).
const NAMES = {
  NSC_RBLK: 'Rectangular Volume',
  NSC_CBLK: 'Cylinder Volume',
  NSC_SPHE: 'Sphere',
  NSC_ELLI: 'Ellipse',
  NSC_SLEN: 'Standard Lens',
  NSC_SR2A: 'Source Two Angle',
  NSC_DETE: 'Detector Rectangle',
  NSC_CYLENS: 'Cylindrical Lens',
  NSC_EVAS: 'Even Asphere Lens',
};
const source = (
  pos,
  {rays = 5000, power = 1, wave = 1, hx = 1, hy = 1, ax = 0, ay = 0, shape = 1, ashape = 1} = {},
) => ({type: 'NSC_SR2A', pos, params: [30, rays, power, wave, 0, hx, hy, ax, ay, shape, ashape, 0]});
const detector = (pos, {hx = 10, hy = 10, nx = 64, ny = 64, absorb = false} = {}) => ({
  type: 'NSC_DETE',
  pos,
  material: absorb ? 'ABSORB' : '',
  params: [hx, hy, nx, ny, 0, 0, 0, 0, 0, 0, 0, -90, 90, -90, 90, 0, 0],
});
const block = (pos, hx, hy, L, material = 'N-BK7') => ({
  type: 'NSC_RBLK',
  pos,
  material,
  params: [hx, hy, L, hx, hy, 0, 0, 0, 0],
});
const sphere = (pos, R, material = 'N-BK7') => ({type: 'NSC_SPHE', pos, material, params: [R, 1]});
const ellipse = (pos, hx, hy, material = 'MIRROR') => ({type: 'NSC_ELLI', pos, material, params: [hx, hy]});
const slen = (pos, R1, R2, t, a, material = 'N-BK7') => ({
  type: 'NSC_SLEN',
  pos,
  material,
  params: [R1, 0, a, a, t, R2, 0, a, a],
});
const cylens = (pos, hx, hy, t, R1, R2, material = 'N-BK7') => ({
  type: 'NSC_CYLENS',
  pos,
  material,
  params: [hx, hy, t, R1, 0, R2, 0],
});
const evas = (pos, a, t, R1, k1, A4, R2, material = 'N-BK7') => ({
  type: 'NSC_EVAS',
  pos,
  material,
  params: [a, t, 0, 0, R1, k1, 0, A4, 0, 0, 0, 0, 0, 0, R2, 0, 0, 0, 0, 0, 0, 0, 0, 0, a, a, a],
});
function zmx(objects) {
  const lines = [
    'VERS 150205 1',
    'MODE NSC',
    'NAME hunt',
    'UNIT MM',
    'GCAT SCHOTT',
    'ENVD 20 1',
    'FTYP 0 0 1 1',
    'WAVM 1 0.5875618 1',
    'PWAV 1',
    'POLS 0 0 1 0 0 1 0',
    'SURF 0',
    ' TYPE STANDARD',
    ' DISZ 0',
    'SURF 1',
    ' TYPE NONSEQCO',
    ' PARM 0 0',
  ];
  objects.forEach((o, i) => {
    const p = o.pos;
    lines.push(` NSOH ${o.type} 0 0 ${NAMES[o.type]} ${i + 1}`);
    lines.push(
      ` NSOP ${p[0]} ${p[1]} ${p[2]} ${p[3] ?? 0} ${p[4] ?? 0} ${p[5] ?? 0}${o.material ? ' ' + o.material : ''}`,
    );
    lines.push(' NSOV 0 0 0 0 0 0 0', ' NSOW 0 0 0 0 0 0', ' NSOS 1 1 1 1 1 1', ' NSOO 0 0 0 0 0 0');
    for (const line of o.extra ?? []) lines.push(' ' + line);
    o.params.forEach((v, j) => lines.push(` NSOD ${j + 1} ${v} 0 0 1 0 0 ""`));
  });
  lines.push(' DISZ 0', ' DIAM 0', '');
  return lines.join('\n');
}
/** objects: scene objects, optionally with coat: {face: coating name}; coatings: coatings by value. */
function build(objects, coatings = []) {
  const design = importDesign(zmx(objects), 'hunt.zmx');
  const edits = coatings.map(c => ({target: 'coating', op: 'add', ...c}));
  objects.forEach((o, i) => {
    if (o.coat) edits.push({target: 'object', id: i + 1, coatings: o.coat});
  });
  return edits.length ? patchDesign(design, edits) : design;
}

// ---- 1. Cylinder lens: a hit on a side face one rounding step outside the face was discarded.

// A 2 x 2 x 20 mm N-BK7 light guide in a 20 degree cone: every side hit is total
// internal reflection, so the light leaves through the exit face. The first
// detector covers that face, the second catches what passes beside it.
const guide = (kind, at, coat) => [
  source([0, 0, 0], {rays: 20000, hx: 0.5, hy: 0.5, ax: 20, ay: 20}),
  {
    ...(kind === 'block' ? block([...at, 0, 0, 0], 1, 1, 20) : cylens([...at, 0, 0, 0], 1, 1, 20, 0, 0)),
    ...(coat ? {coat} : {}),
  },
  detector([at[0], at[1], 21.01], {hx: 1.001, hy: 1.001, nx: 20, ny: 20, absorb: true}),
  detector([at[0], at[1], 21.02], {hx: 200, hy: 200, nx: 20, ny: 20, absorb: true}),
];

for (const [backend, wb] of Object.entries(benches)) {
  test(`${backend}: a light guide built as a cylinder lens guides the same light as the block`, async () => {
    for (const at of [
      [0, 0, 1],
      [0.3, -0.2, 1],
    ]) {
      const asBlock = await trace(wb, build(guide('block', at)));
      const asLens = await trace(wb, build(guide('cylens', at)));
      for (const k of [0, 1]) {
        assert.equal(
          asLens.detectors[k].hits,
          asBlock.detectors[k].hits,
          `guide at ${at}: rays on detector ${k + 1} (cylinder lens vs block)`,
        );
        near(
          asLens.detectors[k].power,
          asBlock.detectors[k].power,
          1e-9,
          `guide at ${at}: detector ${k + 1}`,
        );
      }
      near(asLens.metrics.escapedPower, asBlock.metrics.escapedPower, 1e-9, `guide at ${at}: escaped power`);
    }
  });
}

// The hunter's random scenes (repro/non-sequential/lib.mjs, randomScene with
// "extended" parts): a source at the origin, two to four solids in 14 mm
// slots, four detectors around them, sometimes a second source.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const SOBOL = 'NSCS 6 1 1 0 0 0 0 0 0 0 1 0',
  BILINEAR = 'NSCS 22 0 1 0 0 1';
const pick = (r, list) => list[Math.floor(r() * list.length)];
const uni = (r, a, b) => a + (b - a) * r();
function randomScene(seed, {rays, glasses, extended = false, coat = 'mirrors'}) {
  const r = rng(seed),
    objects = [],
    maxTilt = 35;
  objects.push(
    source([uni(r, -0.5, 0.5), uni(r, -0.5, 0.5), 0, uni(r, -4, 4), uni(r, -4, 4), uni(r, -180, 180)], {
      rays,
      power: uni(r, 0.5, 2),
      hx: uni(r, 0.2, 2),
      hy: uni(r, 0.2, 2),
      ax: r() < 0.3 ? 0 : uni(r, 0, 12),
      ay: r() < 0.3 ? 0 : uni(r, 0, 12),
      shape: r() < 0.5 ? 1 : 0,
      ashape: r() < 0.5 ? 1 : 0,
    }),
  );
  const coatings = [
    {name: 'HUNTAR', reflectance: 0.005},
    {name: 'HUNTBS', reflectance: 0.4, transmittance: 0.5},
    {name: 'HUNTHR', reflectance: 0.97, transmittance: 0},
  ];
  const slots = [10, 24, 38, 52],
    count = 2 + Math.floor(r() * 3);
  for (let k = 0; k < count; k++) {
    const z = slots[k],
      tilt = [uni(r, -maxTilt, maxTilt), uni(r, -maxTilt, maxTilt), uni(r, -180, 180)],
      pos = [uni(r, -1.5, 1.5), uni(r, -1.5, 1.5), z + uni(r, -1, 1), ...tilt];
    const kind = pick(
        r,
        extended
          ? ['cylens', 'cylens', 'evas', 'evas', 'block', 'slen', 'mirror']
          : ['block', 'block', 'cyl', 'cone', 'sphere', 'slen', 'slen', 'mirror', 'absorber'],
      ),
      glass = pick(r, glasses);
    let o;
    if (kind === 'block') o = block(pos, uni(r, 1, 3), uni(r, 1, 3), uni(r, 0.5, 5), glass);
    else if (kind === 'cyl') {
      const R = uni(r, 1, 3);
      o = {type: 'NSC_CBLK', pos, material: glass, params: [R, uni(r, 0.5, 5), R]};
    } else if (kind === 'cone')
      o = {type: 'NSC_CBLK', pos, material: glass, params: [uni(r, 1, 3), uni(r, 1, 5), uni(r, 1, 3)]};
    else if (kind === 'sphere') o = sphere([pos[0], pos[1], z, ...tilt], uni(r, 1, 4), glass);
    else if (kind === 'slen') {
      const a = uni(r, 1.5, 3),
        R1 = uni(r, 6, 40) * (r() < 0.8 ? 1 : -1),
        R2 = uni(r, 6, 40) * (r() < 0.8 ? -1 : 1);
      o = slen(pos, R1, R2, uni(r, 2.5, 4.5), a, glass);
    } else if (kind === 'cylens')
      o = cylens(
        pos,
        uni(r, 1.5, 3),
        uni(r, 1.5, 3),
        uni(r, 2.5, 4),
        uni(r, 8, 40) * (r() < 0.8 ? 1 : -1),
        r() < 0.3 ? 0 : uni(r, 8, 40) * (r() < 0.8 ? -1 : 1),
        glass,
      );
    else if (kind === 'evas')
      o = evas(
        pos,
        uni(r, 1.5, 3),
        uni(r, 2.5, 4.5),
        uni(r, 8, 30),
        uni(r, -1.5, 0),
        uni(r, 0, 2e-4),
        r() < 0.3 ? 0 : -uni(r, 8, 40),
        glass,
      );
    else if (kind === 'mirror') o = ellipse(pos, uni(r, 1, 3), uni(r, 1, 3), 'MIRROR');
    else o = ellipse(pos, uni(r, 0.5, 2), uni(r, 0.5, 2), 'ABSORB');
    if (r() < 0.5) {
      const name = pick(r, ['HUNTAR', 'HUNTBS', 'HUNTHR']);
      o.coat = ['sphere', 'mirror', 'absorber'].includes(kind)
        ? {0: name}
        : pick(r, [{1: name}, {2: name}, {1: name, 2: name}, {0: name}, {0: name, 1: name, 2: name}]);
      if (kind === 'absorber' || (coat === 'mirrors' && kind !== 'mirror')) delete o.coat;
    }
    objects.push(o);
  }
  objects.push(
    detector([uni(r, -1, 1), uni(r, -1, 1), 68, uni(r, -10, 10), uni(r, -10, 10), uni(r, -30, 30)], {
      hx: uni(r, 6, 14),
      hy: uni(r, 6, 14),
      nx: pick(r, [16, 33, 64, 100]),
      ny: pick(r, [16, 33, 64, 100]),
      absorb: r() < 0.5,
    }),
  );
  objects.push(detector([0, 0, -6, uni(r, -5, 5), uni(r, -5, 5), 0], {hx: 12, hy: 9, nx: 40, ny: 30}));
  objects.push(
    detector([11, 0, 30, 0, 90 + uni(r, -5, 5), 0], {hx: 30, hy: 10, nx: 60, ny: 20, absorb: r() < 0.5}),
  );
  objects.push(detector([0, -11, 30, 90 + uni(r, -5, 5), 0, 0], {hx: 10, hy: 30, nx: 20, ny: 60}));
  if (extended)
    objects.forEach(o => {
      if (o.type === 'NSC_SR2A' && r() < 0.5) o.extra = [SOBOL];
      if (o.type === 'NSC_DETE' && r() < 0.5) o.extra = [BILINEAR];
    });
  if (r() < 0.4)
    objects.push(
      source([uni(r, -3, 3), 9, 30 + uni(r, -15, 15), 90 + uni(r, -10, 10), 0, 0], {
        rays,
        power: uni(r, 0.2, 1),
        hx: 0.5,
        hy: 0.8,
        ax: uni(r, 0, 8),
        ay: uni(r, 0, 8),
        shape: 0,
        ashape: 1,
      }),
    );
  return build(objects, coatings);
}
/** Differences between two trace summaries, beyond rounding. */
function differences(a, b) {
  const diffs = [];
  const close = (x, y) =>
    x === y ||
    (x == null && y == null) ||
    (Number.isFinite(x) &&
      Number.isFinite(y) &&
      Math.abs(x - y) <= 1e-12 + 1e-9 * Math.max(Math.abs(x), Math.abs(y)));
  for (const key of [
    'inputPower',
    'recordedPower',
    'absorbedPower',
    'escapedPower',
    'truncatedPower',
    'launched',
  ])
    if (!close(a.metrics[key], b.metrics[key])) diffs.push(`${key} ${a.metrics[key]} vs ${b.metrics[key]}`);
  a.detectors.forEach((d, i) => {
    const e = b.detectors[i];
    if (d.hits !== e.hits) diffs.push(`detector ${d.object} hits ${d.hits} vs ${e.hits}`);
    for (const [name, x, y] of [
      ['power', d.power, e.power],
      ['rms', d.rmsRadius, e.rmsRadius],
      ['centroid x', d.centroid?.[0], e.centroid?.[0]],
      ['centroid y', d.centroid?.[1], e.centroid?.[1]],
    ])
      if (!close(x, y)) diffs.push(`detector ${d.object} ${name} ${x} vs ${y}`);
  });
  return diffs;
}
async function disagreements(seeds, options) {
  const out = [];
  for (const seed of seeds) {
    const design = randomScene(seed, options);
    const [c, r] = [
      await trace(benches.compiled, design, {seed: 1000 + seed}),
      await trace(benches.reference, design, {seed: 1000 + seed}),
    ];
    const diffs = differences(c, r);
    if (c.metrics.unresolvedRays) diffs.push(`compiled stopped ${c.metrics.unresolvedRays} rays`);
    if (diffs.length) out.push(`scene ${seed}: ${diffs.slice(0, 3).join('; ')}`);
  }
  return out;
}

test('the two tracers agree on 50 random scenes with cylinder lenses', async () => {
  // Hunter: ./run.sh diff1.mjs 201 50 2000 mirrors ext (15 of the 50 scenes differed).
  const seeds = Array.from({length: 50}, (_, i) => 201 + i);
  const differing = await disagreements(seeds, {
    rays: 2000,
    glasses: ['N-BK7', 'N-SF11', 'N-SF5'],
    extended: true,
  });
  assert.deepEqual(differing, []);
});

// ---- 2 and 3. Detectors that silently record nothing are rejected with the parts named.

for (const [backend, wb] of Object.entries(benches)) {
  test(`${backend}: two overlapping detectors in one plane are rejected, naming both`, async () => {
    const pair = (second, extra = {}) =>
      build([
        source([0, 0, 0], {rays: 2000}),
        detector([0, 0, 10], {hx: 3, hy: 3}),
        detector(second, {hx: 3, hy: 3, ...extra}),
      ]);
    const both = rejectedNaming(/detector 2/i, /detector 3/i, /same plane/i);
    await assert.rejects(trace(wb, pair([0, 0, 10])), both, 'same plane, same place');
    await assert.rejects(trace(wb, pair([0, 0, 10], {absorb: true})), both, 'second detector absorbing');
    await assert.rejects(trace(wb, pair([4, 0, 10])), both, 'same plane, partly overlapping');
    await assert.rejects(trace(wb, pair([0, 0, 10 + 1e-10])), both, "within the tracer's tie distance");
    await assert.rejects(trace(wb, pair([0, 0, 10, 0, 180, 0])), both, 'back to back');
    const inspection = await wb.execute({operation: 'inspect', design: pair([0, 0, 10])});
    assert.ok(
      inspection.issues.some(i => /detector 2/i.test(i.message) && /detector 3/i.test(i.message)),
      JSON.stringify(inspection.issues),
    );
    // Valid layouts: one micrometre apart, side by side in one plane, and crossing each other.
    for (const [label, second, hits] of [
      ['beside it in the same plane', [6.5, 0, 10], 0],
      ['crossing it at 90 degrees', [0, 0, 10, 0, 90, 0], 0],
      ['one micrometre behind', [0, 0, 10.001], 2000],
    ]) {
      const r = await trace(wb, pair(second));
      assert.deepEqual([r.detectors[0].hits, r.detectors[1].hits], [2000, hits], label);
      near(r.detectors[0].power, 1, 1e-12, label);
    }
    // Moving a detector into the other's plane by a placement-only edit is rejected as well.
    await assert.rejects(trace(wb, pair([0, 0, 10])), both, 'after a trace of a valid layout');
  });

  test(`${backend}: a detector in a source's emitting plane is rejected, naming detector and source`, async () => {
    const scene = (z, tilt = 0, sourceOptions = {}) =>
      build([
        source([0, 0, 0], {rays: 2000, ...sourceOptions}),
        detector([0, 0, z, tilt, 0, 0], {hx: 3, hy: 3}),
        detector([0, 0, 10], {hx: 3, hy: 3}),
      ]);
    const named = rejectedNaming(/detector 2/i, /source 1/i);
    await assert.rejects(trace(wb, scene(0)), named, 'in the source plane');
    await assert.rejects(trace(wb, scene(1e-10)), named, "within the tracer's minimum distance");
    // A point source lies in a tilted detector plane through it as well.
    await assert.rejects(trace(wb, scene(0, 30, {hx: 0, hy: 0, ax: 5, ay: 5})), named, 'point source');
    const inspection = await wb.execute({operation: 'inspect', design: scene(0)});
    assert.ok(
      inspection.issues.some(i => /detector 2/i.test(i.message) && /source 1/i.test(i.message)),
      JSON.stringify(inspection.issues),
    );
    // A detector that cuts through the emitting area at an angle is a valid layout.
    const tilted = await trace(wb, scene(0, 30));
    assert.equal(tilted.detectors[1].hits, 2000);
    // One micrometre in front of the source the detector records the launched power.
    const clear = await trace(wb, scene(0.001));
    assert.deepEqual([clear.detectors[0].hits, clear.detectors[1].hits], [2000, 2000]);
    near(clear.detectors[0].power, 1, 1e-12, 'launched power');
    await assert.rejects(trace(wb, scene(0)), named, 'after a trace of a valid layout');
    // A source that is switched off is not traced; switching it on for a run brings the check back.
    const second = build([
      source([0, 0, 0], {rays: 2000}),
      detector([0, 0, 5], {hx: 3, hy: 3}),
      source([0, 0, 5], {rays: 2000}),
    ]);
    const run = rays =>
      trace(wb, second, {
        seed: 3,
        sources: [
          {object: 1, rays: 2000},
          {object: 3, rays},
        ],
      });
    assert.equal((await run(0)).detectors[0].hits, 2000);
    await assert.rejects(run(2000), rejectedNaming(/detector 2/i, /source 3/i), 'source switched on');
  });

  test(`${backend}: emitting and collecting fibre cores side by side in one end face are a valid layout`, async () => {
    // Seven touching-distance cores (200 um, pitch 220 um): the centre emits, the ring collects.
    const core = (id, xUm, yUm, role) => ({
      id,
      xUm,
      yUm,
      role,
      diameterUm: 200,
      coreIndex: 1.457,
      cladding: [],
      naMode: 'specified',
      na: 0.22,
      powerW: role === 'emitter' ? 1 : 0,
      rays: role === 'emitter' ? 2000 : 1,
      wavelength: role === 'emitter' ? 1 : 0,
    });
    const ring = Array.from({length: 6}, (_, k) =>
      core(`c${k + 1}`, 220 * Math.cos((k * Math.PI) / 3), 220 * Math.sin((k * Math.PI) / 3), 'collector'),
    );
    const design = patchDesign(build([ellipse([0, 0, 5], 4, 4), detector([0, 0, -1], {hx: 3, hy: 3})]), [
      {
        target: 'fiber',
        op: 'add',
        name: 'probe',
        spec: {
          version: 1,
          layout: 'custom',
          pitchUm: 220,
          columns: 1,
          angular: 'uniform-radiance',
          detectorPixels: 8,
          cores: [core('c0', 0, 0, 'emitter'), ...ring],
        },
        position: [0, 0, 0, 0, 0, 0],
      },
    ]);
    const r = await trace(wb, design);
    near(r.metrics.inputPower, 1, 1e-12, 'emitted power');
    const collected = r.detectors.filter(d => d.fiber).reduce((sum, d) => sum + d.power, 0);
    assert.ok(collected > 0.001, `power returned by the mirror to the collecting cores: ${collected}`);
  });
}

// ---- 4. A coating defined by value under total internal reflection.

for (const [backend, wb] of Object.entries(benches)) {
  test(`${backend}: a coating by value reflects what it does not absorb beyond the critical angle`, async () => {
    // The light guide of test 1 with an anti-reflection coating on its side
    // faces: every side hit is total internal reflection, which a lossless
    // coating leaves untouched.
    const coatings = [
      {name: 'AR', reflectance: 0.005},
      {name: 'LOSSY', reflectance: 0.5, transmittance: 0.3},
    ];
    const bare = await trace(wb, build(guide('block', [0, 0, 1])));
    const coated = await trace(wb, build(guide('block', [0, 0, 1], {0: 'AR'}), coatings));
    assert.equal(coated.metrics.unresolvedRays ?? 0, 0, 'no ray stops at the coating');
    for (const k of [0, 1]) {
      assert.equal(coated.detectors[k].hits, bare.detectors[k].hits, `rays on detector ${k + 1}`);
      near(coated.detectors[k].power, bare.detectors[k].power, 1e-9, `power on detector ${k + 1}`);
    }
    near(coated.metrics.absorbedPower, bare.metrics.absorbedPower, 1e-9, 'absorbed power');
    assert.ok(
      !coated.warnings.some(w => /total internal reflection/i.test(w)),
      `no standing warning for a coating by value: ${JSON.stringify(coated.warnings)}`,
    );

    // One reflection at 60 degrees inside N-BK7 (critical angle 41.2 degrees):
    // a collimated beam starts inside a 10 x 10 x 30 mm block, meets a side
    // face once and ends on an absorbing detector inside the glass.
    const bounce = coat => [
      source([0, 0, 5, -30, 0, 0], {rays: 2000, hx: 0.5, hy: 0.5}),
      {...block([0, 0, 0], 5, 5, 30), ...(coat ? {coat: {0: coat}} : {})},
      detector([0, 0, 25], {hx: 4.9, hy: 4.9, nx: 20, ny: 20, absorb: true}),
    ];
    const [plain, lossless, lossy] = [
      await trace(wb, build(bounce())),
      await trace(wb, build(bounce('AR'), coatings)),
      await trace(wb, build(bounce('LOSSY'), coatings)),
    ];
    assert.equal(plain.detectors[0].hits, 2000, 'every ray reaches the detector after one reflection');
    assert.ok(plain.detectors[0].power > 0.99, `bulk absorption only: ${plain.detectors[0].power}`);
    near(lossless.detectors[0].power / plain.detectors[0].power, 1, 1e-12, 'lossless coating');
    near(lossy.detectors[0].power / plain.detectors[0].power, 0.8, 1e-12, 'reflectance + transmittance');
    near(lossy.metrics.absorbedPower, lossy.metrics.inputPower, 1e-12, 'the rest is absorbed');
    assert.equal(lossy.metrics.unresolvedRays ?? 0, 0);
  });
}

test('a coating by value under total internal reflection: the two tracers agree', async () => {
  const coatings = [{name: 'AR', reflectance: 0.005}];
  const design = build(guide('block', [0.3, -0.2, 1], {0: 'AR', 1: 'AR', 2: 'AR'}), coatings);
  const [c, r] = [await trace(benches.compiled, design), await trace(benches.reference, design)];
  assert.deepEqual(differences(c, r), []);
  assert.equal(c.metrics.unresolvedRays, 0);
  // Hunter: ./run.sh diff1.mjs 1 12 2000 all (10 of 12 scenes lost 0.1 to 36 % of the power).
  const seeds = Array.from({length: 12}, (_, i) => 1 + i);
  const differing = await disagreements(seeds, {
    rays: 2000,
    glasses: ['N-BK7', 'N-SF11', 'N-SF5'],
    coat: true,
  });
  assert.deepEqual(differing, []);
});

for (const [backend, wb] of Object.entries(benches)) {
  test(`${backend}: a TABLE coating from a coating file says what is assumed beyond the critical angle`, async () => {
    const byValue = build(guide('block', [0, 0, 1], {0: 'AR'}), [{name: 'AR', reflectance: 0.005}]);
    // The same table as a coating file would carry it: without the note that addCoating writes.
    const fromFile = structuredClone(byValue);
    const file = fromFile.dependencies.find(d => d.kind === 'coatings');
    file.text = file.text.replace(/^!.*\n/, '');
    assert.match(file.text, /^TABLE AR\n/);
    const r = await trace(wb, fromFile);
    const warning = r.warnings.find(w => /^AR: /.test(w));
    assert.ok(warning, JSON.stringify(r.warnings));
    assert.match(warning, /critical angle/i);
    assert.match(warning, /transmit nothing/i);
    assert.match(warning, /reflect/i);
    assert.doesNotMatch(warning, /not covered/i);
    const inspection = await wb.execute({operation: 'inspect', design: byValue});
    assert.deepEqual(inspection.issues, []);
    assert.ok(!inspection.warnings.some(w => /^AR: /.test(w)), JSON.stringify(inspection.warnings));
  });
}

// ---- 5. Rays that are reflected many times inside a ball lens.

// The sphere normal was hit point / radius: not a unit vector once the hit
// point is off the surface by rounding. Each internal reflection then
// multiplied that error by 1 + 16 cos^4(incidence), about 8 near the critical
// angle of N-SF5, and after ten reflections it reached the tracers' 1e-9 mm
// thresholds: one tracer stopped the ray or took another path than the other.
const ball = (sourceAt, sourceOptions) => [
  source(sourceAt, sourceOptions),
  sphere([0, 0, 10], 2.4, 'N-SF5'),
  detector([0, 0, 30], {hx: 20, hy: 20, absorb: true}),
];

for (const [backend, wb] of Object.entries(benches)) {
  test(`${backend}: a ray reflected many times inside a ball lens stays on its surface`, async () => {
    // A thin beam 0.2 um inside the rim of the ball: it enters near grazing
    // incidence and then meets the surface just below the critical angle,
    // where most of the light is reflected back into the ball.
    const design = build(ball([2.3998, 0, 0], {rays: 200, hx: 5e-5, hy: 5e-5}));
    const r = await wb.execute({operation: 'trace', design, options: {seed: 3}, full: true});
    assert.equal(r.metrics.unresolvedRays ?? 0, 0, JSON.stringify(r.unresolved));
    let most = 0,
      worst = 0;
    for (const path of r.paths) {
      const off = path.points
        .map(q => Math.abs(Math.hypot(q[0], q[1], q[2] - 10) - 2.4))
        .filter(distance => distance < 1e-3);
      most = Math.max(most, off.length);
      worst = Math.max(worst, ...off);
    }
    assert.ok(most >= 12, `most surface points of one ray: ${most}`);
    assert.ok(worst < 1e-12, `largest distance of a surface point from the sphere: ${worst} mm`);
  });
}

test('the two tracers agree on scenes with a sphere', async () => {
  // Hunter: ./run.sh sph1.mjs (a beam that overfills the ball: compiled stopped
  // 1 or 2 of 20,000 rays, the reference rejected the trace) ...
  for (const seed of [3, 4]) {
    const design = build(ball([0, 0, 0], {rays: 20000, hx: 3, hy: 3}));
    const [c, r] = [
      await trace(benches.compiled, design, {seed}),
      await trace(benches.reference, design, {seed}),
    ];
    assert.equal(c.metrics.unresolvedRays, 0, `seed ${seed}`);
    assert.deepEqual(differences(c, r), [], `seed ${seed}`);
  }
  // ... and ./run.sh t4.mjs 66 (two tilted blocks and a sphere: one ray landed
  // 38 mm apart, RMS radius on detector 7 10.269 against 11.447 mm).
  assert.deepEqual(await disagreements([66], {rays: 2000, glasses: ['N-BK7', 'N-SF11', 'N-SF5']}), []);
});

// ---- 6. The reference summary carries the pixel fields of the compiled one.

test('reference backend: the detector summary has pixels, rmsInPixels and peakIrradiance', async () => {
  const design = createDesign({preset: 'nsc-singlet'});
  const options = {seed: 1, rays: 5000};
  const [c, r] = [
    await trace(benches.compiled, design, options),
    await trace(benches.reference, design, options),
  ];
  const [dc, dr] = [c.detectors[0], r.detectors[0]];
  assert.ok(dc.pixels && Number.isFinite(dc.rmsInPixels) && dc.peakIrradiance > 0, JSON.stringify(dc));
  assert.deepEqual(dr.pixels, dc.pixels);
  near(dr.rmsInPixels, dc.rmsInPixels, 1e-9, 'rmsInPixels');
  near(dr.peakIrradiance / dc.peakIrradiance, 1, 1e-9, 'peakIrradiance');
  near(dr.rmsInPixels, dr.rmsRadius / Math.max(...dr.pixels.pitch), 1e-12, 'rmsInPixels definition');
});

test('the detector summary tolerates sparse and malformed grids and pixel lists', () => {
  const row = detector =>
    summarizeResult({detectors: [{object: 1, hits: 1, power: 1, ...detector}]}).detectors[0];
  // Pixel counts and the peak come from the pixel centres and the grid when the tracer gives no counts.
  const full = row({
    width: 4,
    height: 2,
    rmsRadius: 1,
    x: [-1.5, -0.5, 0.5, 1.5],
    y: new Float64Array([-0.5, 0.5]),
    grid: [[0, 0.25, 0, 0], new Float64Array([0, 0, 0.75, 0])],
  });
  assert.deepEqual(full.pixels, {nx: 4, ny: 2, pitch: [1, 1]});
  assert.equal(full.rmsInPixels, 1);
  assert.equal(full.peakIrradiance, 0.75);
  assert.equal(row({grid: [[0, 0]]}).peakIrradiance, 0, 'an empty detector has peak 0');
  // No rows of numbers: no peak, and no error.
  for (const grid of [new Array(100), [], [undefined, null], [[], []], [['a', NaN]], 'text', 5, {}, null])
    assert.ok(!Object.hasOwn(row({grid}), 'peakIrradiance'), JSON.stringify(grid));
  assert.equal(
    row({grid: [undefined, [0.5, NaN], 'no']}).peakIrradiance,
    0.5,
    'rows that are lists still count',
  );
  // Pixel centres that are not lists give no pixel counts.
  for (const x of ['abcd', 4, {length: 4}, null, undefined])
    assert.ok(!Object.hasOwn(row({width: 4, height: 2, x, y: [0, 1]}), 'pixels'), JSON.stringify(x));
  // Counts and a peak that the tracer reports are used as they are.
  const given = row({width: 4, height: 2, nx: 8, ny: 4, peakIrradiance: 3, grid: new Array(4)});
  assert.deepEqual([given.pixels.nx, given.pixels.ny, given.peakIrradiance], [8, 4, 3]);
});

// ---- 7. Unknown lines inside an object block, and bare carriage returns.

const coatedSinglet = () => {
  const base = createDesign({preset: 'nsc-singlet'});
  const lens = base.objects.find(o => o.type === 'NSC_SLEN').index;
  return {
    lens,
    design: patchDesign(base, [
      {target: 'coating', op: 'add', name: 'HALF', reflectance: 0.5},
      {target: 'object', id: lens, coatings: {1: 'HALF'}},
    ]),
  };
};

test('an unknown line inside an NSC object block is kept with the object', () => {
  const {lens, design} = coatedSinglet();
  const text = design.source.text;
  const coating = design.objects.find(o => o.index === lens).raw.find(l => /NSCS/.test(l));
  const edited = text.replace(coating, ' FOOB 1 2 3\n' + coating);
  assert.notEqual(edited, text);
  const before = importDesign(text, 'x.zmx'),
    after = importDesign(edited, 'x.zmx');
  const raw = d => d.objects.find(o => o.index === lens).raw.map(l => l.trim());
  const expected = raw(before);
  expected.splice(expected.indexOf(coating.trim()), 0, 'FOOB 1 2 3');
  assert.deepEqual(raw(after), expected, 'the line and every record after it stay in the object');
  assert.deepEqual(
    after.objects.map(o => o.parameters),
    before.objects.map(o => o.parameters),
  );
  // The records of the surface after the last object are not object records.
  const last = d => d.objects.at(-1).raw.map(l => l.trim().split(/\s+/)[0]);
  assert.ok(
    last(after).every(key => /^NS/.test(key)),
    last(after).join(' '),
  );
  assert.deepEqual(last(after), last(before));
  // An unknown line between two objects belongs to the object list as well.
  const second = text.split('\n').filter(l => /^\s*NSOH\s/.test(l))[1];
  const between = importDesign(text.replace(second, ' FOOB 1 2 3\n' + second), 'x.zmx');
  assert.equal(between.objects.length, before.objects.length);
  assert.equal(between.objects[0].raw.at(-1).trim(), 'FOOB 1 2 3');
});

for (const [backend, wb] of Object.entries(benches)) {
  test(`${backend}: an unknown line inside an NSC object block is rejected by the engine`, async () => {
    const {lens, design} = coatedSinglet();
    const coating = design.objects.find(o => o.index === lens).raw.find(l => /NSCS/.test(l));
    const bad = structuredClone(design);
    bad.source.text = bad.source.text.replace(coating, ' FOOB 1 2 3\n' + coating);
    const reread = d => importDesign(d.source.text, 'x.zmx');
    const carry = d => ({...reread(d), dependencies: d.dependencies});
    const good = await trace(wb, carry(design), {seed: 1});
    near(good.detectors[0].power, 0.487, 0.02, 'half-coated lens');
    const named = rejectedNaming(new RegExp(`object ${lens}`, 'i'), /FOOB/);
    await assert.rejects(trace(wb, carry(bad), {seed: 1}), named);
    const inspection = await wb.execute({operation: 'inspect', design: carry(bad)});
    assert.ok(
      inspection.issues.some(i => i.object === lens && /FOOB/.test(i.message)),
      JSON.stringify(inspection.issues),
    );
  });
}

test('an NSC file with bare carriage-return line ends is read like any other', async () => {
  const lf = createDesign({preset: 'nsc-singlet'}).source.text.replace(/\r\n/g, '\n'),
    cr = lf.replace(/\n/g, '\r');
  assert.ok(!cr.includes('\n') && cr.includes('\r'));
  const strip = design => ({...design, source: null});
  assert.deepEqual(strip(importDesign(cr, 'cr.zmx')), strip(importDesign(lf, 'cr.zmx')));
  assert.ok(importDesign(cr, 'cr.zmx').objects.length >= 3);
  const [a, b] = [
    await trace(benches.compiled, importDesign(cr, 'cr.zmx'), {seed: 1, rays: 2000}),
    await trace(benches.compiled, importDesign(lf, 'cr.zmx'), {seed: 1, rays: 2000}),
  ];
  assert.equal(a.detectors[0].power, b.detectors[0].power);
});
