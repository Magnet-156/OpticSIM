#!/usr/bin/env node
// Multi-start, curvature variables and tolerancing throughput:
//   node bench/robustness.mjs [--out FILE]
// Part 1: DLS with a fixed total budget of 400 evaluations as one start,
// 4 x 100 and 8 x 50 starts, and with curvature instead of radius variables;
// 4 Python workers; every result judged with the converged Gaussian 16x32
// all-field metric. Part 2: tolerancing of the DLS-optimised achromat with
// 1 and 4 workers; result hashes (without wall-clock fields) must agree.
import {readFile, writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {cpus} from 'node:os';
import {performance} from 'node:perf_hooks';
import {Workbench, importDesign} from '../headless/index.mjs';
import {problems} from './problems.mjs';

const out = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : null;
const round = (v, d = 7) => Math.round(v * 10 ** d) / 10 ** d;
const physics = value =>
  Array.isArray(value)
    ? value.map(physics)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([k]) => !['timing', 'elapsedMs', 'engineMs'].includes(k))
            .map(([k, v]) => [k, physics(v)]),
        )
      : value;
const digest = value =>
  createHash('sha256')
    .update(JSON.stringify(physics(value)))
    .digest('hex')
    .slice(0, 16);
/** Radius bounds -> curvature bounds (the interval must not contain a flat surface). */
const asCurvature = variable =>
  variable.property !== 'radius'
    ? variable
    : {
        target: variable.target,
        id: variable.id,
        property: 'curvature',
        min: Math.min(1 / variable.min, 1 / variable.max),
        max: Math.max(1 / variable.min, 1 / variable.max),
      };

const report = {
  date: new Date().toISOString(),
  environment: {
    node: process.version,
    cpu: cpus()[0]?.model,
    logicalCpus: cpus().length,
    python: process.env.OWB_PYTHON ?? 'python3',
  },
  multiStart: [],
  tolerancing: [],
};
const wb = new Workbench({pythonWorkers: 4});
try {
  await wb.warmup({workers: true, compiled: false});
  const judge = async design => {
    const t = await wb.execute({
      operation: 'trace',
      design,
      options: {rings: 16, pupilSampling: 'gaussian', arms: 32, fields: 'all'},
    });
    const values = t.fields.map(f => f.metrics.rms);
    return round(Math.sqrt(values.reduce((a, x) => a + x * x, 0) / values.length));
  };
  for (const problem of problems) {
    const common = {
      operation: 'optimize',
      design: problem.design,
      constraints: problem.constraints,
      objective: {fields: 'all'},
      options: {rings: 6, pupilSampling: 'gaussian', arms: 12},
      algorithm: 'dls',
      maxEvaluations: 400,
    };
    const entry = {problem: problem.name, baseline: await judge(problem.design), runs: []};
    for (const [label, extra] of [
      ['1 start', {variables: problem.variables}],
      ['4 starts x 100', {variables: problem.variables, starts: {count: 4, seed: 1}}],
      ['8 starts x 50', {variables: problem.variables, starts: {count: 8, seed: 1}}],
      ['1 start, curvature variables', {variables: problem.variables.map(asCurvature)}],
    ]) {
      const start = performance.now();
      const r = await wb.execute({...common, ...extra});
      entry.runs.push({
        label,
        ms: Math.round(performance.now() - start),
        evaluations: r.evaluations,
        converged: await judge(r.bestDesign),
        ...(r.starts
          ? {
              bestStart: r.bestStart,
              startValues: r.starts.map(s => (s.value === undefined ? null : round(s.value))),
            }
          : {reason: r.reason}),
      });
    }
    report.multiStart.push(entry);
    process.stderr.write(`multi-start: ${problem.name}\n`);
  }
} finally {
  await wb.close();
}

const design = importDesign(
  await readFile(new URL('../examples/achromat-pair-optimized.optics.json', import.meta.url), 'utf8'),
  'achromat-pair-optimized.optics.json',
);
const spec = JSON.parse(
  await readFile(new URL('../examples/tolerance-achromat.json', import.meta.url), 'utf8'),
);
for (const [label, request] of [
  ['200 trials, focus compensator (DLS, 12 evaluations)', {...spec, trials: 200}],
  [
    '1000 trials, no compensator',
    (({compensators, compensation, ...rest}) => ({...rest, trials: 1000}))(spec),
  ],
]) {
  const row = {label, runs: []};
  for (const pythonWorkers of [1, 4]) {
    const bench = new Workbench({pythonWorkers});
    try {
      await bench.warmup({workers: true, compiled: false});
      const start = performance.now();
      const r = await bench.execute({operation: 'tolerance', design, ...request});
      row.runs.push({
        pythonWorkers,
        ms: Math.round(performance.now() - start),
        evaluations: r.evaluations,
        digest: digest(r),
        nominal: round(r.nominal.value),
        p90: round(r.monteCarlo.statistics.percentiles[90]),
        worst: round(r.monteCarlo.statistics.worst),
        yield: r.monteCarlo.yield?.fraction ?? null,
      });
    } finally {
      await bench.close();
    }
  }
  row.identical = row.runs[0].digest === row.runs[1].digest;
  row.speedup = round(row.runs[0].ms / row.runs[1].ms, 2);
  report.tolerancing.push(row);
  process.stderr.write(`tolerancing: ${label}\n`);
}
const text = JSON.stringify(report, null, 2) + '\n';
if (out) await writeFile(out, text);
else process.stdout.write(text);
