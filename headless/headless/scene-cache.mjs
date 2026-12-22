// Keys and re-seeding for prepared NSC scenes: which trace options a compiled
// preparation depends on, and the source seeds and ray counts that let a
// prepared scene be reused under other options. The engine holds the cache.

/** Everything in a compiled preparation except the per-run beam switch. The
 * exported scene always contains the beam planes (same rule as the website). */
export function optionsKey(options) {
  const beam = options?.beam;
  return JSON.stringify(options, function (name, value) {
    return this === beam && name === 'enabled' && typeof value === 'boolean' ? undefined : value;
  });
}

// Prepared scenes are reused across seeds and ray counts. The base key is
// everything except the seed and the per-source ray counts; the active set of
// sources stays part of it, because only active sources are in the scene.
export const DEFAULT_SEED = 42; // the Python exporter's default (nsc-export.py)
export function baseOptionsKey(options) {
  const {seed: _, ...rest} = options ?? {};
  if (Array.isArray(rest.sources))
    rest.sources = rest.sources
      .filter(s => s?.rays > 0)
      .map(s => s.object)
      .sort((a, b) => a - b);
  return optionsKey(rest);
}
// Seeds and counts for a prepared scene's sources under new options. A source's
// seed is the trace seed plus a fixed per-source offset (nsc_source_trace_seed),
// so offsets are recovered from the scene it was prepared with.
export function sourceUpdate(base, options) {
  const seed = options?.seed ?? DEFAULT_SEED,
    multiplier = options?.multiplier ?? 1;
  const rays = Array.isArray(options?.sources) ? new Map(options.sources.map(s => [s.object, s.rays])) : null;
  return base.sources.map(src => ({
    object: src.object,
    seed: src.offset + seed,
    count: rays ? rays.get(src.object) * multiplier : src.count,
  }));
}
export function reseedScene(entry, options) {
  const update = sourceUpdate(entry, options);
  return {
    ...entry.scene,
    options,
    sources: entry.scene.sources.map((source, i) => ({
      ...source,
      seed: update[i].seed,
      count: update[i].count,
    })),
  };
}
export const SCENE_CACHE_SIZE = 4;
