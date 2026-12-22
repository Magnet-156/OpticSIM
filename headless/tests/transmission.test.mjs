// Sequential transmission (0.16.0): Fresnel losses with the polarization
// carried through the system, coatings, bare and coated mirrors, bulk
// absorption from catalogue internal transmittance, and vignetting. Each
// reference is analytic and computed here from the Fresnel equations or the
// Beer-Lambert law; the indices are the design's own material lookup.
import test from 'node:test';
import assert from 'node:assert/strict';
import {Workbench} from '../headless/api.mjs';
import {createDesign, patchDesign} from '../headless/design.mjs';

const D = 0.5875618;
const rel = (a, b, tol, label) =>
  assert.ok(Math.abs(a - b) <= tol * Math.abs(b), `${label}: ${a} vs ${b} (relative ${tol})`);
const near = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b}`);

/** A flat plate of the given glass and thickness, one wavelength, one field angle (degrees, y). */
function plate({material = 'N-BK7', thickness = 5, angle = 0, wavelength = D, glasses = []} = {}) {
  const base = createDesign({preset: 'singlet'});
  const d = patchDesign({...base, glasses: [...base.glasses, ...glasses]}, [
    {target: 'surface', id: 's1', radius: 0, thickness, material},
    {target: 'surface', id: 's2', radius: 0, thickness: 20},
  ]);
  return {
    ...d,
    fields: [{x: 0, y: angle, weight: 1}],
    wavelengths: [{value: wavelength, weight: 1}],
    primary: 0,
  };
}
const index = async (wb, design, name, wavelength) =>
  (await wb.execute({operation: 'material', design, name, wavelengths: [wavelength]})).indices[0].n;
/** Power transmittances of one interface (Fresnel, real indices). */
function fresnel(n1, n2, cosI) {
  const sinT2 = (n1 / n2) ** 2 * (1 - cosI * cosI),
    cosT = Math.sqrt(1 - sinT2);
  const rs = (n1 * cosI - n2 * cosT) / (n1 * cosI + n2 * cosT),
    rp = (n2 * cosI - n1 * cosT) / (n2 * cosI + n1 * cosT);
  return {Ts: 1 - rs * rs, Tp: 1 - rp * rp, cosT};
}
const transmission = (wb, design, options = {}) =>
  wb.execute({operation: 'transmission', design, options: {rings: 3, arms: 6, ...options}});
const row = result => result.fields[0].wavelengths[0];
const surfacesOf = r => r.ledger.filter(e => e.type === 'surface');

test('uncoated N-BK7 plate at normal incidence: surfaces = (4n/(n+1)^2)^2', async () => {
  const wb = new Workbench();
  try {
    const d = plate();
    const n = await index(wb, d, 'N-BK7', D);
    const r = row(await transmission(wb, d));
    rel(r.surfaces, ((4 * n) / (n + 1) ** 2) ** 2, 1e-9, 'surfaces');
    assert.equal(r.geometric, 1);
    // The built-in N-BK7 entry carries extinction data k: tau = exp(-4 pi k d / lambda), d = 5 mm.
    const {k} = (await wb.execute({operation: 'material', design: d, name: 'N-BK7', wavelengths: [D]}))
      .indices[0];
    assert.ok(k > 0);
    rel(r.bulk, Math.exp((-4 * Math.PI * k * 5) / (D * 1e-3)), 1e-9, 'bulk');
    rel(r.total, r.surfaces * r.bulk, 1e-12, 'total');
  } finally {
    await wb.close();
  }
});

test('plate tilted 45 degrees: unpolarized (Ts^2 + Tp^2)/2, not ((Ts + Tp)/2)^2', async () => {
  const wb = new Workbench();
  try {
    const d = plate({angle: 45});
    const n = await index(wb, d, 'N-BK7', D);
    const a = fresnel(1, n, Math.cos(Math.PI / 4)),
      b = fresnel(n, 1, a.cosT);
    const expected = (a.Ts * b.Ts + a.Tp * b.Tp) / 2;
    const r = row(await transmission(wb, d));
    rel(r.surfaces, expected, 1e-9, 'surfaces at 45 deg');
    const averagedPerSurface = ((a.Ts + a.Tp) / 2) * ((b.Ts + b.Tp) / 2);
    assert.ok(Math.abs(expected - averagedPerSurface) > 1e-4, 'the test separates the two models');
  } finally {
    await wb.close();
  }
});

test("Brewster's angle: p passes fully, s follows Fresnel, unpolarized = (Ts1 Ts2 + 1)/2", async () => {
  const wb = new Workbench();
  try {
    const n = await index(wb, plate(), 'N-BK7', D);
    const brewster = (Math.atan(n) * 180) / Math.PI;
    const d = plate({angle: brewster});
    const a = fresnel(1, n, Math.cos(Math.atan(n))),
      b = fresnel(n, 1, a.cosT);
    near(a.Tp, 1, 1e-12, 'reference p at Brewster');
    const r = row(await transmission(wb, d));
    const [s1, s2] = surfacesOf(r);
    near(s1.p, 1, 1e-9, 'face 1 p');
    near(s2.p, 1, 1e-9, 'face 2 p (inside angle is Brewster too)');
    rel(s1.s, a.Ts, 1e-9, 'face 1 s');
    rel(s2.s, b.Ts, 1e-9, 'face 2 s');
    rel(r.surfaces, (a.Ts * b.Ts + 1) / 2, 1e-9, 'unpolarized');
  } finally {
    await wb.close();
  }
});

// Synthetic AGF glass (not vendor data): internal transmittance 0.5 over 10 mm at 0.5 um.
const ABSG = {
  name: 'ABSG',
  catalog: 'SYN',
  formula: 2,
  nd: 1.603,
  vd: 45,
  coefficients: [1.4, 0.008, 0.2, 0.04, 1, 100, 0, 0, 0, 0],
  min: 0.35,
  max: 2.5,
  transmission: [
    [0.5, 0.5, 10],
    [0.6, 0.8, 10],
  ],
  thermal: [0, 0, 0, 0, 0, 0, 20],
};
const NOIT = {...ABSG, name: 'NOIT', transmission: []};

test('bulk: tau = tau_ref^(path/d_ref), with the path lengthened by refraction; no data counts as 1 with a warning', async () => {
  const wb = new Workbench();
  try {
    const flat = plate({material: 'ABSG', thickness: 20, wavelength: 0.5, glasses: [ABSG]});
    const normal = row(await transmission(wb, flat));
    rel(normal.bulk, 0.5 ** (20 / 10), 1e-9, 'normal incidence');
    const n = await index(wb, flat, 'ABSG', 0.5);
    const tilted = plate({material: 'ABSG', thickness: 20, angle: 30, wavelength: 0.5, glasses: [ABSG]});
    const path = 20 / Math.sqrt(1 - (Math.sin(Math.PI / 6) / n) ** 2);
    const r = row(await transmission(wb, tilted));
    rel(r.bulk, 0.5 ** (path / 10), 1e-9, 'tilted 30 deg');
    const space = r.ledger.find(e => e.type === 'bulk');
    rel(space.internalTransmittance, 0.5 ** (path / 10), 1e-9, 'ledger glass space');
    rel(space.meanPathMm, path, 1e-9, 'ledger path');
    const none = await transmission(
      wb,
      plate({material: 'NOIT', thickness: 20, wavelength: 0.5, glasses: [NOIT]}),
    );
    assert.equal(row(none).bulk, 1);
    assert.ok(
      none.warnings.some(w => /NOIT/.test(w) && /internal.transmittance/i.test(w)),
      JSON.stringify(none.warnings),
    );
  } finally {
    await wb.close();
  }
});

test('coatings by value multiply; bare aluminium mirror 0.946040; coated mirror; unknown coating warns and counts as uncoated', async () => {
  const wb = new Workbench();
  try {
    const coated = patchDesign(plate(), [
      {target: 'coating', op: 'add', name: 'AR98', reflectance: 0.01, transmittance: 0.98},
      {target: 'coating', op: 'add', name: 'AR95', reflectance: 0.03, transmittance: 0.95},
      {target: 'surface', id: 's1', coating: 'AR98'},
      {target: 'surface', id: 's2', coating: 'AR95'},
    ]);
    const c = row(await transmission(wb, coated));
    rel(c.surfaces, 0.98 * 0.95, 1e-12, 'coated faces');
    // Same for a tilted beam: a coating by value is the same at every angle.
    rel(
      row(await transmission(wb, {...coated, fields: [{x: 0, y: 30, weight: 1}]})).surfaces,
      0.98 * 0.95,
      1e-12,
      'coated faces at 30 deg',
    );

    // Flat mirror, collimated on axis: every ray at normal incidence.
    const base = createDesign({preset: 'mirror'});
    const flat = {
      ...patchDesign(base, [{target: 'surface', id: 's1', radius: 0}]),
      fields: [{x: 0, y: 0, weight: 1}],
      wavelengths: [{value: D, weight: 1}],
      primary: 0,
    };
    const m = row(await transmission(wb, flat));
    const aluminium = (0.3 ** 2 + 49) / (1.7 ** 2 + 49);
    near(aluminium, 0.94604, 1e-6, 'reference');
    rel(m.surfaces, aluminium, 1e-12, 'bare mirror');
    const ledger = surfacesOf(m)[0];
    assert.equal(ledger.kind, 'mirror');
    rel(ledger.reflectance, aluminium, 1e-12, 'mirror ledger');
    const silver = patchDesign(flat, [
      {target: 'coating', op: 'add', name: 'R90', reflectance: 0.9, transmittance: 0},
      {target: 'surface', id: 's1', coating: 'R90'},
    ]);
    rel(row(await transmission(wb, silver)).surfaces, 0.9, 1e-12, 'coated mirror');

    const unknown = patchDesign(plate(), [{target: 'surface', id: 's1', coating: 'NOSUCHCOAT'}]);
    const u = await transmission(wb, unknown);
    const n = await index(wb, unknown, 'N-BK7', D);
    rel(row(u).surfaces, ((4 * n) / (n + 1) ** 2) ** 2, 1e-9, 'unknown coating = uncoated');
    assert.ok(
      u.warnings.some(w => /NOSUCHCOAT/.test(w)),
      `warning names the coating: ${JSON.stringify(u.warnings)}`,
    );
  } finally {
    await wb.close();
  }
});

test('vignetting: total = geometric x arriving mean; geometric matches the trace throughput; the ledger multiplies up', async () => {
  const wb = new Workbench();
  try {
    const base = createDesign({preset: 'singlet'});
    const clipped = {
      ...patchDesign(base, [
        {target: 'surface', id: 's1', aperture: {type: 'circular', min: 0, max: 3.5, x: 3.5, y: 3.5}},
      ]),
      wavelengths: [{value: D, weight: 1}],
      primary: 0,
    };
    const result = await transmission(wb, clipped, {rings: 6, arms: 12, fields: [1]});
    const r = row(result);
    assert.ok(r.geometric > 0.2 && r.geometric < 0.9, `vignetted: ${r.geometric}`);
    rel(r.total, r.geometric * r.arriving, 1e-12, 'total');
    assert.ok(r.arriving <= r.surfaces + 1e-15);
    const trace = await wb.execute({
      operation: 'trace',
      design: clipped,
      options: {fields: [1], pupilSampling: 'gaussian', rings: 6, arms: 12},
    });
    rel(r.geometric, trace.fields[0].spots[0].pupilTransmission, 1e-12, 'trace throughput');

    // Collimated normal-incidence plate: every ray is the same ray.
    const single = patchDesign(plate({material: 'ABSG', thickness: 20, wavelength: 0.5, glasses: [ABSG]}), [
      {target: 'coating', op: 'add', name: 'AR97', reflectance: 0.02, transmittance: 0.97},
      {target: 'surface', id: 's1', coating: 'AR97'},
    ]);
    const s = row(await transmission(wb, single));
    const product = s.ledger.reduce(
      (p, e) => p * (e.type === 'bulk' ? e.internalTransmittance : e.transmittance),
      1,
    );
    rel(product, s.surfaces * s.bulk, 1e-12, 'ledger product');
    rel(s.total, s.surfaces * s.bulk, 1e-12, 'total');
    assert.match(result.note, /single pass/i);
  } finally {
    await wb.close();
  }
});

test('a transmission call leaves trace and merit results bit-identical', async () => {
  const wb = new Workbench();
  try {
    const design = createDesign({preset: 'doublet'});
    const traceRequest = {
      operation: 'trace',
      design,
      options: {fields: 'all', pupilSampling: 'gaussian', rings: 6, arms: 12},
    };
    const merit = () => wb.engine.request({action: 'merit', design, options: {rings: 6, fields: [0, 1]}});
    const strip = r => JSON.stringify(r.fields);
    const before = [strip(await wb.execute(traceRequest)), strip(await merit())];
    const t = await wb.execute({operation: 'transmission', design});
    assert.ok(t.fields.length === design.fields.length);
    const after = [strip(await wb.execute(traceRequest)), strip(await merit())];
    assert.deepEqual(after, before);
  } finally {
    await wb.close();
  }
});

const CATALOG = process.env.OWB_CATALOG_DIR;
const VENDOR = process.env.OWB_VENDOR_DIR;

test(
  'a COATING.DAT coating by name: COATING.DAT "AR" (quarter-wave MgF2) gives R = ((ns - n1^2)/(ns + n1^2))^2',
  {skip: CATALOG ? false : 'set OWB_CATALOG_DIR to a folder with Coatings/COATING.DAT'},
  async () => {
    const wb = new Workbench();
    try {
      // Primary 0.5 um: the 0.25-wave layer is a quarter wave there. MgF2 n1 = 1.37978 at 0.5 um (COATING.DAT MATE table).
      const d = patchDesign(plate({wavelength: 0.5}), [
        {target: 'surface', id: 's1', coating: 'AR'},
        {target: 'surface', id: 's2', coating: 'AR'},
      ]);
      const ns = await index(wb, d, 'N-BK7', 0.5),
        n1 = 1.37978;
      const R = ((ns - n1 * n1) / (ns + n1 * n1)) ** 2;
      const r = await transmission(wb, d);
      assert.deepEqual(r.warnings, []);
      rel(row(r).surfaces, (1 - R) ** 2, 1e-9, 'AR on both faces');
    } finally {
      await wb.close();
    }
  },
);

test(
  'load keeps an allowed COAT record on the surface; an encrypted coating warns and counts as uncoated',
  {skip: CATALOG && VENDOR ? false : 'set OWB_CATALOG_DIR and OWB_VENDOR_DIR'},
  async () => {
    const wb = new Workbench();
    try {
      const file = `${VENDOR}/AC254-030-A.zmx`;
      const blocked = await wb.execute({operation: 'load', file});
      const allow = [...new Set(blocked.audit.blocking.map(b => b.record).filter(Boolean))];
      assert.ok(allow.includes('COAT'));
      const {design} = await wb.execute({operation: 'load', file, allowRecords: allow});
      assert.deepEqual(
        design.surfaces.map(s => s.coating ?? null),
        [null, 'THORASLAH64', null, 'THORASLAH64', null],
      );
      const coated = await wb.execute({operation: 'transmission', design, options: {fields: [0]}});
      const bare = await wb.execute({
        operation: 'transmission',
        design: {...design, surfaces: design.surfaces.map(({coating, ...s}) => s)},
        options: {fields: [0]},
      });
      assert.equal(coated.warnings.filter(w => /THORASLAH64.*uncoated/.test(w)).length, 2);
      assert.equal(coated.fields[0].summary.total, bare.fields[0].summary.total);
    } finally {
      await wb.close();
    }
  },
);
