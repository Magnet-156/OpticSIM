// From headless, run node examples/compare-raman-edge.mjs > edge-summary.json
// Each pair uses common random numbers. Different pairs use independent seeds.
import {readFileSync} from 'node:fs';
import {Workbench, importDesign} from '../headless/index.mjs';

const read = file => readFileSync(new URL(file, import.meta.url), 'utf8');
const design = importDesign(read('raman-edge.optics.json'));
const settings = JSON.parse(read('raman-edge-run.json'));
const seeds = [settings.seed, 121, 927, 2026];
const runs = [];
const wb = new Workbench();
try {
  for (const seed of seeds) {
    const result = await wb.execute({
      operation: 'raman',
      design,
      options: {...settings, seed, maps: false, paths: false},
      timeoutMs: 300000,
    });
    if (
      result.adjoint.truncated ||
      result.forward.truncated ||
      result.warnings.some(w => w.includes('truncated'))
    )
      throw Error('A path reached the bounce limit. Increase maxDepth before comparing.');
    runs.push(result);
  }
} finally {
  await wb.close();
}

const mean = xs => xs.reduce((sum, x) => sum + x, 0) / xs.length;
// Each reported SE for a mean propagates the independent per-seed
// jackknife estimates. Keep correlated pump/receiver and with/without
// estimates paired within a seed.
const estimate = (rows, key, seKey) => {
  const values = rows.map(r => r[key]),
    errors = rows.map(r => r[seKey]);
  if (!values.every(Number.isFinite) || !errors.every(Number.isFinite))
    throw Error('Unresolved ' + key + ' in one or more pairs.');
  return {mean: mean(values), standardError: Math.hypot(...errors) / rows.length};
};
function comparison(mode) {
  const a = runs.map(r => r.insertion[mode]);
  return {
    laserBeforeW: estimate(a, 'laserBeforeW', 'laserBeforeSE'),
    laserAfterW: estimate(a, 'laserAfterW', 'laserAfterSE'),
    rejectionDb: estimate(a, 'rejectionDb', 'rejectionDbSE'),
    sampleBefore: estimate(a, 'ramanBefore', 'ramanBeforeSE'),
    sampleAfter: estimate(a, 'ramanAfter', 'ramanAfterSE'),
    collectedFractionBefore: mean(a.map(m => m.collectionBefore)),
    collectedFractionAfter: mean(a.map(m => m.collectionAfter)),
    sampleLossFraction: estimate(a, 'ramanLoss', 'ramanLossSE'),
    peaks: a[0].peaks.map(({shift, wavelengthNm}, i) => ({
      shift,
      wavelengthNm,
      lossFraction: estimate(
        a.map(m => m.peaks[i]),
        'loss',
        'lossSE',
      ),
    })),
    bySeed: a.map((m, i) => ({
      seed: seeds[i],
      laserBeforeW: m.laserBeforeW,
      laserAfterW: m.laserAfterW,
      rejectionDb: m.rejectionDb,
      sampleLossFraction: m.ramanLoss,
      laserIncidence: runs[i][mode].laserIncidence,
      stokesIncidence: runs[i][mode].stokesIncidence,
    })),
  };
}
const glass = runs[0].glass.optics.map(({object, name, material, peaks}) => {
  const optic = r => r.optics.find(o => o.object === object);
  const rows = runs.map(r => optic(r.glass)),
    control = runs.map(r => optic(r.insertion.controlGlass));
  const spectrum = peaks.map(({shift, wavelengthNm, referenceBand}) => {
    const band = o => o?.peaks.find(p => p.shift === shift);
    const response = values =>
      estimate(values.map(band), 'detectedPerCoefficient', 'standardErrorPerCoefficient');
    return {
      shift,
      wavelengthNm,
      referenceBand,
      before: control.every(band) ? response(control) : null,
      after: response(rows),
    };
  });
  return {object, name, material, pumpTrackWmm: mean(rows.map(v => v.pumpTrackWmm)), peaks: spectrum};
});
console.log(
  JSON.stringify(
    {
      design: design.name,
      seeds,
      historiesPerBand: settings.rays,
      grid: settings.grid,
      sampleUnit: runs[0].unit,
      adjoint: comparison('adjoint'),
      forward: comparison('forward'),
      glassResponseUnit: 'W·mm',
      glass,
      notes: [
        'Sample loss refers to detected sample power. Glass response is separate.',
        'Multiply each glass response by the measured photon conversion coefficient in mm⁻¹ for that band to obtain watts.',
        'Sampling errors exclude model, calibration and grid errors. These are idealized coating tables.',
      ],
    },
    null,
    2,
  ),
);
