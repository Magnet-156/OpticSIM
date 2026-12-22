import {readFile, writeFile} from 'node:fs/promises';
import {exportDesign} from '../headless/index.mjs';

const [reportPath, destination] = process.argv.slice(2);
if (!reportPath || !destination)
  throw new Error('Usage: node examples/save-best.mjs report.json best.optics.json');
const report = JSON.parse(await readFile(reportPath, 'utf8'));
if (!report.bestDesign) throw new Error('The report has no feasible bestDesign to export.');
await writeFile(destination, exportDesign(report.bestDesign));
console.log(JSON.stringify({saved: destination}));
