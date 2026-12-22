import {prepareRuntime} from './bootstrap.mjs';
import {CompiledTracer} from './compiled-driver.mjs';
import {compiledAvailability} from './compiled-availability.mjs';
import {applyPlacementPositions} from './placement-request.mjs';
import {readPlacement, nativePlacementJson} from './placement-transport.mjs';
const status = message => postMessage({type: 'status', message});
// Acceleration availability is determined before tracing. A rejected physical
// calculation is never retried with different semantics or stale results.
const compiledReady = compiledAvailability({
  isolated: self.crossOriginIsolated,
  sharedMemory: typeof SharedArrayBuffer !== 'undefined',
  start: () => CompiledTracer.start(),
});
let runtime;
const ready = (async () => {
  status('Starting WebAssembly… First load downloads the numerical libraries.');
  // Load after the same-origin worker starts: Safari can reject a cross-origin
  // static dependency in an isolated worker's initial module graph. Import
  // failures also reach the existing startup error handler here.
  const {loadPyodide} = await import('https://cdn.jsdelivr.net/pyodide/v0.29.3/full/pyodide.mjs');
  runtime = await loadPyodide({
    indexURL: 'https://cdn.jsdelivr.net/pyodide/v0.29.3/full/',
    stdout: () => {},
    stderr: () => {},
  });
  await prepareRuntime(runtime, new URL('.', import.meta.url).href.replace(/\/$/, ''), status, true);
  const source = await fetch(new URL('./bridge.py', import.meta.url), {cache: 'no-store'});
  if (!source.ok) throw new Error('The optical adapter could not be loaded.');
  runtime.runPython(await source.text());
  const polygon = await fetch(new URL('./pob.py', import.meta.url), {cache: 'no-store'});
  if (!polygon.ok) throw new Error('The polygon geometry adapter could not load.');
  runtime.runPython(await polygon.text());
  const polarization = await fetch(new URL('./polarization.py', import.meta.url), {cache: 'no-store'});
  if (!polarization.ok) throw new Error('The polarization adapter could not load.');
  runtime.runPython(await polarization.text());
  for (const file of [
    'coatings.py',
    'coating_responses.py',
    'grin9.py',
    'extended_geometry.py',
    'nsc-properties.py',
    'beam-width.py',
  ]) {
    const response = await fetch(new URL('./' + file, import.meta.url), {cache: 'no-store'});
    if (!response.ok) throw new Error('Optical physics module could not load: ' + file);
    runtime.runPython(await response.text());
  }
  const adapter = await fetch(new URL('./nsc-bridge.py', import.meta.url), {cache: 'no-store'});
  if (!adapter.ok) throw new Error('Non-sequential adapter could not load.');
  runtime.runPython(await adapter.text());
  const exporter = await fetch(new URL('./nsc-export.py', import.meta.url), {cache: 'no-store'});
  if (!exporter.ok) throw new Error('Compiled optical scene preparation could not load.');
  runtime.runPython(await exporter.text());
  const placements = await fetch(new URL('./live-placement.py', import.meta.url), {cache: 'no-store'});
  if (!placements.ok) throw new Error('Component placement updates could not load.');
  runtime.runPython(await placements.text());
  postMessage({type: 'ready'});
})().catch(e => {
  postMessage({type: 'fatal', message: String(e)});
  throw e;
});
let queue = Promise.resolve();
let currentDesign,
  currentDesignRevision,
  structuralRevision = 0;
let prepared,
  auditRevision = 0;
