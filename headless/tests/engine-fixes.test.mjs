// Regression tests for the three engine defects found by the December 2026
// review of the inherited v48 engine (0.14.0): floating apertures that were
// dropped on import, uncoated mirrors that reflected 100 %, and detectors
// lying on a traced surface that recorded nothing.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {createDesign, patchDesign, importDesign, exportDesign} from '../headless/design.mjs';
import {loadDesign, NON_OPTICAL} from '../headless/load.mjs';
import {extractComponent, VENDOR_RECORDS} from '../headless/component.mjs';
import {Workbench} from '../headless/api.mjs';

const near = (actual, expected, tolerance, label) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: ${actual} vs ${expected}`);
const benches = {
  compiled: new Workbench({threads: 1, pythonWorkers: 1}),
  reference: new Workbench({backend: 'reference', pythonWorkers: 1}),
};
after(() => Promise.all(Object.values(benches).map(wb => wb.close())));

// A 25 mm N-BK7 singlet in a 30 mm beam: the beam overfills the lens.
const zmx = aperture => `VERS 190513 80 123457 L123457
MODE SEQ
NAME floating aperture test
UNIT MM X W X CM MR CPMM
ENPD 30
ENVD 20 1 0
GCAT SCHOTT
RAIM 0 0 1 1 0 0 0 0 0
FTYP 0 0 1 1 0 0 0
XFLN 0
YFLN 0
FWGN 1
WAVM 1 0.5875618 1
PWAV 1
SURF 0
  TYPE STANDARD
  CURV 0 0 0 0 0
  DISZ INFINITY
SURF 1
  STOP
  TYPE STANDARD
  CURV 0.01 0 0 0 0
  DISZ 6
  GLAS N-BK7 0 0 1.5168 64.167 0
  DIAM 12.5 1 0 0 1 ""
  ${aperture} 0 12.5 0
SURF 2
  TYPE STANDARD
  CURV 0 0 0 0 0
  DISZ 180
  DIAM 12.5 1 0 0 1 ""
  ${aperture} 0 12.5 0
SURF 3
  TYPE STANDARD
  CURV 0 0 0 0 0
  DISZ 0
  DIAM 5 0 0 0 1 ""
