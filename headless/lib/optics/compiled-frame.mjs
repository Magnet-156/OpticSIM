const traceMethod =
  'Independent incoherent detector ray trace with polarization coherency transport, exact analytic supported surfaces, contacting/nested media, passive isotropic coating films/tables or explicitly enabled sampled coating responses, and Beer-Lambert glass absorption. Interfaces use a weak bulk-absorption approximation. Sobol source samples are not claimed to match external ray-by-ray identities. Transmissive detectors may measure the same ray more than once.';
const beamMethod =
  'Power-weighted geometric RMS on fixed global planes. pathRows includes all finite segments ending at an optic or detector; rows also includes free propagation after the last intersection for rays escaping the scene. No display-ray or power-threshold selection. Source and propagation sign remain separate. Repeat visits contribute again. Leg rows separately partition finite crossings by actual reflection history (cylindrical side guiding stays in its leg); each full population uses its dominant global axis chosen by power-distance direction-squared integral. Each leg uses fixed global section planes; no optical route or power cutoff is omitted. Surface planes use incident-side power. Parallel rays do not cross. Oblique footprints are not transverse beam widths; diffraction is not included.';
const transverseAxes = axis => (axis === 0 ? [1, 2] : axis === 1 ? [0, 2] : [0, 1]);
function planeRows(descriptor, buffers, isLeg) {
  const packed = buffers[descriptor.buffer],
    rows = new Array(descriptor.rows);
  for (let index = 0; index < rows.length; index++) {
    const o = index * 13,
      xx = packed[o + 10],
      xy = packed[o + 11],
      yy = packed[o + 12];
    const sigma = [Math.sqrt(Math.max(xx, 0)), Math.sqrt(Math.max(yy, 0))];
    const row = {
      source: packed[o],
      direction: packed[o + 3],
      position: packed[o + 4],
      crossings: packed[o + 5],
      power: packed[o + 6],
      weightEffectiveCrossings: packed[o + 7],
      centroid: [packed[o + 8], packed[o + 9]],
      covariance: [
        [xx, xy],
        [xy, yy],
      ],
      sigma,
      diameter4Sigma: sigma.map(s => 4 * s),
      rmsRadius: Math.sqrt(xx + yy),
    };
    if (isLeg)
      Object.assign(row, {
        leg: packed[o + 1],
        axis: packed[o + 2],
        transverseAxes: transverseAxes(packed[o + 2]),
      });
    rows[index] = row;
  }
  return rows;
}
function faceRows(descriptor, buffers, names) {
  const packed = buffers[descriptor.buffer],
    rows = new Array(descriptor.rows);
  for (let index = 0; index < rows.length; index++) {
    const o = index * 25,
      xx = packed[o + 13],
      xy = packed[o + 14],
      xz = packed[o + 15],
      yy = packed[o + 16],
      yz = packed[o + 17],
      zz = packed[o + 18];
    const sigma = [xx, yy, zz].map(v => Math.sqrt(Math.max(v, 0)));
    rows[index] = {
      source: packed[o],
      parent: packed[o + 1],
      leg: packed[o + 2],
      side: packed[o + 3] ? 'start' : 'end',
      axis: packed[o + 4],
      direction: packed[o + 5],
      surface: names[packed[o + 6]],
      crossings: packed[o + 7],
      power: packed[o + 8],
      weightEffectiveCrossings: packed[o + 9],
      centroid: Array.from(packed.subarray(o + 10, o + 13)),
      covariance: [
        [xx, xy, xz],
        [xy, yy, yz],
        [xz, yz, zz],
      ],
      sigma,
      diameter4Sigma: sigma.map(s => 4 * s),
      rmsRadius: Math.sqrt(xx + yy + zz),
      low: Array.from(packed.subarray(o + 19, o + 22)),
      high: Array.from(packed.subarray(o + 22, o + 25)),
    };
  }
  return rows;
}

/** Compatibility adapter; packed physical data is always complete.
 * `lazy` delays only JS view-object allocation until that viewer is accessed.
 * Eager remains the default so full-output benchmarks retain their scope.
 * Detector rows remain independent-frame Float64 buffer views. JSON export
 * explicitly serializes those rows as ordinary numeric arrays via toJSON().
 */
