#!/usr/bin/env node
// Optimiser comparison on real sequential problems:
//   node bench/optimizers.mjs [--out FILE] [--budgets 100,300]
// Every algorithm uses the same objective (all fields, weighted quadratic
// mean), the same Gaussian 6x12 pupil sampling, the same constraints and the
// same evaluation budget. Each result is then judged with a converged metric
// (Gaussian 16 radial nodes x 32 arms, all fields) that no search used.
import {writeFile} from 'node:fs/promises';
import {cpus} from 'node:os';
import {performance} from 'node:perf_hooks';
import {Workbench} from '../headless/index.mjs';
import {problems} from './problems.mjs';

const args = process.argv.slice(2),
  flag = name => {
    const i = args.indexOf(`--${name}`);
    return i < 0 ? undefined : args[i + 1];
  };
const budgets = (flag('budgets') ?? '100,300').split(',').map(Number);
const round = (v, d = 7) => Math.round(v * 10 ** d) / 10 ** d;

const report = {
  date: new Date().toISOString(),
  environment: {
    node: process.version,
    cpu: cpus()[0]?.model,
    logicalCpus: cpus().length,
    python: process.env.OWB_PYTHON ?? 'python3',
  },
  protocol:
    'Objective: all fields, weighted quadratic-mean RMS (mm), Gaussian 6x12 pupil sampling, baseline-throughput feasibility, listed geometry constraints. Judged: Gaussian 16x32, all fields.',
  problems: [],
};
const wb = new Workbench({threads: 10});
try {
  const judge = async design => {
    const t = await wb.execute({
      operation: 'trace',
      design,
      options: {rings: 16, pupilSampling: 'gaussian', arms: 32, fields: 'all'},
    });
    const values = t.fields.map(f => f.metrics.rms);
    return {
      combined: round(Math.sqrt(values.reduce((a, x) => a + x * x, 0) / values.length)),
      fields: values.map(x => round(x)),
      lost: t.fields.reduce((a, f) => a + f.metrics.lost, 0),
    };
  };
  for (const problem of problems) {
    const entry = {name: problem.name, baseline: await judge(problem.design), runs: []};
    for (const budget of budgets) {
      const finals = {};
      for (const algorithm of ['coordinate', 'pattern', 'dls']) {
        const start = performance.now();
        const r = await wb.execute({
          operation: 'optimize',
          design: problem.design,
          variables: problem.variables,
          constraints: problem.constraints,
          objective: {fields: 'all'},
          options: {rings: 6, pupilSampling: 'gaussian', arms: 12},
          algorithm,
          maxEvaluations: budget,
        });
        const ms = performance.now() - start;
        let running = Infinity;
        const curve = r.history.map(
          row => (running = row.valid && row.value < running ? row.value : running),
        );
        finals[algorithm] = {r, curve};
        entry.runs.push({
          budget,
          algorithm,
          ms: round(ms, 1),
          evaluations: r.evaluations,
          reason: r.reason,
          searchValue: round(r.best.value),
          converged: await judge(r.bestDesign),
          ...(r.iterations ? {iterations: r.iterations.length} : {}),
          curve: [10, 20, 50, 100, 200, 300]
            .filter(n => n <= curve.length)
            .map(n => [n, round(curve[n - 1])]),
        });
      }
      // Evaluations DLS needed to match each direct search's final value.
      for (const other of ['coordinate', 'pattern']) {
        const target = finals[other].r.best.value,
          index = finals.dls.curve.findIndex(x => x <= target);
        entry.runs.push({
          budget,
          comparison: `dls evaluations to reach the ${other} result`,
          target: round(target),
          dlsEvaluations: index < 0 ? null : index + 1,
          otherEvaluations: finals[other].r.evaluations,
        });
      }
    }
    report.problems.push(entry);
    process.stderr.write(`done: ${problem.name}\n`);
  }
} finally {
  await wb.close();
}
const text = JSON.stringify(report, null, 2) + '\n';
if (flag('out')) await writeFile(flag('out'), text);
else process.stdout.write(text);
