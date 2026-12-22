#!/usr/bin/env node
// Measurements of capabilities that the v0.1.0 baseline did not have:
//   node bench/features.mjs [--out FILE]
// 1. Repeated CLI calls through the daemon vs cold CLI processes.
// 2. Multi-field optimisation of an F/2.4 achromat pair with equal-weight
//    hexapolar vs Gaussian-quadrature pupil sampling, every result judged by
//    the same converged metric (Gaussian 16 x 32, all fields).
import {spawn} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir, cpus} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {performance} from 'node:perf_hooks';
import {Workbench, createDesign, exportDesign, validateDesignInput} from '../headless/index.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : null;
const median = v => {
  const s = [...v].sort((a, b) => a - b);
  return s[s.length >> 1];
};
const round = v => Math.round(v * 1000) / 1000;
function cli(args, env = {}) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const child = spawn(process.execPath, [join(root, 'bin/owb.mjs'), ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {...process.env, ...env},
    });
    let stdout = '',
      stderr = '';
    child.stdout.on('data', d => (stdout += d));
    child.stderr.on('data', d => (stderr += d));
    child.on('close', code =>
      code === 0 ? resolve({ms: performance.now() - start, stdout}) : reject(new Error(stderr)),
    );
  });
}
function achromatPair() {
  const d = createDesign({preset: 'singlet'}),
    template = d.surfaces[1];
  const row = (id, radius, thickness, material, stop = false) => ({
    ...structuredClone(template),
    id,
    comment: '',
    radius,
    thickness,
    material,
    semiDiameter: 12.5,
    stop,
    raw: [],
  });
  d.name = 'Achromat pair (N-SF5/N-BK7)';
  d.surfaces = [
    d.surfaces[0],
    row('s1', 129.94, 2.5, 'N-SF5', true),
    row('s2', 44.64, 6, 'N-BK7'),
    row('s3', -61.47, 5.63, 'AIR'),
    row('s4', 61.47, 6, 'N-BK7'),
    row('s5', -44.64, 2.5, 'N-SF5'),
    row('s6', -129.94, 43.7077, 'AIR'),
    d.surfaces.at(-1),
  ];
  d.aperture = {type: 'EPD', value: 22};
  d.fields = [
    {x: 0, y: 0, weight: 1},
    {x: 0, y: 1.5, weight: 1},
    {x: 0, y: 3, weight: 1},
  ];
  return validateDesignInput(d);
}

const report = {
  date: new Date().toISOString(),
  environment: {
    node: process.version,
    cpu: cpus()[0]?.model,
    logicalCpus: cpus().length,
    python: process.env.OWB_PYTHON ?? 'python3',
  },
  workloads: {},
};
const dir = await mkdtemp(join(tmpdir(), 'owb-feat-'));
const socket = join(dir, 'd.sock');
try {
  const seqFile = join(dir, 'singlet.optics.json'),
    nscFile = join(dir, 'nsc.optics.json');
  await writeFile(seqFile, exportDesign(createDesign({preset: 'singlet'})));
  await writeFile(nscFile, exportDesign(createDesign({preset: 'nsc-singlet'})));
  const cold = {seq: [], nsc: []},
    warm = {seq: [], nsc: []};
  for (let i = 0; i < 3; i++) {
    cold.seq.push((await cli(['trace', seqFile, '--rings', '8'])).ms);
    cold.nsc.push((await cli(['trace', nscFile, '--rays', '10000', '--seed', '42'])).ms);
  }
  await cli(['daemon', 'start', '--socket', socket]);
  await cli(['trace', seqFile, '--rings', '8', '--daemon', '--socket', socket]);
  for (let i = 0; i < 9; i++) {
    warm.seq.push((await cli(['trace', seqFile, '--rings', '8', '--daemon', '--socket', socket])).ms);
    warm.nsc.push(
      (await cli(['trace', nscFile, '--rays', '10000', '--seed', '42', '--daemon', '--socket', socket])).ms,
    );
  }
  await cli(['daemon', 'stop', '--socket', socket]);
  report.workloads.cliRepeatedCalls = {
    coldSequentialMedianMs: round(median(cold.seq)),
    daemonSequentialMedianMs: round(median(warm.seq)),
    coldNsc10kMedianMs: round(median(cold.nsc)),
    daemonNsc10kMedianMs: round(median(warm.nsc)),
    note: 'Each daemon call is a new Node CLI process that forwards one request over a local socket; the identical NSC request reuses the prepared scene.',
  };

  const wb = new Workbench({threads: 10});
  try {
    const design = achromatPair();
    const judge = async d => {
      const t = await wb.execute({
        operation: 'trace',
        design: d,
        options: {rings: 16, pupilSampling: 'gaussian', arms: 32, fields: 'all'},
      });
      const values = t.fields.map(f => f.metrics.rms);
      return {
        fields: values.map(round6),
        combinedRms: round6(Math.sqrt(values.reduce((a, v) => a + v * v, 0) / values.length)),
        lost: t.fields.map(f => f.metrics.lost),
      };
    };
    const round6 = v => Math.round(v * 1e7) / 1e7;
    report.workloads.achromatBaseline = await judge(design);
    const variables = [
      {target: 'surface', id: 's6', property: 'thickness', min: 35, max: 50, step: 2},
      {target: 'surface', id: 's3', property: 'thickness', min: 1, max: 12, step: 1},
      {target: 'surface', id: 's2', property: 'radius', min: 30, max: 70, step: 4},
      {target: 'surface', id: 's5', property: 'radius', min: -70, max: -30, step: 4},
    ];
    for (const [label, options] of [
      ['hexapolar r8', {rings: 8}],
      ['gaussian 6x12', {rings: 6, pupilSampling: 'gaussian', arms: 12}],
    ])
      for (const algorithm of ['coordinate', 'pattern']) {
        const start = performance.now();
        const r = await wb.execute({
          operation: 'optimize',
          design,
          variables,
          objective: {fields: 'all'},
          options,
          algorithm,
          maxEvaluations: 200,
          constraints: {minEdgeThickness: 1, minEdgeAirGap: 0.5, minCenterThickness: 1},
        });
        report.workloads[`achromat ${label} ${algorithm}`] = {
          ms: round(performance.now() - start),
          evaluations: r.evaluations,
          reason: r.reason,
          objectiveValueAtSearchSampling: round6(r.best.value),
          converged: await judge(r.bestDesign),
          values: r.best.values.map(round6),
        };
      }
  } finally {
    await wb.close();
  }
} finally {
  await cli(['daemon', 'stop', '--socket', socket]).catch(() => {});
  await rm(dir, {recursive: true, force: true});
}
const text = JSON.stringify(report, null, 2) + '\n';
if (out) await writeFile(out, text);
else process.stdout.write(text);