export function materializeFrame({metadata: m, buffers}, audit = {}, {lazy = false} = {}) {
  const makeSources = () => {
    if (!m.grin) return m.sources;
    const sources = m.sources.map(source => ({
      ...source,
      gradientSegments: [],
      finiteOpticalPaths: {},
      opticalPathUnit: 'mm',
    }));
    const bySource = new Map(sources.map(source => [source.object, source]));
    const segments = buffers[m.grin.segments.buffer];
    for (let i = 0; i < m.grin.segments.rows; i++) {
      const o = i * 8,
        source = bySource.get(segments[o]);
      if (!source) throw new Error('Gradient segment has an unknown source.');
      source.gradientSegments.push({
        rayId: segments[o + 1],
        bounce: segments[o + 2],
        object: segments[o + 3],
        arcLength: segments[o + 4],
        opticalPath: segments[o + 5],
        momentumError: segments[o + 6],
        transportError: segments[o + 7],
      });
    }
    const paths = buffers[m.grin.opticalPaths.buffer];
    for (let i = 0; i < m.grin.opticalPaths.rows; i++) {
      const o = i * 3,
        source = bySource.get(paths[o]);
      if (!source) throw new Error('Optical path has an unknown source.');
      source.finiteOpticalPaths[paths[o + 1]] = paths[o + 2];
    }
    return sources;
  };
  const makePaths = () => {
    const paths = [],
      index = buffers[m.paths.index.buffer],
      points = buffers[m.paths.points.buffer];
    for (let i = 0; i < m.paths.index.rows; i++) {
      const o = i * 5,
        start = index[o + 3],
        count = index[o + 4],
        vertices = new Array(count);
      for (let j = 0; j < count; j++)
        vertices[j] = Array.from(points.subarray((start + j) * 3, (start + j + 1) * 3));
      paths.push({source: index[o], rayId: index[o + 1], wavelength: index[o + 2], points: vertices});
    }
    return paths;
  };
  const makeDetectors = () =>
    m.detectors.map(d => {
      const contiguous = buffers[d.grid.buffer];
      const grid = Array.from({length: d.ny}, (_, y) => contiguous.subarray(y * d.nx, (y + 1) * d.nx));
      return {
        ...d,
        grid,
        positivePixels: buffers[d.positivePixels.buffer],
        irradianceUnit: 'W/mm²',
        displayUnit: audit.system?.irradianceUnit ?? 'W/mm²',
        displayFactor: audit.system?.irradianceDisplayFactor ?? 1,
      };
    });
  const makeBeam = () => {
    if (!m.beam) return null;
    const b = m.beam;
    return {
      method: beamMethod,
      axis: b.axis,
      transverseAxes: transverseAxes(b.axis),
      planes: b.planes,
      rows: planeRows(b.rows, buffers, false),
      pathRows: planeRows(b.pathRows, buffers, false),
      legs: {
        rows: planeRows(b.legRows, buffers, true),
        faces: faceRows(b.faces, buffers, b.surfaceNames),
        histories: b.histories,
        planes: b.familyPlanes,
      },
    };
  };
  const frame = {
    method: m.grin
      ? traceMethod +
        ' Gradient 9 rays use adaptive curved propagation, local interface indices, polarization parallel transport and integrated optical path; beam intersections follow the dense curve.'
      : traceMethod,
    geometry: audit.geometry ?? [],
    metrics: m.metrics,
    unresolved: m.unresolved ?? [],
    warnings: audit.warnings ?? [],
    repairs: audit.repairs ?? [],
    elapsedMs: m.totalMs,
    compiledTiming: {...m.phaseMs, packing: m.packingMs},
    steps: m.steps,
    beamCrossingOperations: m.beamCrossingOperations,
  };
  for (const [key, create] of [
    ['sources', makeSources],
    ['paths', makePaths],
    ['detectors', makeDetectors],
    ['beam', makeBeam],
  ]) {
    if (!lazy) frame[key] = create();
    else {
      let ready = false,
        value;
      Object.defineProperty(frame, key, {
        enumerable: true,
        get() {
          if (!ready) {
            value = create();
            ready = true;
          }
          return value;
        },
      });
    }
  }
  Object.defineProperty(frame, 'toJSON', {value: () => frameForJSON(frame)});
  return frame;
}

/** Export intentionally materializes all viewers and preserves numeric arrays.
 * A shallow spread elsewhere also reads every getter; keep the returned frame
 * itself as application state when selective view allocation is desired.
 */
export function frameForJSON(frame) {
  return {
    ...frame,
    detectors: frame.detectors.map(detector => ({
      ...detector,
      grid: detector.grid.map(row => Array.from(row)),
      positivePixels: Array.from(detector.positivePixels),
    })),
  };
}
