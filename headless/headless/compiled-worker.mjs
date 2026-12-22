// Entry code of the worker thread that runs the compiled (WASM) NSC tracer.
// The engine starts it (Engine._startCompiled) and sends one message per
// trace, which may carry a scene to prepare, a placement patch or new source
// seeds. Importing this file on the main thread does nothing.
import {performance} from 'node:perf_hooks';
import {isMainThread, parentPort, workerData} from 'node:worker_threads';
import {summarizeResult} from './summary.mjs';

// Running compiled tracing inside a worker also isolates its pthread pool.
// Terminating this worker in close() terminates its child workers as well.
if (!isMainThread && workerData?.opticalWorkbenchCompiled) {
  let tracer;
  let audit;
  try {
    const {CompiledTracer} = await import('../public/engine/compiled-driver.mjs');
    const {materializeFrame, frameForJSON} = await import('../lib/optics/compiled-frame.mjs');
    tracer = await CompiledTracer.start();
    parentPort.on('message', ({id, scene, patch, patchAudit, sources, beamEnabled, detail}) => {
      try {
        const started = performance.now();
        if (scene) {
          tracer.prepare(scene, {threads: workerData.threads});
          audit = scene.audit;
        } else if (patch) {
          // Audited translation-only update of the prepared scene (website
          // live-placement contract): geometry origins and beam planes only.
          tracer.updatePlacements(patch);
          audit = patchAudit;
        }
        // Same scene, new source seeds or ray counts: no rebuild.
        if (sources) tracer.updateSources({sources});
        const prepared = performance.now();
        const packet = tracer.trace({beamEnabled});
        const traced = performance.now();
        let result;
        if (detail === 'full') {
          result = frameForJSON(materializeFrame(packet, audit));
          result.executionEngine = 'compiled-wasm';
          result.audit = audit;
        } else {
          // Lazy views: only metrics and detector metadata are read, so
          // detector grids and ray paths are never copied into JS arrays.
          const frame = materializeFrame(packet, audit, {lazy: true});
          result = summarizeResult({
            executionEngine: 'compiled-wasm',
            metrics: frame.metrics,
            detectors: frame.detectors,
            warnings: frame.warnings,
            elapsedMs: frame.elapsedMs,
            method: frame.method,
            unresolved: frame.unresolved,
          });
        }
        parentPort.postMessage({
          id,
          result,
          workerTiming: {
            prepareMs: prepared - started,
            traceMs: traced - prepared,
            resultMs: performance.now() - traced,
            nativePhysicalMs: packet.metadata.phaseMs?.physical ?? null,
          },
        });
      } catch (error) {
        tracer.dispose();
        parentPort.postMessage({id, error: error.message, code: 'PHYSICS_REJECTED'});
      }
    });
    parentPort.postMessage({type: 'ready'});
  } catch (error) {
    parentPort.postMessage({type: 'fatal', error: error.message});
  }
}
