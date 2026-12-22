#!/usr/bin/env node
// Identical sequential workloads with 1, 2, 4 and 8 Python workers:
//   node bench/parallel.mjs [--root PATH] [--workers 1,2,4,8] [--out FILE]
// Each worker count gets a fresh Workbench. Start-up of the worker processes
// is timed separately from the workloads. Every workload's physics (all
// result fields except wall-clock timings) is hashed; the hashes must agree
// across worker counts. --root runs the same script on another tree (an
// older tree ignores pythonWorkers and runs everything on one process).
import {writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {cpus, totalmem} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {performance} from 'node:perf_hooks';

const args = process.argv.slice(2),
  flag = name => {
    const i = args.indexOf(`--${name}`);
    return i < 0 ? undefined : args[i + 1];
  };
const root = resolve(flag('root') ?? fileURLToPath(new URL('../', import.meta.url)));
const counts = (flag('workers') ?? '1,2,4,8').split(',').map(Number);
const {Workbench, createDesign, patchDesign, validateDesignInput} = await import(
  pathToFileURL(join(root, 'headless/index.mjs')).href
);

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
const v = (id, property, min, max, step) => ({
  target: 'surface',
  id,
  property,
  min,
  max,
  ...(step ? {step} : {}),
});
const gaussian = {rings: 6, pupilSampling: 'gaussian', arms: 12};
const constraints = {minCenterThickness: 1, minEdgeThickness: 1, minEdgeAirGap: 0.5};
const grid = [];
for (let i = 0; i < 8; i++) for (let j = 0; j < 8; j++) grid.push([36 + i * 2, 2 + j * 1.2]);
const doublet = patchDesign(
  createDesign({preset: 'doublet'}),
  ['s1', 's2', 's3'].map(id => ({target: 'surface', id, semiDiameter: 6})),
);
const workloads = {
  'evaluate 64 achromat candidates (3 fields, Gaussian 6x12)': {
    operation: 'evaluate',
    design: achromatPair(),
    variables: [v('s6', 'thickness', 35, 50), v('s3', 'thickness', 1, 12)],
    points: grid,
    objective: {fields: 'all'},
    options: gaussian,
    constraints,
  },
  'sweep 41 doublet focus values (2 fields, hexapolar 8 rings)': {
    operation: 'sweep',
    design: doublet,
    variable: v('s3', 'thickness', 40, 60),
    values: Array.from({length: 41}, (_, k) => 40 + k * 0.5),
    objective: {fields: 'all'},
    options: {rings: 8},
  },
  'verify achromat (3 ring levels + all fields + quadrature)': {
    operation: 'verify',
    design: achromatPair(),
    objective: {fields: 'all'},
    options: {rings: 8},
  },
  'coordinate search, achromat, 4 variables, 150 evaluations': {
    operation: 'optimize',
    design: achromatPair(),
    algorithm: 'coordinate',
    maxEvaluations: 150,
    objective: {fields: 'all'},
    options: gaussian,
    constraints,
    variables: [
      v('s6', 'thickness', 35, 50, 2),
      v('s3', 'thickness', 1, 12, 1),
      v('s2', 'radius', 30, 70, 4),
      v('s5', 'radius', -70, -30, 4),
    ],
  },
  'DLS, achromat, 8 variables, 150 evaluations': {
    operation: 'optimize',
    design: achromatPair(),
    algorithm: 'dls',
    maxEvaluations: 150,
    objective: {fields: 'all'},
    options: gaussian,
    constraints,
    variables: [
      v('s1', 'radius', 60, 400),
      v('s2', 'radius', 30, 70),
      v('s3', 'radius', -150, -40),
      v('s4', 'radius', 40, 150),
      v('s5', 'radius', -70, -30),
      v('s6', 'radius', -400, -60),
      v('s3', 'thickness', 1, 12),
      v('s6', 'thickness', 35, 50),
    ],
  },
};

function physics(value) {
  if (Array.isArray(value)) return value.map(physics);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !['timing', 'elapsedMs', 'engineMs', 'ms'].includes(key))
        .map(([key, x]) => [key, physics(x)]),
    );
  return value;
}
const digest = value =>
  createHash('sha256')
    .update(JSON.stringify(physics(value)))
    .digest('hex')
    .slice(0, 16);

const report = {
  date: new Date().toISOString(),
  root,
  environment: {
    node: process.version,
    cpu: cpus()[0]?.model,
    logicalCpus: cpus().length,
    memoryGB: Math.round(totalmem() / 2 ** 30),
    python: process.env.OWB_PYTHON ?? 'python3',
  },
  runs: [],
};
for (const pythonWorkers of counts) {
  const wb = new Workbench({pythonWorkers});
  try {
    let start = performance.now();
    await wb.warmup({workers: true, compiled: false});
    const run = {pythonWorkers, startupMs: Math.round(performance.now() - start), workloads: {}};
    for (const [name, request] of Object.entries(workloads)) {
      start = performance.now();
      const result = await wb.execute(request);
      run.workloads[name] = {
        ms: Math.round(performance.now() - start),
        digest: digest(result),
        ...(result.evaluations ? {evaluations: result.evaluations} : {}),
        ...(result.best?.value !== undefined ? {best: result.best.value} : {}),
      };
    }
    report.runs.push(run);
    process.stderr.write(`workers ${pythonWorkers}: ${JSON.stringify(run)}\n`);
  } finally {
    await wb.close();
  }
}
for (const name of Object.keys(workloads)) {
  const digests = new Set(report.runs.map(r => r.workloads[name].digest));
  if (digests.size !== 1) report.mismatch = [...(report.mismatch ?? []), name];
}
report.identicalResults = !report.mismatch;
const text = JSON.stringify(report, null, 2) + '\n';
if (flag('out')) await writeFile(flag('out'), text);
else process.stdout.write(text);
