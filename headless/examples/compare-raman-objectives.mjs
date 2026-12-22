// node examples/compare-raman-objectives.mjs [--quick] > objectives.json
// Hold the sample, laser, splitter, edge and coupler fixed in all five runs.
import {readFileSync} from 'node:fs';
import {Workbench, describeDesign, importDesign, patchDesign} from '../headless/index.mjs';

const read = file => importDesign(readFileSync(new URL(file, import.meta.url), 'utf8'));
const original = read('raman-edge.optics.json');
const swap = patchDesign(original, [{target: 'object', id: 2, material: 'F_SILICA'}]);
const refocus = (design, objectiveZ, fiberZ) =>
  patchDesign(design, [
    {target: 'object', id: 2, position: [0, 0, objectiveZ, 0, 0, 0]},
    {target: 'object', id: 5, position: [0, -0.331, fiberZ, 0, 0, 0]},
  ]);

export const probes = {
  original,
  bk7Refocused: refocus(original, 11.833, -28.95),
  silicaUnfocused: swap,
  silicaRefocused: refocus(swap, 9.317, -29.1),
  silicaThin: read('raman-silica.optics.json'),
};

// Request identical bins in identical order. The defaults depend on which
// material comes first, which would change the random streams for glass.
const shifts = [...original.raman.peaks.map(p => p.shift), 501, 632, 1080, 440];
const glass = [2, 3, 4, 7].map(object => ({object, peaks: shifts.map(shift => ({shift}))}));
export const settings = (seed, quick = false) => ({
  method: 'combined',
  source: 1,
  detectors: [6],
  rays: quick ? 50000 : 1000000,
  seed,
  grid: quick ? 48 : 64,
  maps: false,
  paths: false,
  glass,
});

// Replace the tissue with a fine, absorbing detector at its front surface
// on a separate copy. A wider field is needed for the unadjusted lens.
export async function pumpSpot(wb, design, halfWidth, rays) {
  const plane = patchDesign(design, [
    {target: 'raman', op: 'remove'},
    {
      target: 'object',
      op: 'add',
      type: 'NSC_DETE',
      material: 'ABSORB',
      position: [...design.raman.origin, 0, 0, 0],
      parameters: {1: halfWidth, 2: halfWidth, 3: 1024, 4: 1024},
    },
  ]);
  const options = {rays, seed: 4213};
  const trace = await wb.execute({operation: 'trace', design: plane, options, timeoutMs: 300000});
  const spot = trace.detectors.find(d => d.object === plane.objects.at(-1).index);
  if (!spot?.power || !Number.isFinite(spot.rmsRadius)) throw Error('Unresolved pump focus.');
  return {
    ...options,
    halfWidthMm: halfWidth,
    powerW: spot.power,
    rmsRadiusUm: 1000 * spot.rmsRadius,
    rmsInPixels: spot.rmsInPixels,
  };
}

const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
const estimate = (rows, key, error) => {
  const values = rows.map(r => r[key]),
    errors = rows.map(r => r[error]);
  if (!values.every(Number.isFinite)) throw Error('Unresolved ' + key + '. Increase histories.');
  return {
    mean: mean(values),
    standardError: errors.every(Number.isFinite) ? Math.hypot(...errors) / rows.length : null,
  };
};

// Use paired seeds for ratios. The linearized residual includes covariance
// between the two runs. One quick run cannot estimate a between-seed error.
function ratio(rows, baseline, value) {
  const x = rows.map(value),
    y = baseline.map(value),
    n = x.length;
  const denominator = mean(y);
  if (!(denominator > 0) || !x.every(Number.isFinite)) throw Error('Ratio unresolved.');
  const r = mean(x) / denominator;
  const se =
    n < 2 ? null : Math.hypot(...x.map((v, i) => v - r * y[i])) / (denominator * Math.sqrt(n * (n - 1)));
  return {ratio: r, pairedStandardError: se};
}
const optic = (r, id) => r.glass.optics.find(o => o.object === id);
const response = (r, shift) => optic(r, 2).peaks.find(p => p.shift === shift);

