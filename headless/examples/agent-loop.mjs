// A complete agent-style loop on a multi-field sequential system:
// inspect -> baseline -> constrained multi-field optimisation -> verification
// -> save -> resume. Writes results/achromat-*.json below the current directory.
//   OWB_PYTHON=/path/to/python node examples/agent-loop.mjs
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {Workbench, importDesign, exportDesign} from '../headless/index.mjs';

const wb = new Workbench();
try {
  await wb.warmup(); // start Python while the design is read
  const design = importDesign(
    await readFile(new URL('./achromat-pair.optics.json', import.meta.url), 'utf8'),
    'achromat-pair.optics.json',
  );
  const spec = JSON.parse(await readFile(new URL('./optimize-achromat.json', import.meta.url), 'utf8'));
  const audit = await wb.execute({operation: 'validate', design, physics: true});
  if (!audit.inspection.valid)
    throw new Error('Engine audit failed: ' + JSON.stringify(audit.inspection.issues));
  const geometry = await wb.execute({operation: 'geometry', design, constraints: spec.constraints});
  const baseline = await wb.execute({operation: 'trace', design, options: {...spec.options, fields: 'all'}});
  const report = await wb.execute({operation: 'optimize', design, ...spec});
  // Resume from the reported best design and step sizes with a further budget.
  const resumed = await wb.execute({
    operation: 'optimize',
    ...spec,
    design: report.bestDesign,
    variables: report.resume.variables,
    maxEvaluations: 60,
    verify: false,
  });
  const final = resumed.improved ? resumed : report;
  await mkdir('results', {recursive: true});
  await writeFile('results/achromat-baseline.optics.json', exportDesign(design));
  await writeFile('results/achromat-best.optics.json', exportDesign(final.bestDesign));
  await writeFile(
    'results/achromat-optimization.json',
    JSON.stringify({first: report, resumed}, null, 2) + '\n',
  );
  console.log(
    JSON.stringify(
      {
        feasibleBaseline: geometry.feasible,
        baselineFieldRms: baseline.fields.map(f => f.metrics.rms),
        best: {value: final.best.value, fields: final.best.fields, values: final.best.values},
        evaluations: report.evaluations + resumed.evaluations,
        reasons: [report.reason, resumed.reason],
        verificationOfFirstSearch: {
          improvementConfirmed: report.verification.improvementConfirmed,
          relativeChange: report.verification.best.relativeChange,
          allFields: report.verification.best.allFields.fields,
        },
        unit: report.objective.unit,
        files: [
          'results/achromat-baseline.optics.json',
          'results/achromat-best.optics.json',
          'results/achromat-optimization.json',
        ],
      },
      null,
      2,
    ),
  );
} finally {
  await wb.close();
}
