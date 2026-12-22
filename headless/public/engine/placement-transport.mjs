/** Convert one newly returned Python placement dict to plain JavaScript.
 * Keeps the former json.dumps(allow_nan=False) value/finite contract, without
 * encoding and reparsing the large audit geometry on every movement.
 */
export function readPlacement(runtime, expression) {
  const proxy = runtime.runPython(expression);
  // Python None is returned directly as undefined, not as a PyProxy.
  if (proxy === undefined || proxy === null) return null;
  if (typeof proxy?.toJs !== 'function' || typeof proxy?.destroy !== 'function') {
    if (typeof proxy?.destroy === 'function') proxy.destroy();
    throw new Error('Expected a Python placement dictionary.');
  }
  try {
    const patch = proxy.toJs({dict_converter: Object.fromEntries, create_pyproxies: false});
    const normalized = normalizeFiniteJson(patch);
    if (!normalized || Array.isArray(normalized) || normalized.kind !== 'translation-v1') {
      throw new Error('Unexpected placement update.');
    }
    return normalized;
  } finally {
    proxy.destroy();
  }
}

export function normalizeFiniteJson(value) {
  // Pyodide converts nested None to undefined; JSON converts it to null.
  if (value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Nonfinite optical value.');
    return value;
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = normalizeFiniteJson(value[i]);
    return value;
  }
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    for (const key of Object.keys(value)) value[key] = normalizeFiniteJson(value[key]);
    return value;
  }
  throw new Error('Unsupported optical transport value.');
}

/** Only geometry placement fields enter native update JSON. Audit stays in JS.
 * Encode -0 as -0.0, since ordinary JSON.stringify erases its sign and some
 * JSON parsers interpret a bare -0 token as an integer rather than float64.
 */
export function nativePlacementJson(patch) {
  const number = value => {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Nonfinite placement value.');
    return Object.is(value, -0) ? '-0.0' : JSON.stringify(value);
  };
  const integer = value => {
    if (!Number.isSafeInteger(value)) throw new Error('Invalid placement identity.');
    return number(value);
  };
  const rows = key => {
    if (!Array.isArray(patch[key])) throw new Error('Missing placement rows.');
    return `[${patch[key]
      .map(row => {
        if (!Array.isArray(row.origin) || row.origin.length !== 3)
          throw new Error('Invalid placement origin.');
        return `{"id":${integer(row.id)},"origin":[${row.origin.map(number).join(',')}]}`;
      })
      .join(',')}]`;
  };
  if (patch.kind !== 'translation-v1') throw new Error('Unexpected placement update.');
  if (!Array.isArray(patch.beam.planes) || patch.beam.planes.length !== 3)
    throw new Error('Invalid beam plane families.');
  return `{"kind":"translation-v1","primitives":${rows('primitives')},"solids":${rows('solids')},"sources":${rows('sources')},"detectors":${rows('detectors')},"beam":{"axis":${integer(patch.beam.axis)},"planes":[${patch.beam.planes.map(axis => `[${axis.map(number).join(',')}]`).join(',')}]}}`;
}