self.onmessage = ({data}) => {
  if (data.designRevision !== undefined) {
    if (data.design !== undefined) {
      currentDesign = data.design;
      currentDesignRevision = data.designRevision;
      structuralRevision++;
    } else if (data.placementPositions) {
      try {
        currentDesign = applyPlacementPositions(currentDesign, data.placementPositions);
        currentDesignRevision = data.designRevision;
      } catch (e) {
        postMessage({type: 'error', id: data.id, message: String(e)});
        return;
      }
    }
    if (data.designRevision !== currentDesignRevision) {
      postMessage({
        type: 'error',
        id: data.id,
        message: 'The optical model revision is unavailable. Restart the engine.',
      });
      return;
    }
    // Capture the revision before queuing; a later edit must not change an
    // already submitted calculation's design.
    data = {...data, structuralRevision, payload: {...data.payload, design: currentDesign}};
  }
  queue = queue.then(async () => {
    try {
      await ready;
      let lastPhase = '',
        lastReport = -Infinity;
      const progress = update => {
        if (!data.reportProgress || data.payload.action !== 'trace') return;
        const now = performance.now();
        if (update.phase === lastPhase && now - lastReport < 100 && update.completed !== update.total) return;
        lastPhase = update.phase;
        lastReport = now;
        postMessage({type: 'progress', id: data.id, ...update});
      };
      progress({phase: 'preparing'});
      const {engine: compiled, reason: compatibilityReason} = await compiledReady;
      if (data.payload.action === 'trace' && compiled) {
        const options = data.payload.options ?? {},
          beamOptions = options.beam;
        // Export always prepares the full plane coordinates. Only the boolean
        // collection switch is per-run; retain every other option in the key.
        const key = JSON.stringify(options, function (name, value) {
          return this === beamOptions && name === 'enabled' && typeof value === 'boolean' ? undefined : value;
        });
        if (!prepared || prepared.design !== data.payload.design || prepared.key !== key) {
          let patch = null;
          if (prepared?.key === key) {
            if (data.placementPositions && prepared.structuralRevision === data.structuralRevision) {
              // JSON.stringify erases signed zero. Preserve its exact floating-point
              // value through the small JSON-only placement bridge.
              const positions = data.placementPositions.map(
                row =>
                  `{"object":${row.object},"xyz":[${row.xyz.map(v => (Object.is(v, -0) ? '-0.0' : JSON.stringify(v))).join(',')}]}`,
              );
              runtime.globals.set('__placement_json', `{"positions":[${positions.join(',')}]}`);
              patch = readPlacement(
                runtime,
                '__live_placement_cache.patch_delta(json.loads(__placement_json)) if __live_placement_cache is not None else None',
              );
            } else {
              runtime.globals.set('__request_json', JSON.stringify(data.payload));
              patch = readPlacement(
                runtime,
                '__live_placement_cache.patch(json.loads(__request_json)) if __live_placement_cache is not None else None',
              );
            }
          }
          prepared = null;
          let audit;
          try {
            if (patch) {
              compiled.updatePlacements(nativePlacementJson(patch));
              audit = patch.audit;
            } else {
              compiled.dispose();
              runtime.globals.set('__request_json', JSON.stringify(data.payload));
              const json = runtime.runPython(
                'json.dumps(export_native_scene(json.loads(__request_json)),allow_nan=False)',
              );
              const scene = JSON.parse(json);
              compiled.prepare(json, {threads: Math.min((navigator.hardwareConcurrency || 4) + 2, 10)});
              audit = scene.audit;
            }
            prepared = {
              design: data.payload.design,
              key,
              audit,
              structuralRevision: data.structuralRevision,
              revision: ++auditRevision,
              sentAudit: false,
            };
          } catch (e) {
            compiled.dispose();
            throw e;
          }
        }
        const packet = compiled.trace({
          beamEnabled: !!options.beam?.enabled,
          onProgress: data.reportProgress ? progress : undefined,
        });
        postMessage(
          {
            type: 'compiled-result',
            id: data.id,
            packet,
            auditRevision: prepared.revision,
            audit: prepared.sentAudit ? undefined : prepared.audit,
          },
          packet.buffers.map(buffer => buffer.buffer),
        );
        prepared.sentAudit = true;
      } else {
        runtime.globals.set('__request_json', JSON.stringify(data.payload));
        runtime.globals.set(
          '__trace_progress',
          data.reportProgress
            ? (phase, completed, total) => progress({phase, completed, total, unit: 'rays'})
            : null,
        );
        let result;
        try {
          result = JSON.parse(runtime.runPython('nsc_request(json.loads(__request_json))'));
        } finally {
          runtime.globals.set('__trace_progress', null);
        }
        if (data.payload.action === 'trace') {
          result.executionEngine = 'reference';
          result.executionEngineReason = compatibilityReason;
        }
        postMessage({type: 'result', id: data.id, result});
      }
    } catch (e) {
      postMessage({type: 'error', id: data.id, message: String(e)});
    }
  });
};
