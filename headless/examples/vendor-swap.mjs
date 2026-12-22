// Swap the singlet of an f/5 system for the best stock part in a folder of
// vendor .zmx files: search by EFL, try every candidate in both orientations
// with the image distance refocused, verify the winner at denser sampling.
//   node examples/vendor-swap.mjs [folder]
// The default folder holds synthetic vendor-style parts (not vendor data);
// point it at a folder of Thorlabs downloads plus any .agf files they need, or
// at a Stockcat folder (with OWB_CATALOG_DIR set for the glass catalogues).
import {mkdir, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Workbench, exportDesign} from '../headless/index.mjs';

const folder = resolve(
  process.argv[2] ?? fileURLToPath(new URL('./vendor-library-synthetic', import.meta.url)),
);
const objective = {fields: 'all'},
  options = {pupilSampling: 'gaussian', rings: 6, arms: 12};
const wb = new Workbench();
try {
  const design = await wb.execute({operation: 'create', preset: 'singlet', name: 'f/5 singlet'});
  const before = await wb.execute({operation: 'report', design});
  const efl = before.firstOrder.efl,
    clear = before.elements[0].clearDiameter;
  // The image distance is the compensator for every candidate (vendor radii stay fixed).
  const refocus = (d, id) =>
    wb.execute({
      operation: 'optimize',
      design: d,
      objective,
      options,
      algorithm: 'dls',
      maxEvaluations: 40,
      variables: [{target: 'surface', id, property: 'thickness', min: 0.5 * efl, max: 1.5 * efl}],
      constraints: {minEdgeAirGap: 0},
    });
  const baseline = await refocus(design, 's2');
  const found = await wb.execute({
    operation: 'library',
    directory: folder,
    efl: [0.9 * efl, 1.1 * efl],
    diameter: [clear, 2 * clear],
    limit: 6,
  });
  const trials = [];
  for (const entry of found.entries) {
    // .zmx files are parts; .zmf stock catalogues hold many parts (entry.part).
    const part = await wb.execute({
      operation: 'component',
      file: join(folder, entry.file),
      ...(entry.part ? {part: entry.part} : {}),
    });
    for (const flip of [false, true]) {
      const swapped = await wb.execute({
        operation: 'replace',
        design,
        component: part.component,
        from: 's1',
        to: 's2',
        flip,
      });
      const last = swapped.surfaces.at(-1),
        result = await refocus(swapped.design, last);
      trials.push({
        file: entry.part ? `${entry.file}#${entry.part}` : entry.file,
        type: entry.type,
        efl: entry.efl,
        flip,
        rms: result.best.value,
        imageDistance: result.best.values[0],
        design: result.bestDesign,
        dropped: part.audit.dropped.length,
        ...(part.properties.catalogueCheck ? {catalogueCheck: part.properties.catalogueCheck.agrees} : {}),
      });
    }
  }
  if (!trials.length)
    throw new Error(
      `No part in ${folder} matches EFL ${(0.9 * efl).toFixed(1)}-${(1.1 * efl).toFixed(1)} mm and diameter >= ${clear} mm.`,
    );
  trials.sort((a, b) => a.rms - b.rms);
  const best = trials[0];
  const verification = await wb.execute({operation: 'verify', design: best.design, objective, options});
  const after = await wb.execute({operation: 'report', design: best.design, focusCheck: false});
  await mkdir('results', {recursive: true});
  await writeFile('results/vendor-swap-best.optics.json', exportDesign(best.design));
  await writeFile(
    'results/vendor-swap.json',
    JSON.stringify(
      {
        folder,
        baseline: {rms: baseline.best.value, report: before},
        trials: trials.map(({design, ...t}) => t),
        verification,
        after,
      },
      null,
      2,
    ) + '\n',
  );
  console.log(
    JSON.stringify(
      {
        unit: 'mm (all-field polychromatic RMS spot radius, Gaussian pupil, image distance refocused)',
        singlet: {efl, rms: baseline.best.value},
        candidates: trials.map(t => ({file: t.file, type: t.type, efl: t.efl, flip: t.flip, rms: t.rms})),
        best: {
          file: best.file,
          flip: best.flip,
          rms: best.rms,
          verifiedRms: verification.levels.at(-1).value,
          ratioToSinglet: best.rms / baseline.best.value,
        },
        notConsidered: found.unavailable ?? null,
        files: ['results/vendor-swap-best.optics.json', 'results/vendor-swap.json'],
      },
      null,
      2,
    ),
  );
} finally {
  await wb.close();
}
