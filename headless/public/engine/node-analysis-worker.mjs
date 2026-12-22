// Generated from lib/optics/node-analysis.worker.ts; run scripts/build-node-analysis.mjs.
import {createAnalysisEvaluator} from './node-analysis-core.mjs';
// The main thread sends only copies of the required result buffers. This worker
// never traces and never receives the model, source geometry, or displayed rays.
const evaluator = createAnalysisEvaluator({maxRows: 256});
const scope = globalThis;
scope.onmessage = ({data: job}) => {
  try {
    const trace = {
      ...(job.detectors
        ? {
            detectors: job.detectors.map(d => ({
              object: d.object,
              width: d.width,
              height: d.height,
              x: d.x,
              y: d.y,
              grid: Array.from({length: d.rows}, (_, row) =>
                d.values.subarray(row * d.cols, (row + 1) * d.cols),
              ),
            })),
          }
        : {}),
      ...(job.beam ? {beam: job.beam} : {}),
    };
    const evaluations = Object.create(null);
    for (const card of job.cards) evaluations[card.id] = evaluator.evaluate(card, trace, job.cards);
    scope.postMessage({id: job.id, evaluations});
  } catch (error) {
    scope.postMessage({id: job.id, error: error instanceof Error ? error.message : String(error)});
  }
};
