#!/usr/bin/env node
// Reproducible headless workload benchmark.
//
//   node bench/benchmark.mjs [--root PATH] [--label NAME] [--out FILE] [--quick]
//
// --root selects the headless package to measure (default: this package), so
// the same script measures the preserved baseline and the current tree under
// identical conditions. Only the public Workbench API and CLI are used.
// Physical settings (rays, rings, seeds, detector sizes, budgets) are fixed in
// this file; nothing is reduced to make a run faster.
import {spawn} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir, cpus, totalmem, platform, release} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {performance} from 'node:perf_hooks';

const args = process.argv.slice(2);
const flag = name => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? undefined : args[i + 1];
};
const root = resolve(flag('root') ?? fileURLToPath(new URL('../', import.meta.url)));
const label = flag('label') ?? 'current';
const quick = args.includes('--quick');
const repeat = quick ? 3 : 9;
const api = await import(pathToFileURL(join(root, 'headless/index.mjs')).href);
const {Workbench, createDesign, patchDesign, exportDesign} = api;

const median = values => {
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const round = value => Math.round(value * 100) / 100;
async function time(fn) {
  const start = performance.now();
  const value = await fn();
  return {ms: performance.now() - start, value};
}
async function samples(n, fn) {
  const ms = [];
  let value;
  for (let i = 0; i < n; i++) {
    const r = await time(() => fn(i));
    ms.push(r.ms);
    value = r.value;
  }
  return {medianMs: round(median(ms)), minMs: round(Math.min(...ms)), n, value};
}

function cli(cliArgs) {
  return new Promise((resolvePromise, reject) => {
    const start = performance.now();
    const child = spawn(process.execPath, [join(root, 'bin/owb.mjs'), ...cliArgs], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '',
      stderr = '';
    child.stdout.on('data', d => (stdout += d));
    child.stderr.on('data', d => (stderr += d));
    child.on('error', reject);
    child.on('close', code =>
      code === 0 ? resolvePromise({ms: performance.now() - start, stdout}) : reject(new Error(stderr)),
    );
  });
}

// A larger NSC workload than the preset: 4 mm source, 6 mm lens aperture,
// 512 x 512 detector over 4 mm. The preset's physics and materials are kept.
function nscLarge() {
  return patchDesign(createDesign({preset: 'nsc-singlet'}), [
    {target: 'object', id: 1, parameters: {6: 4, 7: 4}},
    {target: 'object', id: 2, parameters: {3: 6, 4: 6, 8: 6, 9: 6}},
    {target: 'object', id: 3, parameters: {1: 2, 2: 2, 3: 512, 4: 512}},
  ]);
}

const report = {
  label,
  root,
  date: new Date().toISOString(),
  quick,
  environment: {
    node: process.version,
    platform: `${platform()} ${release()}`,
    cpu: cpus()[0]?.model,
    logicalCpus: cpus().length,
    memoryGB: Math.round(totalmem() / 2 ** 30),
    python: process.env.OWB_PYTHON ?? 'python3',
  },
  workloads: {},
};
const W = report.workloads;
const dir = await mkdtemp(join(tmpdir(), 'owb-bench-'));
try {
  // 1. Cold CLI invocations: process start + Python boot + one calculation.
  const singletFile = join(dir, 'singlet.optics.json'),
    nscFile = join(dir, 'nsc.optics.json');
  await writeFile(singletFile, exportDesign(createDesign({preset: 'singlet'})));
  await writeFile(nscFile, exportDesign(createDesign({preset: 'nsc-singlet'})));
  W.cliColdSequentialTrace = await samples(quick ? 2 : 3, () =>
    cli(['trace', singletFile, '--rings', '8']).then(r => r.ms),
  );
  W.cliColdNscTrace10k = await samples(quick ? 2 : 3, () =>
    cli(['trace', nscFile, '--rays', '10000', '--seed', '42']).then(r => r.ms),
  );
  delete W.cliColdSequentialTrace.value;
  delete W.cliColdNscTrace10k.value;

  const wb = new Workbench({threads: 10});
  try {
    // 2. Session start-up: first numerical request includes Python boot.
    const singlet = createDesign({preset: 'singlet'});
    W.sessionFirstSequentialTrace = {
      ms: round(
        (await time(() => wb.execute({operation: 'trace', design: singlet, options: {rings: 8}}))).ms,
      ),
    };
    const nsc = createDesign({preset: 'nsc-singlet'});
    W.sessionFirstNscTrace = {
      ms: round(
        (await time(() => wb.execute({operation: 'trace', design: nsc, options: {rays: 10000, seed: 42}})))
          .ms,
      ),
    };

    // 3. Warm sequential traces (compact summary output).
    const doublet = createDesign({preset: 'doublet'});
    for (const [name, design, rings] of [
      ['singlet', singlet, 8],
      ['singlet', singlet, 16],
      ['doublet', doublet, 8],
    ]) {
      const r = await samples(repeat * 2, () => wb.execute({operation: 'trace', design, options: {rings}}));
      W[`warmSequentialTrace_${name}_r${rings}`] = {
        medianMs: r.medianMs,
        minMs: r.minMs,
        n: r.n,
        rms: r.value.metrics.rms,
      };
    }
    const full = await samples(repeat, () =>
      wb.execute({operation: 'trace', design: doublet, options: {rings: 8}, full: true}),
    );
    W.warmSequentialTraceFull_doublet_r8 = {
      medianMs: full.medianMs,
      n: full.n,
      bytes: JSON.stringify(full.value).length,
    };

    // 4. Warm NSC traces: identical request, and a moved detector each time.
    const large = nscLarge();
    for (const rays of [10000, 100000, 1000000]) {
      if (quick && rays === 1000000) continue;
      const options = {rays, seed: 42};
      await wb.execute({operation: 'trace', design: large, options});
      const same = await samples(repeat, () => wb.execute({operation: 'trace', design: large, options}));
      const moved = await samples(repeat, i =>
        wb.execute({
          operation: 'trace',
          design: patchDesign(large, [{target: 'object', id: 3, position: [0, 0, 63 + i * 0.25, 0, 0, 0]}]),
          options,
        }),
      );
      const lensMoved = await samples(repeat, i =>
        wb.execute({
          operation: 'trace',
          design: patchDesign(large, [{target: 'object', id: 2, position: [0, 0, 15 + i * 0.1, 0, 0, 0]}]),
          options,
        }),
      );
      const changedRadius = await samples(repeat, i =>
        wb.execute({
          operation: 'trace',
          design: patchDesign(large, [{target: 'object', id: 2, parameters: {1: 50 + i}}]),
          options,
        }),
      );
      W[`warmNsc512_${rays}`] = {
        identicalMedianMs: same.medianMs,
        detectorMovedMedianMs: moved.medianMs,
        lensMovedMedianMs: lensMoved.medianMs,
        radiusChangedMedianMs: changedRadius.medianMs,
        n: repeat,
        detector: same.value.detectors[0] && {
          hits: same.value.detectors[0].hits,
          power: same.value.detectors[0].power,
          rmsRadius: same.value.detectors[0].rmsRadius,
        },
      };
      const fullNsc = await samples(repeat, () =>
        wb.execute({operation: 'trace', design: large, options, full: true}),
      );
      W[`warmNsc512_${rays}`].fullOutputMedianMs = fullNsc.medianMs;
    }

    // 5. Search workloads with fixed specifications.
    let defocused = patchDesign(singlet, [{target: 'surface', id: 's2', thickness: 40}]);
    const spec = {
      variables: [{target: 'surface', id: 's2', property: 'thickness', min: 35, max: 60, step: 4}],
      objective: {metric: 'rms', goal: 'min'},
      options: {rings: 8, seed: 42},
      maxEvaluations: 35,
    };
    const opt = await time(() => wb.execute({operation: 'optimize', design: defocused, ...spec}));
    W.optimizeSingletDefocus = {
      ms: round(opt.ms),
      evaluations: opt.value.evaluations,
      baseline: opt.value.baseline.value,
      best: opt.value.best.value,
      reason: opt.value.reason,
      msPerEvaluation: round(opt.ms / opt.value.evaluations),
    };

    const doubletSpec = {
      variables: [
        {target: 'surface', id: 's1', property: 'radius', min: 20, max: 45},
        {target: 'surface', id: 's3', property: 'radius', min: -200, max: -40},
        {target: 'surface', id: 's3', property: 'thickness', min: 40, max: 60},
      ],
      objective: {metric: 'rms', goal: 'min'},
      options: {rings: 8, seed: 42},
      maxEvaluations: 120,
    };
    const dopt = await time(() => wb.execute({operation: 'optimize', design: doublet, ...doubletSpec}));
    W.optimizeDoublet3Var = {
      ms: round(dopt.ms),
      evaluations: dopt.value.evaluations,
      baseline: dopt.value.baseline.value,
      best: dopt.value.best.value,
      reason: dopt.value.reason,
      msPerEvaluation: round(dopt.ms / dopt.value.evaluations),
    };

    const sweepSpec = {
      variable: {target: 'object', id: 3, property: 'position.2', min: 45, max: 85},
      values: [50, 55, 60, 65, 70, 75, 80],
      objective: {metric: 'detectorRms', detector: 3, goal: 'min'},
      options: {rays: 10000, seed: 42},
    };
    const sw = await time(() => wb.execute({operation: 'sweep', design: nsc, ...sweepSpec}));
    W.sweepNscDetector10k = {
      ms: round(sw.ms),
      evaluations: sw.value.evaluations,
      best: sw.value.best?.parameterValue,
      bestRms: sw.value.best?.value,
    };

    const largeSweep = {
      variable: {target: 'object', id: 3, property: 'position.2', min: 55, max: 75},
      values: Array.from({length: 21}, (_, i) => 58 + i * 0.5),
      objective: {metric: 'detectorRms', detector: 3, goal: 'min'},
      options: {rays: 100000, seed: 42},
    };
    const lsw = await time(() => wb.execute({operation: 'sweep', design: large, ...largeSweep}));
    W.sweepNscLargeDetector100k = {
      ms: round(lsw.ms),
      evaluations: lsw.value.evaluations,
      best: lsw.value.best?.parameterValue,
      bestRms: lsw.value.best?.value,
      msPerEvaluation: round(lsw.ms / lsw.value.evaluations),
    };

    const nscOpt = {
      variables: [{target: 'object', id: 3, property: 'position.2', min: 55, max: 75, step: 4}],
      objective: {metric: 'detectorRms', detector: 3},
      options: {rays: 100000, seed: 42},
      maxEvaluations: 40,
    };
    const no = await time(() => wb.execute({operation: 'optimize', design: large, ...nscOpt}));
    W.optimizeNscDetector100k = {
      ms: round(no.ms),
      evaluations: no.value.evaluations,
      baseline: no.value.baseline.value,
      best: no.value.best.value,
      reason: no.value.reason,
      msPerEvaluation: round(no.ms / no.value.evaluations),
    };
  } finally {
    await wb.close();
  }
} finally {
  await rm(dir, {recursive: true, force: true});
}

const text = JSON.stringify(report, null, 2) + '\n';
if (flag('out')) await writeFile(flag('out'), text);
else process.stdout.write(text);
