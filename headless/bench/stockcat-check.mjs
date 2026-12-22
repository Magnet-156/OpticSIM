#!/usr/bin/env node
// Extract every part of local stock catalogues (.zmf) and compare the
// engine's paraxial EFL (at each part's own primary wavelength) with the EFL
// stored in the catalogue (rounded to 0.01 mm):
//   OWB_CATALOG_DIR=~/optics-data node bench/stockcat-check.mjs [catalogue.zmf ...] [--out FILE] [--workers N]
// Default: every .zmf in OWB_CATALOG_DIR/Stockcat. Only counts, outcome classes
// and the names of disagreeing parts are reported (no prescriptions).
import {readdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {cpus} from 'node:os';
import {performance} from 'node:perf_hooks';
import {Workbench} from '../headless/index.mjs';
import {readZmf} from '../headless/zmf.mjs';

const args = process.argv.slice(2),
  flag = name => {
    const i = args.indexOf(`--${name}`);
    return i < 0 ? undefined : args[i + 1];
  };
const positional = args.filter(
  (a, i) => !a.startsWith('--') && !['--out', '--workers'].includes(args[i - 1]),
);
const dir = process.env.OWB_CATALOG_DIR;
if (!dir && !positional.length) throw new Error('Set OWB_CATALOG_DIR or name catalogue files.');
const catalogues = positional.length
  ? positional
  : (await readdir(join(dir, 'Stockcat')))
      .filter(f => /\.zmf$/i.test(f))
      .sort()
      .map(f => join(dir, 'Stockcat', f));
const workers = Number(flag('workers') ?? 1);
const wb = new Workbench({pythonWorkers: workers});
const classify = error => {
  const m = error.message;
  if (/blocked by records/.test(m))
    return `blocked: ${[...new Set([...m.matchAll(/s\d+ (\w+)/g)].map(x => x[1]))].join(',')}`;
  if (/could not be resolved/.test(m)) return 'glass missing';
  if (/uses surface type/.test(m))
    return `unsupported surface type: ${/surface type ([^,]+?), which/.exec(m)?.[1] ?? '?'}`;
  if (/reference temperature/.test(m))
    return 'glass reference temperature is not 20 C (thermal index correction not implemented)';
  if (/wavelength lies outside/.test(m)) return 'design wavelength outside the glass data range';
  if (/not yet implemented|not supported|Unsupported/i.test(m)) return 'unsupported surface or setting';
  if (/coordinate break/i.test(m)) return 'coordinate breaks';
  return `${error.code ?? 'error'}: ${m
    .replace(/Surface \d+/g, 'Surface N')
    .replace(/[-\d.e+]+/g, '#')
    .slice(0, 90)}`;
};
const report = {
  benchmark: 'stock catalogue EFL check',
  date: new Date().toISOString(),
  node: process.version,
  cpu: cpus()[0]?.model,
  catalogues: [],
};
try {
  for (const path of catalogues) {
    const started = performance.now(),
      catalogue = await readZmf(path),
      outcomes = {},
      disagreements = [];
    let agree = 0,
      checked = 0,
      maxAbs = 0;
    for (const entry of catalogue.entries) {
      try {
        const c = await wb.execute({operation: 'component', file: path, part: entry.name});
        const check = c.properties.catalogueCheck;
        if (!check || check.error) {
          const k = `no catalogue check: ${(check?.error?.message ?? 'none').replace(/[-\d.e+]+/g, '#').slice(0, 80)}`;
          outcomes[k] = (outcomes[k] ?? 0) + 1;
          continue;
        }
        checked++;
        if (check.agrees) {
          agree++;
          maxAbs = Math.max(maxAbs, Math.abs(check.difference));
        } else
          disagreements.push({
            part: entry.name,
            catalogueEfl: check.catalogueEfl,
            engineEfl: check.engineEfl,
            wavelength: check.wavelength,
          });
      } catch (error) {
        const k = classify(error);
        outcomes[k] = (outcomes[k] ?? 0) + 1;
      }
    }
    const row = {
      catalogue: path.split('/').pop(),
      parts: catalogue.entries.length,
      checked,
      agree,
      disagree: disagreements.length,
      maxAbsDifferenceWhenAgreeing: maxAbs,
      notChecked: outcomes,
      disagreements: disagreements.slice(0, 50),
      seconds: (performance.now() - started) / 1000,
    };
    report.catalogues.push(row);
    process.stderr.write(
      `${row.catalogue}: ${agree}/${checked} agree (${row.parts} parts, ${row.seconds.toFixed(1)} s) ${JSON.stringify(outcomes)}\n`,
    );
  }
  const out = flag('out');
  if (out) await writeFile(out, JSON.stringify(report, null, 2) + '\n');
  console.log(
    JSON.stringify(
      report.catalogues.map(({disagreements, ...r}) => r),
      null,
      1,
    ),
  );
} finally {
  await wb.close();
}
