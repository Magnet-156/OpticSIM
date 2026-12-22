// The engine: one queue of requests over the Python runtimes and the compiled
// NSC tracer. Option checking is in engine-options.mjs, the Python process in
// python-runtime.mjs, prepared-scene keys in scene-cache.mjs and the tracer's
// worker thread in compiled-worker.mjs.
import {prepareRaman, reportRaman, sampleElement} from './raman.mjs';
import {availableParallelism, tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {performance} from 'node:perf_hooks';
import {Worker} from 'node:worker_threads';
import {designMode, validateDesign} from '../lib/optics/model.ts';
import {materializeFrame, frameForJSON} from '../lib/optics/compiled-frame.mjs';
import {nativePlacementJson} from '../public/engine/placement-transport.mjs';
import {OwbError, fail} from './errors.mjs';
import {normalizeOptions} from './engine-options.mjs';
import {summarizeResult} from './summary.mjs';
import {getNativeAddon} from './native-addon.mjs';
import {buildFastPlacementCache, tryFastPlacementPatch} from './fast-placement.mjs';
import {
  computeLiveBounds,
  packSeqLiveFrame,
  startNativeSequentialAsync,
  tryNativeSequential,
  tryNativeSequentialLive,
} from './seq-native.mjs';
import {mountsOf, mountLines} from './envelope.mjs';
import {
  optionsKey,
  baseOptionsKey,
  sourceUpdate,
  reseedScene,
  DEFAULT_SEED,
  SCENE_CACHE_SIZE,
} from './scene-cache.mjs';
import {PythonRuntime, engineError} from './python-runtime.mjs';

const NSC_TRACE_METHOD =
  'Independent incoherent detector ray trace with polarization coherency transport, exact analytic supported surfaces, contacting/nested media, passive isotropic coating films/tables or explicitly enabled sampled coating responses, and Beer-Lambert glass absorption. Interfaces use a weak bulk-absorption approximation. Sobol source samples are not claimed to match external ray-by-ray identities. Transmissive detectors may measure the same ray more than once.';
const NSC_GRIN_METHOD_SUFFIX =
  ' Gradient 9 rays use adaptive curved propagation, local interface indices, polarization parallel transport and integrated optical path; beam intersections follow the dense curve.';
const VALID_LIVE_AXES = new Set(['x', 'y', 'z']);
const NSC_LENS_TYPES = new Set(['NSC_SLEN', 'NSC_EVAS', 'NSC_SPHE', 'NSC_ELLI', 'NSC_CYLENS', 'NSC_GRIN9']);
const NSC_BLOCK_TYPES = new Set(['NSC_RBLK', 'NSC_CBLK', 'NSC_POBJ']);

const DISK_SCENE_CACHE_VERSION = 'owb-scene-v1';
let _assetsFingerprint;
function getAssetsFingerprint() {
  if (_assetsFingerprint !== undefined) return _assetsFingerprint;
  const rels = [
    './runtime.py',
    '../public/engine/nsc-export.py',
    '../public/engine/nsc-audit.py',
    '../SOURCE_MANIFEST.json',
  ];
  const parts = [];
  for (const rel of rels) {
    try {
      const st = statSync(fileURLToPath(new URL(rel, import.meta.url)));
      parts.push(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`);
    } catch {
      parts.push(`${rel}:missing`);
    }
  }
  _assetsFingerprint = parts.join('|');
  return _assetsFingerprint;
}

function diskSceneCachePath(baseKey) {
  if (process.env.OWB_NO_SCENE_CACHE === '1') return null;
  const dir = process.env.OWB_SCENE_CACHE_DIR || join(tmpdir(), 'optical-workbench-headless', 'scenes-v1');
  const digest = createHash('sha256')
    .update(DISK_SCENE_CACHE_VERSION)
    .update('\0')
    .update(getAssetsFingerprint())
    .update('\0')
    .update(baseKey)
    .update('\0')
    .update(process.env.OWB_CATALOG_DIR || '')
    .digest('hex');
  return {dir, file: join(dir, `${digest}.json`)};
}

function readDiskSceneCache(baseKey) {
  const loc = diskSceneCachePath(baseKey);
  if (!loc) return null;
  try {
    const raw = readFileSync(loc.file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.v !== DISK_SCENE_CACHE_VERSION || !parsed.scene || !Array.isArray(parsed.sources))
      return null;
    return {scene: parsed.scene, sources: parsed.sources};
  } catch {
    return null;
  }
}

function writeDiskSceneCache(baseKey, base) {
  const loc = diskSceneCachePath(baseKey);
  if (!loc) return;
  const tmp = `${loc.file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    mkdirSync(loc.dir, {recursive: true});
    writeFileSync(tmp, JSON.stringify({v: DISK_SCENE_CACHE_VERSION, scene: base.scene, sources: base.sources}));
    renameSync(tmp, loc.file);
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

function normalizeLiveOptions(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options))
    fail('INVALID_OPTIONS', 'liveFrame options must be an object');
  const axes = options.axes ?? ['z', 'y'];
  if (
    !Array.isArray(axes) ||
    axes.length !== 2 ||
    !axes.every(a => VALID_LIVE_AXES.has(a)) ||
    axes[0] === axes[1]
  )
    fail('INVALID_OPTIONS', 'axes must be two distinct axes from x, y, z');
  const rays = options.rays ?? true;
  if (typeof rays !== 'boolean') fail('INVALID_OPTIONS', 'rays must be a boolean');
  const nscRays = options.nscRays ?? 10000;
  if (!Number.isInteger(nscRays) || nscRays < 1 || nscRays > 1000000)
    fail('INVALID_OPTIONS', 'nscRays must be an integer from 1 to 1000000');
  const maxPathRays = options.maxPathRays ?? 120;
  if (!Number.isInteger(maxPathRays) || maxPathRays < 0 || maxPathRays > 1000)
    fail('INVALID_OPTIONS', 'maxPathRays must be an integer from 0 to 1000');
  const seqRings = options.seqRings ?? 6;
  if (!Number.isInteger(seqRings) || seqRings < 2 || seqRings > 100)
    fail('INVALID_OPTIONS', 'seqRings must be an integer from 2 to 100');
  const seqField = options.seqField ?? 0;
  if (!Number.isInteger(seqField) || seqField < 0)
    fail('INVALID_OPTIONS', 'seqField must be a non-negative integer');
  const wantDetector = options.wantDetector ?? true;
  if (typeof wantDetector !== 'boolean') fail('INVALID_OPTIONS', 'wantDetector must be a boolean');
  const wantSpots = options.wantSpots ?? true;
  if (typeof wantSpots !== 'boolean') fail('INVALID_OPTIONS', 'wantSpots must be a boolean');
  const maxGridSize = options.maxGridSize ?? 128;
  if (!Number.isInteger(maxGridSize) || maxGridSize < 8 || maxGridSize > 1024)
    fail('INVALID_OPTIONS', 'maxGridSize must be an integer from 8 to 1024');
  const seed = options.seed;
  if (seed !== undefined && (!Number.isInteger(seed) || seed < 0 || seed > 2 ** 32 - 1))
    fail('INVALID_OPTIONS', 'seed must be an integer from 0 to 4294967295');
  return {axes, rays, nscRays, maxPathRays, seqRings, seqField, wantDetector, wantSpots, maxGridSize, seed};
}

function nscObjectMaterials(design) {
  const map = new Map();
  for (const obj of design.objects ?? []) {
    let mat = '';
    for (const line of obj.raw ?? []) {
      const parts = line.trim().split(/\s+/);
      if (parts[0] === 'NSOP') {
        mat = parts.slice(7).join(' ');
        break;
      }
    }
    map.set(obj.index, mat);
  }
  return map;
}

function buildNscLiveElements(design, audit) {
  const geometry = audit?.geometry ?? [];
  const materials = nscObjectMaterials(design);
  const elements = [];
  const byObject = new Map();
  for (const g of geometry) {
    byObject.set(g.object, g);
    if (g.type === 'NSC_NULL' || !Array.isArray(g.lines) || !g.lines.some(line => line.length > 0)) continue;
    const mat = materials.get(g.object) ?? '';
    const isMirror = String(mat).toUpperCase() === 'MIRROR';
    const kind = isMirror
      ? 'mirror'
      : g.type === 'NSC_DETE'
        ? 'detector'
        : g.type === 'NSC_SR2A'
          ? 'source'
          : NSC_LENS_TYPES.has(g.type)
            ? 'lens'
            : NSC_BLOCK_TYPES.has(g.type)
              ? 'block'
              : 'other';
    elements.push({
      id: String(g.object),
      kind,
      label: String(g.object),
      draggable: true,
      position: g.origin,
      polylines: g.lines,
      material: mat,
      objectId: g.object,
    });
  }
  for (const m of mountsOf(design)) {
    const row = byObject.get(m.frame);
    if (!row) continue;
    elements.push({
      id: `mount-${m.frame}`,
      kind: 'mount',
      label: '',
      draggable: false,
      position: row.origin,
      polylines: mountLines(row, m.mount, 24),
      objectId: m.frame,
    });
  }
  if (design.raman) elements.push(sampleElement(design.raman));
  return elements;
}

function packNscFallbackLiveFrame(design, fullResult, liveOpts, started) {
  const elements = buildNscLiveElements(design, fullResult.audit);
  const srcPaths = liveOpts.rays && liveOpts.maxPathRays > 0 ? (fullResult.paths ?? []) : [];
  const total = srcPaths.length;
  const take = Math.min(total, liveOpts.maxPathRays);
  let totalVerts = 0;
  const chosen = new Array(take);
  for (let i = 0; i < take; i++) {
    const idx = take === total ? i : Math.floor((i * total) / take);
    chosen[i] = srcPaths[idx];
    totalVerts += chosen[i].points?.length ?? 0;
  }
  const coords = new Float32Array(totalVerts * 3);
  const offsets = new Uint32Array(take + 1);
  const wavelengths = new Float32Array(take);
  let vOff = 0;
  offsets[0] = 0;
  for (let i = 0; i < take; i++) {
    const p = chosen[i];
    wavelengths[i] = p.wavelength ?? 0.5875618;
    for (const pt of p.points ?? []) {
      coords[vOff * 3] = pt[0];
      coords[vOff * 3 + 1] = pt[1];
      coords[vOff * 3 + 2] = pt[2];
      vOff++;
    }
    offsets[i + 1] = vOff;
  }
  const rays = {count: take, coords, offsets, wavelengths};
  const gcap = Math.max(1, liveOpts.maxGridSize);
  const detectors = (fullResult.detectors ?? []).map(d => {
    const nx0 = d.nx ?? d.grid?.[0]?.length ?? 0;
    const ny0 = d.ny ?? d.grid?.length ?? 0;
    let gx = nx0,
      gy = ny0,
      grid = null;
    if (liveOpts.wantDetector && nx0 > 0 && ny0 > 0 && Array.isArray(d.grid)) {
      if (nx0 > gcap || ny0 > gcap) {
        if (nx0 >= ny0) {
          gx = gcap;
          gy = Math.max(1, Math.round((ny0 * gcap) / nx0));
        } else {
          gy = gcap;
          gx = Math.max(1, Math.round((nx0 * gcap) / ny0));
        }
      }
      const area0 = (d.width / nx0) * (d.height / ny0);
      const cellArea = (d.width / gx) * (d.height / gy);
      const accum = new Float64Array(gx * gy);
      for (let iy = 0; iy < ny0; iy++) {
        const row = d.grid[iy];
        const oy = Math.min(gy - 1, Math.floor((iy * gy) / ny0));
        for (let ix = 0; ix < nx0; ix++) {
          const val = row[ix];
          if (val) {
            const ox = Math.min(gx - 1, Math.floor((ix * gx) / nx0));
            accum[oy * gx + ox] += val * area0;
          }
        }
      }
      grid = new Float32Array(gx * gy);
      const inv = 1 / cellArea;
      for (let k = 0; k < grid.length; k++) grid[k] = accum[k] * inv;
    }
    return {
      object: d.object,
      name: d.name ?? null,
      nx: gx,
      ny: gy,
      nativeNx: nx0,
      nativeNy: ny0,
      width: d.width,
      height: d.height,
      hits: d.hits,
      power: d.power,
      rmsRadius: d.rmsRadius ?? null,
      centroid: d.centroid ?? [null, null],
      peakIrradiance: d.peakIrradiance ?? 0,
      fiber: d.fiber ?? null,
      grid,
    };
  });
  const m = fullResult.metrics ?? {};
  const metrics = {
    launched: m.launched ?? 0,
    inputPower: m.inputPower ?? 0,
    detectorPower: m.recordedPower ?? 0,
    recordedPower: m.recordedPower ?? 0,
    absorbedPower: m.absorbedPower ?? 0,
    escapedPower: m.escapedPower ?? 0,
    truncatedPower: m.truncatedPower ?? 0,
    unresolvedPower: m.unresolvedPower ?? 0,
    unresolvedRays: m.unresolvedRays ?? 0,
    energyResidual: m.energyResidual ?? 0,
  };
  return {
    mode: 'NSC',
    ms: performance.now() - started,
    preparation: fullResult.preparation ?? 'full',
    bounds: computeLiveBounds(elements, rays, liveOpts.axes),
    elements,
    rays,
    metrics,
    detectors,
    warnings: fullResult.warnings ?? [],
  };
}

export {normalizeOptions};

/** Default size of the Python pool for sequential evaluations: half the cores,
 * at most four. Extra processes start only when evaluations run concurrently
 * (about 200 MB each); pythonWorkers: 1 keeps everything in one process. */
export const defaultPythonWorkers = () => Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)));

/** Persistent headless physics engine. Always await close() when finished.
 * backend='compiled' uses audited Python scene preparation plus the original
 * Float64 WASM NSC tracer. backend='reference' explicitly selects native Python.
 * Errors never cause a silent retry with another physical model. A crashed or
 * timed-out runtime is restarted on the *next* request; the failed request is
 * reported, never repeated automatically.
 */
export class Engine {
  constructor({
    python = process.env.OWB_PYTHON || 'python3',
    threads = Math.min(availableParallelism(), 10),
    backend = 'compiled',
    onDiagnostic,
    timeoutMs,
    placementUpdates = true,
    pythonWorkers = defaultPythonWorkers(),
  } = {}) {
    if (!['compiled', 'reference'].includes(backend))
      fail('INVALID_REQUEST', 'backend must be compiled or reference');
    if (!Number.isInteger(threads) || threads < 1 || threads > 10)
      fail('INVALID_REQUEST', 'threads must be an integer from 1 to 10');
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1))
      fail('INVALID_REQUEST', 'timeoutMs must be a positive integer number of milliseconds');
    if (typeof placementUpdates !== 'boolean') fail('INVALID_REQUEST', 'placementUpdates must be boolean');
    if (!Number.isInteger(pythonWorkers) || pythonWorkers < 1 || pythonWorkers > 16)
      fail('INVALID_REQUEST', 'pythonWorkers must be an integer from 1 to 16');
    this.python = python;
    this.pythonWorkers = pythonWorkers;
    this.runtimes = [new PythonRuntime(this, 0)];
    // Free runtimes for stateless sequential evaluations, and callers waiting for one.
    this.idle = [this.runtimes[0]];
    this.waiters = [];
    // A queued request waiting for runtime 0 while a pooled evaluation uses it,
    // and whether the queue holds runtime 0 now.
    this.primaryWaiters = [];
    this.queueHoldsPrimary = false;
    this.threads = threads;
    this.backend = backend;
    this.onDiagnostic = onDiagnostic;
    this.timeoutMs = timeoutMs;
    this.placementUpdates = placementUpdates;
    this.serial = 0;
    this.pending = new Map();
    this.queue = Promise.resolve();
    this.closed = false;
    // Python-prepared NSC scenes by design and source set (see baseOptionsKey).
    this.sceneCache = new Map();
    // Persistent native NSC engine handles keyed by baseKey (LRU of SCENE_CACHE_SIZE).
    this._nscHandles = new Map();
    this._nscActiveKey = undefined;
    this._nativeWorkerSeq = 0;
    this._nativePrimaryCancel = null;
    this._nativePooledCancels = new Set();
    this.counters = {
      requests: 0,
      pythonStarts: 0,
      compiledStarts: 0,
      restarts: 0,
      timeouts: 0,
      preparations: {full: 0, translationPatch: 0, reused: 0, sourceUpdate: 0, cachedScene: 0},
      placementFallbacks: 0,
    };
  }

  /** Queue one request. `detail` ('summary' | 'full') applies to compiled NSC
   * traces: summaries are computed beside the tracer so detector grids and
   * ray paths are not copied when they are not wanted. */
  request(payload, {detail = 'full', timeoutMs = this.timeoutMs} = {}) {
    if (this.closed) return Promise.reject(new OwbError('ENGINE_CLOSED', 'Engine is closed'));
    let snapshot;
    try {
      if (!payload || typeof payload !== 'object' || typeof payload.action !== 'string')
        fail('INVALID_REQUEST', 'An action and design are required');
      if (payload.design?.coherent)
        fail('UNSUPPORTED', 'Coherent mode is not supported by this headless adapter');
      if (!['summary', 'full'].includes(detail)) fail('INVALID_REQUEST', 'detail must be summary or full');
      if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1))
        fail('INVALID_REQUEST', 'timeoutMs must be a positive integer');
      snapshot = JSON.parse(JSON.stringify(payload));
    } catch (error) {
      return Promise.reject(error);
    }
    const task = this.queue.then(() => this._timed(snapshot, detail, timeoutMs));
    this.queue = task.catch(() => {});
    return task;
  }

  /** Real-time live-frame ray trace for both SEQ and NSC designs, returning compact
   * elements + flat Float32Array/Uint32Array ray paths, spots, or detector grids. */
  liveFrame(design, options = {}) {
    if (this.closed) return Promise.reject(new OwbError('ENGINE_CLOSED', 'Engine is closed'));
    let liveOpts;
    try {
      if (!design || typeof design !== 'object') fail('INVALID_REQUEST', 'A design is required');
      if (design.coherent) fail('UNSUPPORTED', 'Coherent mode is not supported by this headless adapter');
      liveOpts = normalizeLiveOptions(options);
    } catch (error) {
      return Promise.reject(error);
    }
    const task = this.queue.then(() => this._liveFrame(design, liveOpts));
    this.queue = task.catch(() => {});
    return task;
  }

  async _liveFrame(design, liveOpts) {
    if (this.closed) throw new OwbError('ENGINE_CLOSED', 'Engine is closed');
    if (this.failure) throw this.failure;
    const started = performance.now();
    const mode = designMode(design);
    if (mode === 'MIXED') fail('UNSUPPORTED', 'Mixed sequential/non-sequential tracing is not supported');

    if (mode === 'SEQ') {
      this.counters.requests++;
      const blockers = validateDesign(design).filter(issue => issue.severity === 'error');
      if (blockers.length)
        fail('PHYSICS_REJECTED', blockers.map(issue => issue.message).join('\n'), {
          details: {issues: blockers},
        });
      if (this.backend === 'compiled') {
        let nativeLive;
        try {
          nativeLive = tryNativeSequentialLive(design, liveOpts);
        } catch (error) {
          throw engineError({error: error.message, code: 'PHYSICS_REJECTED'});
        }
        if (nativeLive) return nativeLive;
      }
      // Fallback to Python sequential trace for unsupported surfaces/glasses or reference backend.
      const fieldCount = design.fields?.length ?? 1;
      const field = Math.max(0, Math.min(fieldCount - 1, liveOpts.seqField));
      const payload = {
        action: 'trace',
        design,
        options: normalizeOptions(design, 'trace', {field, rings: liveOpts.seqRings}),
      };
      await this._startPython();
      const raw = await this._pythonRequest(payload, 'request');
      return packSeqLiveFrame(
        design,
        raw,
        {...liveOpts, seqField: field},
        'python-seq',
        performance.now() - started,
      );
    }

    // NSC live frame
    this.counters.requests++;
    const traceOpts = normalizeOptions(design, 'trace', {
      rays: liveOpts.nscRays,
      ...(liveOpts.seed !== undefined ? {seed: liveOpts.seed} : {}),
    });
    const payload = {action: 'trace', design, options: traceOpts};
    if (this.backend === 'compiled') {
      await this._startCompiled();
      if (this.nativeCompiled && getNativeAddon()?.nscTraceLive) {
        const raw = await this._compiledTrace(payload, 'live', undefined, liveOpts);
        const elements = buildNscLiveElements(design, raw.audit);
        const bounds = computeLiveBounds(elements, raw.rays, liveOpts.axes);
        return {
          mode: 'NSC',
          ms: performance.now() - started,
          preparation: raw.preparation,
          bounds,
          elements,
          rays: raw.rays,
          metrics: raw.metrics,
          detectors: raw.detectors,
          warnings: raw.warnings ?? [],
        };
      }
      const fullResult = await this._compiledTrace(payload, 'full', undefined);
      return packNscFallbackLiveFrame(design, fullResult, liveOpts, started);
    }
    await this._startPython();
    const fullResult = await this._pythonRequest(payload, 'request');
    return packNscFallbackLiveFrame(design, fullResult, liveOpts, started);
  }

  /** Evaluate several requests as one queued task; never rejects per item.
   * Returns [{ok:true,result} | {ok:false,error}] in input order. Sequential
   * `merit` requests are spread over `pythonWorkers` processes (each request
   * is independent: a fresh prescription per request, no shared state), so
   * results are identical to running them one by one. Anything else runs one
   * by one on the primary runtime. */
  requestBatch(payloads, {timeoutMs = this.timeoutMs} = {}) {
    if (this.closed) return Promise.reject(new OwbError('ENGINE_CLOSED', 'Engine is closed'));
    let snapshots;
    try {
      if (!Array.isArray(payloads)) fail('INVALID_REQUEST', 'requestBatch needs an array of requests');
      if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1))
        fail('INVALID_REQUEST', 'timeoutMs must be a positive integer');
      snapshots = payloads.map(payload => {
        if (!payload || typeof payload !== 'object' || typeof payload.action !== 'string')
          fail('INVALID_REQUEST', 'An action and design are required');
        if (payload.design?.coherent)
          fail('UNSUPPORTED', 'Coherent mode is not supported by this headless adapter');
        return JSON.parse(JSON.stringify(payload));
      });
    } catch (error) {
      return Promise.reject(error);
    }
    const task = this.queue.then(() => this._batch(snapshots, timeoutMs));
    this.queue = task.catch(() => {});
    return task;
  }

  async _batch(payloads, timeoutMs) {
    const settle = promise =>
      promise.then(
        result => ({ok: true, result}),
        error => ({ok: false, error}),
      );
    if (payloads.length > 0 && payloads.every(p => p.action === 'merit')) {
      // Try in-process native C++ sequential path per item when compiled backend is active.
      if (this.backend === 'compiled' && getNativeAddon()?.seqMerit) {
        return Promise.all(
          payloads.map((payload, idx) =>
            settle(this._tryNativeOrWorkerMerit(payload, timeoutMs, idx % this.pythonWorkers)),
          ),
        );
      }
      if (this.pythonWorkers > 1 && payloads.length > 1) {
        return Promise.all(payloads.map(payload => settle(this._onWorker(payload, timeoutMs))));
      }
    }
    const results = [];
    for (const payload of payloads) results.push(await settle(this._timed(payload, 'summary', timeoutMs)));
    return results;
  }

  async _runNativeSequential(payload, {timeoutMs, ready, workerIndex = null, primary = false} = {}) {
    if (this.backend !== 'compiled') return undefined;
    const started = performance.now();
    // Fast synchronous path only for light, un-timed queued single requests.
    const rings = Number(payload.options?.rings ?? 8);
    if (primary && !timeoutMs && rings <= 16) {
      let result;
      try {
        result = tryNativeSequential(payload);
      } catch (error) {
        throw engineError({error: error.message, code: 'PHYSICS_REJECTED'});
      }
      if (!result) return undefined;
      this._annotateSequential(payload, result, started);
      if (workerIndex !== null) result.timing.worker = workerIndex;
      return result;
    }
    const handle = startNativeSequentialAsync(payload);
    if (!handle) return undefined;
    const {promise, cancel} = handle;
    if (primary) {
      this._nativePrimaryCancel = cancel;
      ready?.();
    } else {
      this._nativePooledCancels.add(cancel);
    }
    let timer;
    try {
      let result;
      if (!primary && timeoutMs) {
        const expiry = new Promise((_, reject) => {
          timer = setTimeout(() => {
            this.counters.timeouts++;
            this.counters.restarts++;
            cancel();
            reject(
              new OwbError(
                'TIMEOUT',
                `Request exceeded ${timeoutMs} ms; that worker was stopped and restarts on its next request.`,
                {retryable: true, hint: 'Use fewer rings or fields, or raise timeoutMs.'},
              ),
            );
          }, timeoutMs);
        });
        result = await Promise.race([promise, expiry]);
      } else {
        result = await promise;
      }
      this._annotateSequential(payload, result, started);
      if (workerIndex !== null) result.timing.worker = workerIndex;
      return result;
    } catch (error) {
      if (error instanceof OwbError) throw error;
      if (error?.message === 'CANCELLED') {
        throw new OwbError('ENGINE_CLOSED', 'Engine is closed');
      }
      throw engineError({error: error.message, code: 'PHYSICS_REJECTED'});
    } finally {
      clearTimeout(timer);
      if (primary) {
        if (this._nativePrimaryCancel === cancel) this._nativePrimaryCancel = null;
      } else {
        this._nativePooledCancels.delete(cancel);
      }
    }
  }

  async _tryNativeOrWorkerMerit(payload, timeoutMs, workerIndex) {
    if (this.closed) throw new OwbError('ENGINE_CLOSED', 'Engine is closed');
    if (this.failure) throw this.failure;
    this._checkSequential(payload);
    const nativeResult = await this._runNativeSequential(payload, {timeoutMs, workerIndex, primary: false});
    if (nativeResult !== undefined) {
      this.counters.requests++;
      return nativeResult;
    }
    return this._onWorker(payload, timeoutMs);
  }

  /** Stateless sequential `merit` evaluation, safe to call concurrently from
   * many callers (independent searches, multi-start, tolerancing trials). It
   * does not wait for the request queue: it takes a free Python runtime from
   * the pool of `pythonWorkers` processes. Each evaluation builds its own
   * prescription, so results do not depend on which runtime ran it. */
  merit(payload, {timeoutMs = this.timeoutMs} = {}) {
    if (this.closed) return Promise.reject(new OwbError('ENGINE_CLOSED', 'Engine is closed'));
    let snapshot;
    try {
      if (!payload || typeof payload !== 'object' || payload.action !== 'merit')
        fail('INVALID_REQUEST', 'merit() needs a {action:"merit", design, options} request');
      if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1))
        fail('INVALID_REQUEST', 'timeoutMs must be a positive integer');
      snapshot = JSON.parse(JSON.stringify(payload));
    } catch (error) {
      return Promise.reject(error);
    }
    if (this.backend === 'compiled' && getNativeAddon()?.seqMerit) {
      const workerIndex = this._nativeWorkerSeq % this.pythonWorkers;
      this._nativeWorkerSeq = (this._nativeWorkerSeq + 1) % this.pythonWorkers;
      return this._tryNativeOrWorkerMerit(snapshot, timeoutMs, workerIndex);
    }
    return this._onWorker(snapshot, timeoutMs);
  }

  async _onWorker(payload, timeoutMs) {
    const runtime = await this._acquire();
    try {
      return await this._pooledMerit(runtime, payload, timeoutMs);
    } finally {
      this._release(runtime);
    }
  }

  _acquire() {
    if (this.closed) return Promise.reject(new OwbError('ENGINE_CLOSED', 'Engine is closed'));
    if (this.failure) return Promise.reject(this.failure);
    const runtime = this.idle.shift();
    if (runtime) return Promise.resolve(runtime);
    // Grow the pool; a new runtime joins only once its process is ready, so a
    // booting process never holds work that a warm one could run.
    if (this.runtimes.length < this.pythonWorkers) {
      const extra = new PythonRuntime(this, this.runtimes.length);
      this.runtimes.push(extra);
      extra.start().then(
        () => this._release(extra),
        error => {
          for (const waiter of this.waiters.splice(0)) waiter.reject(error);
        },
      );
    }
    return new Promise((resolve, reject) => this.waiters.push({resolve, reject}));
  }

  _release(runtime) {
    if (this.closed) return;
    // A queued request waiting for the primary runtime goes first.
    if (runtime.index === 0 && this.primaryWaiters.length) {
      this.primaryWaiters.shift().resolve(runtime);
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(runtime);
    else this.idle.push(runtime);
  }

  /** Runtime 0 for a queued request, once no pooled evaluation is using it. */
  _acquirePrimary() {
    if (this.closed) return Promise.reject(new OwbError('ENGINE_CLOSED', 'Engine is closed'));
    if (this.failure) return Promise.reject(this.failure);
    const at = this.idle.indexOf(this.runtimes[0]);
    if (at >= 0) {
      this.idle.splice(at, 1);
      return Promise.resolve(this.runtimes[0]);
    }
    return new Promise((resolve, reject) => this.primaryWaiters.push({resolve, reject}));
  }

  async _pooledMerit(runtime, payload, timeoutMs) {
    if (this.closed) throw new OwbError('ENGINE_CLOSED', 'Engine is closed');
    if (this.failure) throw this.failure;
    this.counters.requests++;
    this._checkSequential(payload);
    await runtime.start(); // process start-up never counts towards the timeout
    const started = performance.now();
    const run = runtime.request(payload, 'request');
    let result, timer;
    if (!timeoutMs) result = await run;
    else {
      const expiry = new Promise((_, reject) => {
        timer = setTimeout(() => {
          this.counters.timeouts++;
          const error = new OwbError(
            'TIMEOUT',
            `Request exceeded ${timeoutMs} ms; that worker was stopped and restarts on its next request.`,
            {retryable: true, hint: 'Use fewer rings or fields, or raise timeoutMs.'},
          );
          this.counters.restarts++;
          if (runtime.index === 0) this.prepared = undefined;
          runtime.stop(error);
          reject(error);
        }, timeoutMs);
      });
      try {
        result = await Promise.race([run, expiry]);
      } finally {
        clearTimeout(timer);
      }
    }
    this._annotateSequential(payload, result, started);
    result.timing.worker = runtime.index;
    return result;
  }

  /** Mode, option and structural checks shared by every sequential request. */
  _checkSequential(payload) {
    if (!payload.design) fail('INVALID_REQUEST', 'A design is required');
    const mode = designMode(payload.design);
    if (mode === 'MIXED') fail('UNSUPPORTED', 'Mixed sequential/non-sequential tracing is not supported');
    if (mode === 'NSC')
      fail('UNSUPPORTED', 'Spot merit evaluation applies to sequential designs; trace NSC designs instead.');
    payload.options = normalizeOptions(payload.design, payload.action, payload.options);
    const blockers = validateDesign(payload.design).filter(issue => issue.severity === 'error');
    if (blockers.length)
      fail('PHYSICS_REJECTED', blockers.map(issue => issue.message).join('\n'), {
        details: {issues: blockers},
      });
  }

  _annotateSequential(payload, result, started) {
    if (payload.action === 'trace')
      result.sampling = {
        method: 'hexapolar',
        deterministic: true,
        rings: payload.options.rings ?? 8,
        seedApplied: false,
        ...(payload.options.seed !== undefined ? {requestedSeed: payload.options.seed} : {}),
      };
    if (payload.action === 'merit')
      result.sampling = {
        method: payload.options.pupilSampling ?? 'hexapolar',
        deterministic: true,
        rings: payload.options.rings ?? 8,
        ...(payload.options.pupilSampling === 'gaussian' ? {arms: payload.options.arms ?? 12} : {}),
      };
    if (result && typeof result === 'object' && !Array.isArray(result))
      result.timing = {engineMs: performance.now() - started};
  }

  async _timed(payload, detail, timeoutMs) {
    if (!timeoutMs) return this._request(payload, detail);
    let timer, expire;
    const expiry = new Promise((_, reject) => {
      expire = reject;
    });
    expiry.catch(() => {});
    // The limit covers the calculation: _request arms it once the runtimes
    // it needs are running, so process start-up never counts (as for pooled
    // evaluations).
    const arm = () => {
      timer = setTimeout(() => {
        this.counters.timeouts++;
        const error = new OwbError(
          'TIMEOUT',
          `Request exceeded ${timeoutMs} ms; the numerical runtime was stopped and restarts on the next request.`,
          {retryable: true, hint: 'Use fewer rays/rings, or raise timeoutMs.'},
        );
        this._restart(error);
        expire(error);
      }, timeoutMs);
    };
    try {
      return await Promise.race([this._request(payload, detail, arm), expiry]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** ready: called once the runtimes this request needs are running (after validation). */
  async _request(payload, detail, ready) {
    if (this.closed) throw new OwbError('ENGINE_CLOSED', 'Engine is closed');
    if (this.failure) throw this.failure;
    this.counters.requests++;
    if (!payload.design && payload.action !== 'materials') fail('INVALID_REQUEST', 'A design is required');
    const mode = payload.design ? designMode(payload.design) : 'SEQ';
    if (mode === 'MIXED') fail('UNSUPPORTED', 'Mixed sequential/non-sequential tracing is not supported');
    const nsc = mode === 'NSC';
    if (nsc && ['merit', 'wavefront', 'mtf', 'transmission'].includes(payload.action))
      fail('UNSUPPORTED', `${payload.action} applies to sequential designs; trace NSC designs instead.`);
    if (payload.action === 'raman') {
      const {raman, ...trace} = prepareRaman(payload.design, payload.options);
      if (payload.paired) {
        raman.paired = true;
        raman.comparisonObject = payload.comparisonObject;
      }
      if (!this.ramanAvailable)
        fail(
          'ENGINE_UNAVAILABLE',
          'Raman simulation requires the current native addon. Run bash scripts/build-native-addon.sh in headless and restart Studio with native tracing enabled.',
        );
      return this._compiledTrace(trace, 'raman', ready, raman);
    }
    payload.options = normalizeOptions(payload.design, payload.action, payload.options);
    if (
      !nsc &&
      ['inspect', 'trace', 'diffraction', 'merit', 'wavefront', 'mtf', 'transmission'].includes(
        payload.action,
      )
    ) {
      const issues = validateDesign(payload.design);
      const blockers = issues.filter(issue => issue.severity === 'error');
      if (payload.action === 'inspect' && blockers.length)
        return {issues, executionEngine: 'structural-audit', valid: false};
      if (blockers.length)
        fail('PHYSICS_REJECTED', blockers.map(issue => issue.message).join('\n'), {
          details: {issues: blockers},
        });
    }
    if (nsc && payload.action === 'trace' && this.backend === 'compiled')
      return this._compiledTrace(payload, detail, ready);
    if (!nsc && (payload.action === 'merit' || payload.action === 'trace') && this.backend === 'compiled') {
      const nativeResult = await this._runNativeSequential(payload, {
        timeoutMs: ready ? 1 : undefined,
        ready,
        primary: true,
      });
      if (nativeResult !== undefined) return nativeResult;
    }
    await this._startPython();
    ready?.();
    const started = performance.now();
    const result = await this._pythonRequest(payload, 'request');
    if (!nsc) this._annotateSequential(payload, result, started);
    else if (result && typeof result === 'object' && !Array.isArray(result))
      result.timing = {engineMs: performance.now() - started};
    return result;
  }

  async _compiledTrace(payload, detail, ready, liveOptions) {
    const started = performance.now();
    await this._startCompiled();
    let armed = false;
    const armReady = () => {
      if (!armed) {
        armed = true;
        ready?.();
      }
    };
    const ensurePython = async () => {
      await this._startPython();
      armReady();
    };
    let booted = performance.now();
    const optionKey = optionsKey(payload.options),
      designHash = createHash('sha256').update(JSON.stringify(payload.design)).digest('hex');
    const key = optionKey + '\0' + designHash;
    const baseKey = baseOptionsKey(payload.options) + '\0' + designHash;
    let scene,
      patch,
      patchAudit,
      sources,
      preparation = 'reused',
      fallback;
    const prior = this.prepared;
    // What the worker will hold afterwards: per-source seed offsets and counts,
    // and whether the Python placement cache describes the same scene.
    let base = prior?.base,
      pythonSynced = prior?.pythonSynced ?? false,
      pythonBacked = prior?.pythonBacked ?? false,
      pythonOptions = prior?.pythonOptions,
      basePayload = prior?.basePayload;
    if (prior?.key !== key) {
      if (prior?.baseKey === baseKey && prior.base) {
        // Same scene, other seed or ray counts: re-seed the prepared sources.
        sources = sourceUpdate(prior.base, payload.options);
        preparation = 'source-update';
      } else {
        // The Python placement cache describes the scene of the last Python
        // preparation; a failed preparation clears this.prepared first. Its
        // patch moves geometry only, so it is requested with the options that
        // scene was prepared with; the sources are then set for this request.
        // A patch is cheaper than a cached scene and keeps Python in step.
        if (
          this.placementUpdates &&
          prior?.pythonSynced &&
          baseOptionsKey(pythonOptions) === baseOptionsKey(payload.options)
        ) {
          const beamEnabled = !!payload.options?.beam?.enabled;
          const fastAttempt = tryFastPlacementPatch(
            this.fastPlacementCache,
            {...payload, options: pythonOptions},
            {beamEnabled, detail},
          );
          if (fastAttempt.status === 'patched') {
            patch = fastAttempt.patchJson;
            patchAudit = fastAttempt.audit;
            preparation = 'translation-patch';
            const wanted = sourceUpdate(base, payload.options);
            if (JSON.stringify(wanted) !== prior.sourceState) sources = wanted;
          } else if (fastAttempt.status === 'incompatible') {
            fallback = fastAttempt.reason;
            this.counters.placementFallbacks++;
          } else {
            await ensurePython();
            booted = performance.now();
            if (!pythonBacked && basePayload) {
              // Seed Python's placement cache from the disk-cached baseline once on demand.
              await this._pythonRequest(basePayload, 'prepare');
              pythonBacked = true;
            }
            const reply = await this._pythonRequest({...payload, options: pythonOptions}, 'placement');
            try {
              if (reply.patch) {
                patch = nativePlacementJson(reply.patch);
                patchAudit = reply.patch.audit;
                preparation = 'translation-patch';
                const wanted = sourceUpdate(base, payload.options);
                if (JSON.stringify(wanted) !== prior.sourceState) sources = wanted;
              }
            } catch (error) {
              patch = undefined;
              reply.reason = 'Placement update rejected: ' + error.message;
            }
            if (!patch) {
              fallback = reply.reason ?? 'Placement update unavailable.';
              this.counters.placementFallbacks++;
            }
          }
        }
        const cached = patch ? undefined : this.sceneCache.get(baseKey);
        if (cached) {
          // A scene prepared earlier for this design and source set: skip Python.
          this.sceneCache.delete(baseKey);
          this.sceneCache.set(baseKey, cached);
          scene = reseedScene(cached, payload.options);
          base = cached;
          pythonSynced = false;
          pythonBacked = false;
          basePayload = undefined;
          preparation = 'cached-scene';
        } else if (!patch) {
          this.prepared = undefined;
          this.fastPlacementCache = undefined;
          const diskCached = readDiskSceneCache(baseKey);
          if (diskCached) {
            scene = reseedScene(diskCached, payload.options);
            base = diskCached;
            this.fastPlacementCache = buildFastPlacementCache(payload, scene);
            preparation = 'full';
            pythonSynced = true;
            pythonBacked = false;
            pythonOptions = payload.options;
            basePayload = payload;
            this.sceneCache.set(baseKey, base);
            while (this.sceneCache.size > SCENE_CACHE_SIZE)
              this.sceneCache.delete(this.sceneCache.keys().next().value);
          } else {
            await ensurePython();
            booted = performance.now();
            scene = await this._pythonRequest(payload, 'prepare');
            this.fastPlacementCache = buildFastPlacementCache(payload, scene);
            preparation = 'full';
            pythonSynced = true;
            pythonBacked = true;
            pythonOptions = payload.options;
            basePayload = payload;
            const seed = payload.options?.seed ?? DEFAULT_SEED;
            base = {
              scene,
              sources: scene.sources.map(src => ({
                object: src.object,
                offset: src.seed - seed,
                count: src.count,
              })),
            };
            writeDiskSceneCache(baseKey, base);
            this.sceneCache.set(baseKey, base);
            while (this.sceneCache.size > SCENE_CACHE_SIZE)
              this.sceneCache.delete(this.sceneCache.keys().next().value);
          }
        }
      }
    }
    armReady();
    const generation = this.counters.restarts;
    const pythonDone = performance.now();
    this.prepared = undefined;
    const beamEnabled = !!payload.options?.beam?.enabled;
    const wantedSourceState = JSON.stringify(sourceUpdate(base, payload.options));
    const reply = this.nativeCompiled
      ? await this._nativeCompiledTrace({
          baseKey,
          scene,
          patch,
          patchAudit,
          sources,
          sourceUpdateAll: sourceUpdate(base, payload.options),
          wantedSourceState,
          beamEnabled,
          detail,
          liveOptions,
        })
      : await this._call(this.compiled, {scene, patch, patchAudit, sources, beamEnabled, detail}, true);
    if (this.closed || generation !== this.counters.restarts)
      throw new OwbError('ENGINE_CLOSED', 'Trace cancelled.');
    // sourceState: the seeds and counts the worker's scene now holds.
    this.prepared = {
      key,
      baseKey,
      base,
      pythonSynced,
      pythonBacked,
      pythonOptions,
      basePayload,
      sourceState: wantedSourceState,
    };
    this.counters.preparations[
      {
        'translation-patch': 'translationPatch',
        'source-update': 'sourceUpdate',
        'cached-scene': 'cachedScene',
      }[preparation] ?? preparation
    ]++;
    const result = reply.result;
    const stopped = result.metrics?.unresolvedRays ?? 0;
    if (stopped > 0) {
      const share =
        result.metrics.inputPower > 0 ? result.metrics.unresolvedPower / result.metrics.inputPower : 0;
      result.warnings = [
        ...(result.warnings ?? []),
        `${stopped} ray${stopped === 1 ? '' : 's'} (${(100 * share).toPrecision(2)}% of the input power) stopped at an interaction the engine could not resolve; the trace continued without them. Their power is metrics.unresolvedPower; "unresolved" lists the first events with position and reason.`,
      ];
    }
    result.preparation = preparation;
    result.timing = {
      bootMs: booted - started,
      pythonMs: pythonDone - booted,
      compiledPrepareMs: reply.workerTiming.prepareMs,
      compiledTraceMs: reply.workerTiming.traceMs,
      nativePhysicalMs: reply.workerTiming.nativePhysicalMs,
      resultMs: reply.workerTiming.resultMs,
      engineMs: performance.now() - started,
      ...(fallback ? {placementFallback: fallback} : {}),
    };
    return result;
  }

  get ramanAvailable() {
    return this.backend === 'compiled' && Boolean(getNativeAddon()?.nscRaman);
  }

  status() {
    return {
      ramanAvailable: this.ramanAvailable,
      backend: this.backend,
      threads: this.threads,
      closed: this.closed,
      python: {
        executable: this.python,
        running: this.runtimes[0].alive,
        version: this.pythonVersion ?? null,
        workers: {configured: this.pythonWorkers, running: this.runtimes.filter(r => r.alive).length},
      },
      compiled: {running: Boolean(this.compiled || this.nativeCompiled)},
      preparedScene: Boolean(this.prepared),
      placementUpdates: this.placementUpdates,
      timeoutMs: this.timeoutMs ?? null,
      counters: structuredClone(this.counters),
      failure: this.failure ? {code: this.failure.code, message: this.failure.message} : null,
    };
  }

  /** Start the runtimes ahead of the first calculation. */
  async warmup({compiled = this.backend === 'compiled', workers = false} = {}) {
    const extra = [];
    if (workers)
      while (this.runtimes.length < this.pythonWorkers) {
        const runtime = new PythonRuntime(this, this.runtimes.length);
        this.runtimes.push(runtime);
        extra.push(runtime);
      }
    await Promise.all([
      this._startPython(),
      ...extra.map(r => r.start().then(() => this._release(r))),
      ...(compiled ? [this._startCompiled()] : []),
    ]);
    return this.status();
  }

  /** The primary Python process (kept for diagnostics and tests). */
  get process() {
    return this.runtimes[0].child;
  }

  _receive(message) {
    const callback = this.pending.get(message.id);
    if (!callback) return;
    this.pending.delete(message.id);
    if (message.error) callback.reject(engineError(message));
    else callback.resolve(callback.whole ? message : message.result);
  }

  _rejectPending(error) {
    for (const callback of this.pending.values()) callback.reject(error);
    this.pending.clear();
    for (const runtime of this.runtimes) runtime.rejectPending(error);
    if (this.closed || this.failure)
      for (const waiter of [...this.waiters.splice(0), ...this.primaryWaiters.splice(0)])
        waiter.reject(error);
  }

  /** Permanent failure: the runtime cannot be used (for example missing Python). */
  _fail(error) {
    this.failure = error;
    this._rejectPending(error);
    this.prepared = undefined;
  }

  /** A queued request exceeded its time limit, or the compiled worker died:
   * stop what that request was using (the compiled worker, and the primary
   * Python process if the queue holds it); the next request starts them
   * again. Pool workers, and a primary process that is running someone
   * else's pooled evaluation, are left alone. */
  _restart(error) {
    this.counters.restarts++;
    for (const callback of this.pending.values()) callback.reject(error);
    this.pending.clear();
    for (const waiter of this.primaryWaiters.splice(0)) waiter.reject(error);
    this.prepared = undefined;
    this.fastPlacementCache = undefined;
    if (this.queueHoldsPrimary) this.runtimes[0].stop(error);
    if (this._nativePrimaryCancel) {
      try {
        this._nativePrimaryCancel();
      } catch {
        /* ignore */
      }
      this._nativePrimaryCancel = null;
    }
    this._destroyAllNativeHandles();
    this.nativeCompiled = false;
    this.nativeAudit = undefined;
    this.nativeHasGrin = false;
    const worker = this.compiled;
    this.compiled = undefined;
    this.compiledReady = undefined;
    if (worker) {
      worker.owbIntentional = true;
      worker.terminate().catch(() => {});
    }
  }

  _destroyAllNativeHandles() {
    const addon = getNativeAddon();
    const seen = new Set();
    if (this._nscHandles) {
      for (const entry of this._nscHandles.values()) {
        if (entry?.handle && !seen.has(entry.handle)) {
          seen.add(entry.handle);
          try {
            addon?.nscCancel(entry.handle);
            addon?.nscDestroy(entry.handle);
          } catch {
            /* best effort cleanup */
          }
        }
      }
      this._nscHandles.clear();
    }
    if (this.nativeHandle && !seen.has(this.nativeHandle)) {
      try {
        addon?.nscCancel(this.nativeHandle);
        addon?.nscDestroy(this.nativeHandle);
      } catch {
        /* best effort cleanup */
      }
    }
    this.nativeHandle = 0;
    this._nscActiveKey = undefined;
  }

  async _nativeCompiledTrace({
    baseKey,
    scene,
    patch,
    patchAudit,
    sources,
    sourceUpdateAll,
    wantedSourceState,
    beamEnabled,
    detail,
    liveOptions,
  }) {
    const addon = getNativeAddon();
    const started = performance.now();
    // A timed-out job may settle after the next job acquired a new handle.
    // Never let its late completion publish or destroy that replacement.
    const generation = this.counters.restarts;
    try {
      if (scene) {
        const existing = baseKey ? this._nscHandles.get(baseKey) : undefined;
        if (existing) {
          // LRU hit: switch directly to the live native handle (0 ms, preserves PreparedPhysics + GlassGrid)!
          this._nscHandles.delete(baseKey);
          this._nscHandles.set(baseKey, existing);
          this.nativeHandle = existing.handle;
          this._nscActiveKey = baseKey;
          this.nativeAudit = existing.audit;
          this.nativeHasGrin = existing.hasGrin;
          if (wantedSourceState && existing.sourceState !== wantedSourceState && sourceUpdateAll) {
            addon.nscUpdateSources(this.nativeHandle, JSON.stringify({sources: sourceUpdateAll}));
            existing.sourceState = wantedSourceState;
          }
        } else {
          let handle = 0;
          if (this._nscHandles.size >= SCENE_CACHE_SIZE) {
            const oldestKey = this._nscHandles.keys().next().value;
            const evicted = this._nscHandles.get(oldestKey);
            this._nscHandles.delete(oldestKey);
            if (evicted?.handle) {
              if (addon.nscReload) {
                addon.nscReload(evicted.handle, JSON.stringify(scene));
                handle = evicted.handle;
              } else {
                addon.nscDestroy(evicted.handle);
              }
            }
          }
          if (!handle) handle = addon.nscCreate(JSON.stringify(scene), this.threads);
          const hasGrin = (scene.solids ?? []).some(s => s.kind === 'Grin9');
          const entry = {handle, audit: scene.audit, hasGrin, sourceState: wantedSourceState};
          if (baseKey) this._nscHandles.set(baseKey, entry);
          this.nativeHandle = handle;
          this._nscActiveKey = baseKey;
          this.nativeAudit = scene.audit;
          this.nativeHasGrin = hasGrin;
        }
      } else if (patch) {
        const prevKey = this._nscActiveKey;
        const activeEntry = prevKey ? this._nscHandles.get(prevKey) : undefined;
        addon.nscUpdatePlacements(this.nativeHandle, patch);
        this.nativeAudit = patchAudit;
        if (activeEntry && baseKey && baseKey !== prevKey) {
          this._nscHandles.delete(prevKey);
          const displaced = this._nscHandles.get(baseKey);
          if (displaced && displaced.handle !== activeEntry.handle) {
            try {
              addon.nscDestroy(displaced.handle);
            } catch {
              /* ignore */
            }
          }
          activeEntry.audit = patchAudit;
          this._nscHandles.set(baseKey, activeEntry);
          this._nscActiveKey = baseKey;
        } else if (activeEntry) {
          activeEntry.audit = patchAudit;
        }
        if (sources) {
          addon.nscUpdateSources(this.nativeHandle, JSON.stringify({sources}));
          if (activeEntry) activeEntry.sourceState = wantedSourceState;
        }
      } else if (sources) {
        addon.nscUpdateSources(this.nativeHandle, JSON.stringify({sources}));
        const activeEntry = this._nscActiveKey ? this._nscHandles.get(this._nscActiveKey) : undefined;
        if (activeEntry) activeEntry.sourceState = wantedSourceState;
      }
      const prepared = performance.now();
      let raw;
      let result;
      if (detail === 'raman') {
        const data = await addon.nscRaman(this.nativeHandle, JSON.stringify(liveOptions));
        const traced = performance.now();
        const result = reportRaman(
          typeof data === 'string' ? JSON.parse(data) : data,
          liveOptions,
          this.nativeAudit?.warnings ?? [],
        );
        return {
          result,
          workerTiming: {
            prepareMs: prepared - started,
            traceMs: traced - prepared,
            resultMs: performance.now() - traced,
            nativePhysicalMs: result.physicalMs,
          },
        };
      }
      if (detail === 'live' && addon.nscTraceLive) {
        raw = await addon.nscTraceLive(
          this.nativeHandle,
          liveOptions?.wantDetector ?? true,
          liveOptions?.rays === false ? 0 : (liveOptions?.maxPathRays ?? 120),
          liveOptions?.maxGridSize ?? 128,
        );
        const traced = performance.now();
        result = {
          metrics: raw.metrics,
          rays: raw.rays,
          detectors: raw.detectors,
          unresolved: raw.unresolved,
          warnings: this.nativeAudit?.warnings ?? [],
          audit: this.nativeAudit,
          elapsedMs: raw.elapsedMs,
        };
        return {
          result,
          workerTiming: {
            prepareMs: prepared - started,
            traceMs: traced - prepared,
            resultMs: performance.now() - traced,
            nativePhysicalMs: raw.physicalMs ?? null,
          },
        };
      }
      raw = await addon.nscTrace(this.nativeHandle, beamEnabled, detail === 'full');
      const traced = performance.now();
      if (detail === 'full') {
        const metadata = JSON.parse(raw.metadataJson);
        metadata.totalMs = traced - prepared;
        result = frameForJSON(materializeFrame({metadata, buffers: raw.buffers}, this.nativeAudit));
        result.executionEngine = 'compiled-wasm';
        result.audit = this.nativeAudit;
      } else {
        result = summarizeResult({
          executionEngine: 'compiled-wasm',
          metrics: raw.metrics,
          detectors: raw.detectors,
          warnings: this.nativeAudit?.warnings ?? [],
          elapsedMs: raw.elapsedMs,
          method: this.nativeHasGrin ? NSC_TRACE_METHOD + NSC_GRIN_METHOD_SUFFIX : NSC_TRACE_METHOD,
          unresolved: raw.unresolved,
        });
      }
      return {
        result,
        workerTiming: {
          prepareMs: prepared - started,
          traceMs: traced - prepared,
          resultMs: performance.now() - traced,
          nativePhysicalMs: raw.physicalMs ?? null,
        },
      };
    } catch (error) {
      if (this.nativeHandle && generation === this.counters.restarts) {
        if (this._nscActiveKey) this._nscHandles.delete(this._nscActiveKey);
        try {
          addon.nscDestroy(this.nativeHandle);
        } catch {
          /* ignore */
        }
        this.nativeHandle = 0;
        this._nscActiveKey = undefined;
      }
      throw engineError({error: error.message, code: 'PHYSICS_REJECTED'});
    }
  }

  _call(target, message, whole = false) {
    if (this.closed) return Promise.reject(new OwbError('ENGINE_CLOSED', 'Engine is closed'));
    if (!target)
      return Promise.reject(
        new OwbError('ENGINE_CRASHED', 'The numerical runtime is not running.', {retryable: true}),
      );
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {resolve, reject, whole});
      try {
        target.postMessage({id, ...message});
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  /** One request on the primary Python process, for the request queue. */
  async _pythonRequest(payload, operation) {
    const runtime = await this._acquirePrimary();
    this.queueHoldsPrimary = true;
    try {
      return await runtime.request(payload, operation);
    } finally {
      this.queueHoldsPrimary = false;
      this._release(runtime);
    }
  }

  _startPython() {
    return this.runtimes[0].start();
  }

  _startCompiled() {
    if (this.closed) return Promise.reject(new OwbError('ENGINE_CLOSED', 'Engine is closed'));
    if (this.failure) return Promise.reject(this.failure);
    if (this.compiledReady) return this.compiledReady;
    this.counters.compiledStarts++;
    const addon = getNativeAddon();
    if (addon) {
      this.nativeCompiled = true;
      this.compiledReady = Promise.resolve();
      return this.compiledReady;
    }
    const ready = new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./compiled-worker.mjs', import.meta.url), {
        workerData: {opticalWorkbenchCompiled: true, threads: this.threads},
        execArgv: [],
      });
      this.compiled = worker;
      worker.on('message', message => {
        if (message.type === 'ready') resolve();
        else if (message.type === 'fatal') {
          const error = new OwbError(
            'ENGINE_UNAVAILABLE',
            'Compiled engine could not start: ' + message.error,
          );
          reject(error);
          this._fail(error);
        } else this._receive(message);
      });
      worker.on('error', error => {
        if (worker.owbIntentional || this.closed) return;
        const reason = new OwbError('ENGINE_CRASHED', 'Compiled engine failed: ' + error.message, {
          retryable: true,
        });
        reject(reason);
        if (this.compiled === worker) this._restart(reason);
      });
      worker.on('exit', code => {
        if (worker.owbIntentional || this.closed) {
          reject(new OwbError('ENGINE_CLOSED', 'Compiled engine stopped'));
          return;
        }
        const reason = new OwbError('ENGINE_CRASHED', `Compiled engine exited (${code})`, {retryable: true});
        reject(reason);
        if (this.compiled === worker) this._restart(reason);
      });
    });
    this.compiledReady = ready;
    ready.catch(() => {});
    return ready;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this._nativePrimaryCancel) {
      try {
        this._nativePrimaryCancel();
      } catch {
        /* ignore */
      }
      this._nativePrimaryCancel = null;
    }
    for (const cancel of this._nativePooledCancels) {
      try {
        cancel();
      } catch {
        /* ignore */
      }
    }
    this._nativePooledCancels.clear();
    this._rejectPending(new OwbError('ENGINE_CLOSED', 'Engine is closed'));
    this.prepared = undefined;
    this.fastPlacementCache = undefined;
    this._destroyAllNativeHandles();
    this.nativeCompiled = false;
    const waits = [];
    if (this.compiled) {
      this.compiled.owbIntentional = true;
      waits.push(this.compiled.terminate());
    }
    for (const runtime of this.runtimes) {
      const child = runtime.child;
      if (child && child.exitCode === null && child.signalCode === null) {
        child.owbIntentional = true;
        waits.push(
          new Promise(resolve => {
            child.once('exit', resolve);
            child.kill();
          }),
        );
      }
      runtime.lines?.close();
    }
    await Promise.allSettled(waits);
  }
}
