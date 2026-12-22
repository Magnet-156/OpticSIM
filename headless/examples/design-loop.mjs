import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {Workbench, exportDesign} from '../headless/index.mjs';

const wb = new Workbench();
try {
  let design = await wb.execute({operation: 'create', preset: 'singlet', name: 'Agent optimisation example'});
  design = await wb.execute({
    operation: 'edit',
    design,
    edits: [{target: 'surface', id: 's2', thickness: 40}],
  });
  const spec = JSON.parse(await readFile(new URL('./optimize-singlet.json', import.meta.url), 'utf8'));
  const report = await wb.execute({operation: 'optimize', design, ...spec, verify: true});
  const verification = await wb.execute({
    operation: 'trace',
    design: report.bestDesign,
    options: {rings: 16, seed: 42},
  });
  await mkdir('results', {recursive: true});
  await writeFile('results/baseline.optics.json', exportDesign(design));
  await writeFile('results/best.optics.json', exportDesign(report.bestDesign));
  await writeFile('results/optimization.json', JSON.stringify(report, null, 2) + '\n');
  await writeFile('results/verification.json', JSON.stringify(verification, null, 2) + '\n');
  console.log(
    JSON.stringify(
      {
        baseline: report.baseline.value,
        best: report.best.value,
        unit: report.objective.unit,
        improved: report.improved,
        evaluations: report.evaluations,
        reason: report.reason,
        improvementConfirmed: report.verification.improvementConfirmed,
        coverageWarning: report.objective.coverageWarning,
        verification,
        files: [
          'results/baseline.optics.json',
          'results/best.optics.json',
          'results/optimization.json',
          'results/verification.json',
        ],
      },
      null,
      2,
    ),
  );
} finally {
  await wb.close();
}
