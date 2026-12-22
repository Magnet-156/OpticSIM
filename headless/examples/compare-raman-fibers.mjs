// Run from headless with node examples/compare-raman-fibers.mjs > fibers.csv
// Keep optics, sample and launch histories fixed while changing one core parameter.
import {readFileSync} from 'node:fs';
import {Workbench, importDesign, patchDesign} from '../headless/index.mjs';

const project = new URL('./raman-dichroic.optics.json', import.meta.url);
const design = importDesign(readFileSync(project, 'utf8'));
const options = {method: 'adjoint', source: 1, detectors: [6], rays: 100000, seed: 42, grid: 48, maps: false};
const wb = new Workbench();
try {
  console.log(
    'core_um,na,collected_percent,se_percentage_points,detected_au,median_depth_mm,elastic_return_W',
  );
  for (const [diameterUm, na] of [
    ...[0.1, 0.15, 0.18, 0.2, 0.22, 0.25, 0.28, 0.3, 0.35].map(na => [600, na]),
    ...[200, 400, 800, 1000].map(diameter => [diameter, 0.22]),
  ]) {
    const trial = patchDesign(design, [{target: 'fiber', op: 'setCore', id: 6, diameterUm, na}]);
    const {adjoint: m} = await wb.execute({operation: 'raman', design: trial, options});
    if (m.efficiency === null || !m.detected || m.truncated)
      throw Error('Unresolved fiber comparison at ' + diameterUm + ' µm, NA ' + na);
    console.log(
      [
        diameterUm,
        na,
        100 * m.efficiency,
        m.efficiencyStandardError === null ? '' : 100 * m.efficiencyStandardError,
        m.detected,
        m.medianDepth,
        m.elasticPower,
      ].join(','),
    );
  }
} finally {
  await wb.close();
}
