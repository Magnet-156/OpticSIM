#!/usr/bin/env node
// Latency of the agent-facing operations added in 0.8.0, on the synthetic
// vendor library (examples/vendor-library-synthetic) and the built-in presets:
//   node bench/agent.mjs [--repeats 5] [--out FILE]
// A fresh Workbench is started and warmed first; start-up is timed
// separately. Each operation is repeated and the median and range are
// reported. The library index is timed cold (refresh) and cached.
import {writeFile} from 'node:fs/promises';
import {cpus, totalmem} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {performance} from 'node:perf_hooks';
import {Workbench, createDesign} from '../headless/index.mjs';

const args = process.argv.slice(2),
  flag = name => {
    const i = args.indexOf(`--${name}`);
    return i < 0 ? undefined : args[i + 1];
  };
const repeats = Number(flag('repeats') ?? 5);
const folder = fileURLToPath(new URL('../examples/vendor-library-synthetic', import.meta.url));
const median = xs => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

const wb = new Workbench();
try {
  let t = performance.now();
  await wb.warmup();
  const startup = performance.now() - t;
  const singlet = createDesign({preset: 'singlet'}),
    nsc = createDesign({preset: 'nsc-singlet'});
  const part = (await wb.execute({operation: 'component', file: join(folder, 'SYN-ACH-50.zmx')})).component;
  const workloads = {
    'library index, 7 files (refresh)': {operation: 'library', directory: folder, refresh: true},
    'library search (cached index)': {
      operation: 'library',
      directory: folder,
      efl: [45, 55],
      type: 'doublet',
    },
    'component: extract + glass audit + paraxial EFL/BFL (doublet)': {
      operation: 'component',
      file: join(folder, 'SYN-ACH-50.zmx'),
    },
    'replace singlet by doublet (no engine)': {
      operation: 'replace',
      design: singlet,
      component: part,
      from: 's1',
      to: 's2',
    },
    'report, sequential singlet (with focus check)': {operation: 'report', design: singlet},
    'report, sequential singlet (focusCheck false)': {
      operation: 'report',
      design: singlet,
      focusCheck: false,
    },
    'report, NSC singlet (10k-ray trace)': {operation: 'report', design: nsc},
    'guide (all sections)': {operation: 'guide'},
  };
  const rows = [];
  for (const [name, request] of Object.entries(workloads)) {
    const times = [];
    for (let i = 0; i < repeats; i++) {
      t = performance.now();
      await wb.execute(request);
      times.push(performance.now() - t);
    }
    rows.push({
      workload: name,
      medianMs: +median(times).toFixed(1),
      minMs: +Math.min(...times).toFixed(1),
      maxMs: +Math.max(...times).toFixed(1),
    });
  }
  const report = {
    benchmark: 'agent operations',
    headlessVersion: '0.8.0',
    date: new Date().toISOString(),
    node: process.version,
    cpu: cpus()[0]?.model,
    cores: cpus().length,
    memoryGb: +(totalmem() / 2 ** 30).toFixed(1),
    python: process.env.OWB_PYTHON ?? 'python3',
    repeats,
    startupMs: +startup.toFixed(1),
    rows,
  };
  const out = flag('out');
  if (out) await writeFile(out, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} finally {
  await wb.close();
}
