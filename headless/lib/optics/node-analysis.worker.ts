import {
  createAnalysisEvaluator,
  type AnalysisCard,
  type AnalysisEvaluation,
  type AnalysisTrace,
} from './optical-analysis.ts';

export type PackedDetector = {
  object: number;
  width: number;
  height: number;
  rows: number;
  cols: number;
  values: Float64Array;
  x: Float64Array;
  y: Float64Array;
};
export type NodeAnalysisJob = {
  id: number;
  cards: AnalysisCard[];
  detectors?: PackedDetector[];
  beam?: AnalysisTrace['beam'];
};
export type NodeAnalysisReply =
  {id: number; evaluations: Record<string, AnalysisEvaluation>} | {id: number; error: string};

// The main thread sends only copies of the required result buffers. This worker
// never traces and never receives the model, source geometry, or displayed rays.
const evaluator = createAnalysisEvaluator({maxRows: 256});
const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<NodeAnalysisJob>) => void) | null;
  postMessage: (message: NodeAnalysisReply) => void;
};
scope.onmessage = ({data: job}) => {
  try {
    const trace: AnalysisTrace = {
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
    const evaluations: Record<string, AnalysisEvaluation> = Object.create(null);
    for (const card of job.cards) evaluations[card.id] = evaluator.evaluate(card, trace, job.cards);
    scope.postMessage({id: job.id, evaluations});
  } catch (error) {
    scope.postMessage({id: job.id, error: error instanceof Error ? error.message : String(error)});
  }
};