export function summarize(runs, spots = {}) {
  const baseline = runs.original;
  const {rays, grid, unit} = baseline[0];
  const seeds = baseline.map(r => r.seed);
  const output = {};
  for (const [key, design] of Object.entries(probes)) {
    const rows = runs[key];
    if (
      rows.length !== seeds.length ||
      rows.some(
        (r, i) =>
          r.seed !== seeds[i] ||
          r.rays !== rays ||
          r.grid.nx !== grid.nx ||
          r.adjoint.truncated ||
          r.forward.truncated ||
          r.warnings.some(w => w.includes('truncated')),
      )
    )
      throw Error('Check sampling, seeds and path limits for ' + key);
    const {objects} = describeDesign(design);
    const z = id => objects.find(o => o.id === id).position[2];
    const sample = mode => {
      const ms = rows.map(r => r[mode]);
      return {
        collectedFraction: estimate(ms, 'efficiency', 'efficiencyStandardError'),
        detected: estimate(ms, 'detected', 'standardError'),
        laserW: estimate(ms, 'elasticPower', 'elasticStandardError'),
        medianDepthMm: mean(ms.map(m => m.medianDepth)),
        epitheliumFraction: mean(ms.map(m => m.layers[0].fraction)),
        vsOriginal: ratio(rows, baseline, r => r[mode].efficiency),
        detectedVsOriginal: ratio(rows, baseline, r => r[mode].detected),
      };
    };
    output[key] = {
      objectiveZmm: z(2),
      pumpSpot: spots[key],
      fiberZmm: z(5),
      objectiveMaterial: optic(rows[0], 2).material,
      adjoint: sample('adjoint'),
      forward: sample('forward'),
      conditionalCoreCoupling: estimate(
        rows.map(r => r.forward.fiber),
        'coupling',
        'couplingStandardError',
      ),
      sampleBands: rows[0].adjoint.peaks.map(({shift, wavelengthNm}, i) => ({
        shift,
        wavelengthNm,
        collectedFraction: estimate(
          rows.map(r => r.adjoint.peaks[i]),
          'efficiency',
          'efficiencyStandardError',
        ),
      })),
      objectivePumpTrackWmm: mean(rows.map(r => optic(r, 2).pumpTrackWmm)),
      objectiveBands: shifts.map(shift => {
        const peaks = rows.map(r => response(r, shift));
        const vsOriginal = ratio(rows, baseline, r => response(r, shift).detectedPerCoefficient);
        return {
          shift,
          wavelengthNm: peaks[0].wavelengthNm,
          responseWmm: estimate(peaks, 'detectedPerCoefficient', 'standardErrorPerCoefficient'),
          vsOriginal,
          breakEvenConversionRatio: vsOriginal.ratio > 0 ? 1 / vsOriginal.ratio : null,
        };
      }),
      bySeed: rows.map(r => ({
        seed: r.seed,
        collectedFraction: r.adjoint.efficiency,
        forwardFraction: r.forward.efficiency,
        objective1080Wmm: response(r, 1080).detectedPerCoefficient,
      })),
    };
  }
  return {
    seeds,
    historiesPerBand: rays,
    grid: grid.nx,
    sampleUnit: unit,
    probes: output,
    notes: [
      'Collected fraction is accepted over generated sample Stokes power. Conditional core coupling uses power incident on the front of the core.',
      'Each objective response is W·mm per unit photon conversion probability per mm. Multiply the response ratio by the candidate/original conversion ratio at the same shift to obtain the background ratio.',
      'One sampling SE excludes grid, alignment, calibration and model error. Ratios use common seeds. Optical coatings are illustrative.',
    ],
  };
}

if (import.meta.main) {
  const quick = process.argv.includes('--quick');
  const wb = new Workbench();
  const runs = {},
    spots = {};
  try {
    for (const [key, design] of Object.entries(probes)) {
      spots[key] = await pumpSpot(wb, design, key === 'silicaUnfocused' ? 1 : 0.25, quick ? 50000 : 500000);
      runs[key] = [];
      for (const seed of quick ? [73] : [73, 121, 927, 2026]) {
        runs[key].push(
          await wb.execute({
            operation: 'raman',
            design,
            options: settings(seed, quick),
            timeoutMs: 300000,
          }),
        );
      }
    }
  } finally {
    await wb.close();
  }
  console.log(JSON.stringify(summarize(runs, spots), null, 2));
}