`;

test('a floating aperture clips rays at the semi-diameter, exactly like the same circular aperture', async () => {
  const floating = importDesign(zmx('FLAP'), 'floating.zmx'),
    circular = importDesign(zmx('CLAP'), 'circular.zmx');
  assert.deepEqual(floating.surfaces[1].aperture, {type: 'circular', min: 0, max: 12.5, x: 12.5, y: 12.5});
  assert.deepEqual(
    floating.surfaces.map(s => s.aperture),
    circular.surfaces.map(s => s.aperture),
  );
  assert.ok(
    !floating.surfaces.some(s => s.raw.some(line => /^\s*FLAP\b/i.test(line))),
    'the FLAP record is consumed, not kept beside the aperture',
  );
  const trace = design => benches.compiled.execute({operation: 'trace', design, options: {rings: 12}});
  const [a, b] = [await trace(floating), await trace(circular)];
  assert.equal(a.metrics.launched, 469);
  assert.equal(a.metrics.lost, 138, 'rays outside the lens edge are lost');
  assert.deepEqual([a.metrics.lost, a.metrics.rms], [b.metrics.lost, b.metrics.rms]);
  // The aperture survives a ZMX round trip and is written once.
  const text = exportDesign(floating, 'zmx');
  assert.equal(text.match(/^\s*(CLAP|FLAP)\b/gm).length, 2, text);
  assert.deepEqual(
    importDesign(text, 'again.zmx').surfaces.map(s => s.aperture),
    floating.surfaces.map(s => s.aperture),
  );
});

test('a floating aperture without a radius uses the semi-diameter; other aperture records win', () => {
  const bare = importDesign(zmx('FLAP').replaceAll('FLAP 0 12.5 0', 'FLAP 0 0 0'), 'bare.zmx');
  assert.deepEqual(bare.surfaces[1].aperture, {type: 'circular', min: 0, max: 12.5, x: 12.5, y: 12.5});
  const both = importDesign(zmx('FLAP').replace('FLAP 0 12.5 0', 'FLAP 0 12.5 0\n  CLAP 0 10 0'), 'both.zmx');
  assert.equal(both.surfaces[1].aperture.max, 10, 'an explicit circular aperture is kept');
});

test('load and component carry a floating aperture over instead of dropping it as a drawing record', async () => {
  assert.ok(!NON_OPTICAL.includes('FLAP'));
  assert.equal(VENDOR_RECORDS.FLAP, undefined);
  const loaded = await loadDesign({
    text: zmx('FLAP'),
    filename: 'floating.zmx',
    allowRecords: ['non-optical'],
  });
  assert.equal(loaded.design.surfaces[1].aperture.type, 'circular');
  assert.ok(!loaded.audit.dropped.some(row => row.record === 'FLAP'));
  assert.deepEqual(
    loaded.audit.floatingApertures,
    [1, 2].map(i => ({surface: loaded.design.surfaces[i].id, radius: 12.5})),
  );
  const part = extractComponent({text: zmx('FLAP'), filename: 'floating.zmx'});
  assert.deepEqual(
    part.component.surfaces.slice(1, -1).map(s => [s.aperture.type, s.aperture.max]),
    [
      ['circular', 12.5],
      ['circular', 12.5],
    ],
  );
  assert.ok(!part.audit.dropped.some(row => row.record === 'FLAP'));
  assert.ok(
    part.audit.notes.some(note => /floating apertures/i.test(note)),
    JSON.stringify(part.audit.notes),
  );
});

// A 10 x 10 x 5 mm block in a 1 W beam at normal incidence, with the detector
// of the nsc-singlet preset (object 3) moved to z.
const base = createDesign({preset: 'nsc-singlet'});
const block = (z, material = 'N-BK7') =>
  patchDesign(base, [
    {
      target: 'object',
      id: 2,
      type: 'NSC_RBLK',
      material,
      position: [0, 0, 10, 0, 0, 0],
      parameters: {1: 5, 2: 5, 3: 5, 4: 5, 5: 5},
    },
    {target: 'object', id: 3, position: [0, 0, z, 0, 0, 0]},
  ]);
const traceOptions = {seed: 1, rays: 4000};

for (const [backend, wb] of Object.entries(benches)) {
  test(`${backend}: an uncoated MIRROR reflects as bulk aluminium and says so; a coating by value gives an ideal mirror`, async () => {
    // Fresnel reflectance of n = 0.7 + 7i at normal incidence from vacuum.
    const aluminium = ((0.7 - 1) ** 2 + 7 ** 2) / ((0.7 + 1) ** 2 + 7 ** 2);
    near(aluminium, 0.94604, 1e-5, 'reference value');
    // The transmissive detector in front of the mirror records the beam going in and coming back.
    const bare = await wb.execute({operation: 'trace', design: block(5, 'MIRROR'), options: traceOptions});
    near(bare.metrics.inputPower, 1, 1e-12, 'input power');
    near(bare.detectors[0].power, 1 + aluminium, 1e-9, 'incident plus reflected power');
    near(bare.metrics.absorbedPower, 1 - aluminium, 1e-9, 'power absorbed in the metal');
    assert.ok(
      bare.warnings.some(w => /object 2/i.test(w) && /alumini?um/i.test(w)),
      JSON.stringify(bare.warnings),
    );
    const ideal = patchDesign(block(5, 'MIRROR'), [
      {target: 'coating', op: 'add', name: 'IDEAL', reflectance: 1},
      {target: 'object', id: 2, coatings: {0: 'IDEAL', 1: 'IDEAL', 2: 'IDEAL'}},
    ]);
    const coated = await wb.execute({operation: 'trace', design: ideal, options: traceOptions});
    near(coated.detectors[0].power, 2, 1e-9, 'ideal mirror');
    assert.ok(!coated.warnings.some(w => /alumini?um/i.test(w)), 'a coated mirror carries no aluminium note');
  });

  test(`${backend}: a detector lying on a face of a solid is rejected instead of recording nothing`, async () => {
    const trace = design => wb.execute({operation: 'trace', design, options: traceOptions});
    const rejected = e =>
      ['PHYSICS_REJECTED', 'PHYSICS_AUDIT_FAILED'].includes(e.code) &&
      /detector 3/i.test(e.message) &&
      /object 2/i.test(e.message) &&
      e.retryable === false;
    await assert.rejects(trace(block(15)), rejected, 'back face');
    await assert.rejects(trace(block(10)), rejected, 'front face');
    await assert.rejects(trace(block(15 + 1e-10)), rejected, "within the tracer's tie distance");
    const clear = await trace(block(15.001));
    near(clear.detectors[0].power, 0.918538, 1e-5, 'one micrometre behind the back face');
    // Moving the detector onto the face by a placement-only edit is rejected as well.
    await assert.rejects(trace(block(15)), rejected, 'after a trace of the clear layout');
    // A detector in the same plane but beside the block is a valid layout.
    const beside = patchDesign(block(15), [{target: 'object', id: 3, position: [40, 0, 15, 0, 0, 0]}]);
    assert.equal((await trace(beside)).detectors[0].hits, 0);
    const inspection = await wb.execute({operation: 'inspect', design: block(15)});
    assert.ok(
      inspection.issues.some(i => /detector 3/i.test(i.message) && /object 2/i.test(i.message)),
      JSON.stringify(inspection.issues),
    );
    assert.deepEqual((await wb.execute({operation: 'inspect', design: block(15.001)})).issues, []);
  });
}
