// Fixed-work Monte Carlo timing. Compare warm medians and precision, not
// timing assertions in CI. No external design files, catalogues or network.
import {availableParallelism, cpus} from 'node:os';
import {execFileSync} from 'node:child_process';
import {Workbench} from '../headless/api.mjs';
import {createDesign, patchDesign} from '../headless/design.mjs';

const design = createDesign({preset: 'raman-probe'});
const seed = 42,
  grid = 32,
  rays = 20000,
  repeats = 5;
// Vary width separately from resolution so that the effect of the finite
// boundary can be distinguished from the effect of voxel averaging.
async function convergence() {
  const wb = new Workbench({threads: Math.min(10, availableParallelism())});
  const rows = [];
  try {
    for (const preset of ['raman-probe', 'raman-focus', 'raman-dichroic']) {
      const base = createDesign({preset});
      const w = base.raman.width;
      for (const [width, grid] of [
        [w, 32],
        [w, 64],
        [1.5 * w, 64],
      ]) {
        const design = patchDesign(base, [{target: 'raman', sample: {width}}]);
        const r = await wb.execute({
          operation: 'raman',
          design,
          options: {method: 'combined', rays: 200000, grid, seed, maps: false},
        });
        const {adjoint: a, forward: f} = r;
        rows.push({
          preset,
          widthMm: width,
          grid,
          threads: r.threads,
          seed: r.seed,
          rays: r.rays,
          adjoint: a.detected,
          forward: f.detected,
          adjointSE: a.standardError,
          forwardSE: f.standardError,
          sigma: (a.detected - f.detected) / Math.hypot(a.standardError, f.standardError),
          medianDepthMm: a.medianDepth,
          depth90Mm: a.depth90,
          truncated: a.truncated + f.truncated,
          warnings: r.warnings,
        });
      }
    }
    return rows;
  } finally {
    await wb.close();
  }
}
const compare = process.argv.includes('--convergence');
const rows = [];
if (!compare)
  for (const threads of new Set([
    1,
    Math.min(4, availableParallelism()),
    Math.min(10, availableParallelism()),
  ])) {
    const wb = new Workbench({threads});
    try {
      const options = {seed, grid, rays, maps: true, paths: true};
      const measure = method => wb.execute({operation: 'raman', design, options: {...options, method}});
      const cold = await measure('combined');
      const timings = {forward: [], adjoint: [], combined: []};
      for (let i = 0; i < repeats; i++) {
        for (const key of Object.keys(timings)) {
          const run = await measure(key);
          for (const mode of ['adjoint', 'forward'])
            if (run[mode] && run[mode].detected !== cold[mode].detected)
              throw Error('Non-repeatable signal.');
          timings[key].push(run.timing.engineMs);
        }
      }
      const median = a => a.sort((x, y) => x - y)[Math.floor(a.length / 2)];
      const modes = {};
      for (const [key, a] of Object.entries(timings)) {
        modes[key] = {medianMs: median(a), minMs: a[0], maxMs: a.at(-1)};
        const data = cold[key];
        if (data)
          Object.assign(modes[key], {
            detected: data.detected,
            standardError: data.standardError,
            relativeError: data.standardError / data.detected,
            steps: data.tissueSteps,
          });
      }
      rows.push({threads, coldMs: cold.timing.engineMs, ...modes});
    } finally {
      await wb.close();
    }
  }
console.log(
  JSON.stringify(
    {
      commit: execFileSync('git', ['rev-parse', '--short', 'HEAD'], {encoding: 'utf8'}).trim(),
      modified: Boolean(execFileSync('git', ['status', '--porcelain'], {encoding: 'utf8'}).trim()),
      model: cpus()[0].model,
      backend: 'native-raman',
      node: process.version,
      ...(compare
        ? {convergence: await convergence()}
        : {seed, rays, grid, repeats, probe: design.name, widthMm: design.raman.width, rows}),
    },
    null,
    2,
  ),
);
