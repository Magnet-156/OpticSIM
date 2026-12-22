/** Dedicated-worker driver. No optical values are reduced to Float32. */
export class CompiledTracer {
  constructor(module) {
    this.module = module;
    this.handle = 0;
  }
  static async start({
    moduleURL = new URL('./compiled/optical-compiled.mjs', import.meta.url),
    ...options
  } = {}) {
    if (typeof document !== 'undefined')
      throw new Error('The compiled optical engine must run in a dedicated worker.');
    const {default: factory} = await import(moduleURL.href ?? moduleURL);
    return new CompiledTracer(await factory(options));
  }
  prepare(preparedScene, {threads = 10} = {}) {
    if (!Number.isInteger(threads) || threads < 1 || threads > 10)
      throw new Error('Compiled tracing requires between 1 and 10 worker threads.');
    const m = this.module;
    this.dispose();
    const text = typeof preparedScene === 'string' ? preparedScene : JSON.stringify(preparedScene);
    const length = m.lengthBytesUTF8(text),
      pointer = m._malloc(length + 1);
    if (!pointer) throw new Error('Unable to allocate the prepared optical scene.');
    try {
      m.stringToUTF8(text, pointer, length + 1);
      this.handle = m._ow_create(pointer, length, threads);
      if (!this.handle)
        throw new Error(m.UTF8ToString(m._ow_error(0)) || 'Compiled scene preparation failed.');
    } finally {
      m._free(pointer);
    }
  }
  setActiveThreads(threads) {
    if (!this.handle) throw new Error('Prepare an audited optical scene before selecting active threads.');
    if (!Number.isInteger(threads) || threads < 1 || threads > 10)
      throw new Error('Active tracing requires between 1 and 10 worker threads.');
    const m = this.module;
    if (!m._ow_set_active_threads(this.handle, threads))
      throw new Error(m.UTF8ToString(m._ow_error(this.handle)) || 'Active thread selection failed.');
  }
  updatePlacements(patch) {
    if (!this.handle) throw new Error('Prepare an audited optical scene before moving components.');
    const m = this.module,
      text = typeof patch === 'string' ? patch : JSON.stringify(patch);
    const length = m.lengthBytesUTF8(text),
      pointer = m._malloc(length + 1);
    if (!pointer) throw new Error('Unable to allocate the placement update.');
    try {
      m.stringToUTF8(text, pointer, length + 1);
      if (!m._ow_update_placements(this.handle, pointer, length))
        throw new Error(
          m.UTF8ToString(m._ow_error(this.handle)) || 'Component movement could not be applied.',
        );
    } finally {
      m._free(pointer);
    }
  }
  /** Re-seed or re-count the prepared sources (same sources, same order):
   * {sources: [{object, count, seed}]}. No scene rebuild. */
  updateSources(update) {
    if (!this.handle) throw new Error('Prepare an audited optical scene before changing its sources.');
    const m = this.module,
      text = typeof update === 'string' ? update : JSON.stringify(update);
    const length = m.lengthBytesUTF8(text),
      pointer = m._malloc(length + 1);
    if (!pointer) throw new Error('Unable to allocate the source update.');
    try {
      m.stringToUTF8(text, pointer, length + 1);
      if (!m._ow_update_sources(this.handle, pointer, length))
        throw new Error(m.UTF8ToString(m._ow_error(this.handle)) || 'Source update could not be applied.');
    } finally {
      m._free(pointer);
    }
  }
  setClaimChunk(chunkSize) {
    if (!this.handle)
      throw new Error('Prepare an audited optical scene before selecting the ray claim size.');
    if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > 1024)
      throw new Error('Ray claim size must be between 1 and 1024.');
    const m = this.module;
    if (!m._ow_set_claim_chunk(this.handle, chunkSize))
      throw new Error(m.UTF8ToString(m._ow_error(this.handle)) || 'Ray claim size selection failed.');
  }
  trace({beamEnabled = true, threads, chunkSize, onProgress} = {}) {
    if (!this.handle) throw new Error('Prepare an audited optical scene before tracing.');
    if (threads !== undefined) this.setActiveThreads(threads);
    if (chunkSize !== undefined) this.setClaimChunk(chunkSize);
    const started = performance.now(),
      m = this.module;
    m.owTraceProgress = onProgress
      ? (phase, completed, total) =>
          onProgress({phase: phase === 0 ? 'tracing' : 'finalizing', completed, total, unit: 'rays'})
      : undefined;
    try {
      if (!m._ow_trace(this.handle, beamEnabled ? 1 : 0, onProgress ? 1 : 0))
        throw new Error(m.UTF8ToString(m._ow_error(this.handle)) || 'Compiled ray tracing failed.');
    } finally {
      m.owTraceProgress = undefined;
    }
    const nativeCompleted = performance.now();
    const metadata = JSON.parse(
      m.UTF8ToString(m._ow_metadata(this.handle), m._ow_metadata_size(this.handle)),
    );
    const buffers = [];
    for (let i = 0; i < m._ow_buffer_count(this.handle); i++) {
      const length = m._ow_buffer_length(this.handle, i),
        pointer = m._ow_buffer_data(this.handle, i);
      if (length && (!pointer || pointer % 8)) throw new Error('Invalid compiled output buffer.');
      // Copy once before the next trace can modify WASM memory. The resulting
      // independent ArrayBuffers can be transferred, without structured cloning.
      buffers.push(m.HEAPF64.slice(pointer / 8, pointer / 8 + length));
    }
    metadata.phaseMs.nativeAndPacking = nativeCompleted - started;
    metadata.phaseMs.outputCopy = performance.now() - nativeCompleted;
    metadata.totalMs = performance.now() - started;
    return {metadata, buffers};
  }
  dispose() {
    if (this.handle) {
      this.module._ow_destroy(this.handle);
      this.handle = 0;
    }
  }
}
