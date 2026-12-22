/** JSON Schemas (draft 2020-12 subset) for every Workbench operation.
 * The same definitions validate requests in Workbench.execute (the keys, and
 * the type, range and enumeration of every top-level boolean, number, integer
 * and string), are returned by the `schema` operation and become the MCP tool
 * input schemas. Nested values and numerical bounds are checked by the
 * implementation.
 */
import {samples} from './raman.mjs';

const integer = (minimum, maximum, description) => ({
  type: 'integer',
  ...(minimum !== undefined ? {minimum} : {}),
  ...(maximum !== undefined ? {maximum} : {}),
  ...(description ? {description} : {}),
});
const number = description => ({type: 'number', ...(description ? {description} : {})});

export const designSchema = {
  type: 'object',
  description:
    'Complete Optical Workbench native design (format "optical-workbench", version 1), as returned by create/import/edit.',
};

const seqTraceOptions = {
  type: 'object',
  additionalProperties: false,
  title: 'Sequential trace options',
  properties: {
    rings: integer(2, 100, 'Hexapolar pupil rings (deterministic). Default 8.'),
    field: integer(0, undefined, 'Zero-based field index for a single-field trace. Default 0.'),
    fields: {
      description: 'Summary traces only: "all" or a list of field indices; returns one row per field.',
      anyOf: [{const: 'all'}, {type: 'array', items: integer(0), minItems: 1, maxItems: 25}],
    },
    seed: integer(
      0,
      4294967295,
      'Accepted for symmetry; sequential pupil sampling is deterministic and ignores it.',
    ),
    pupilSampling: {
      enum: ['hexapolar', 'gaussian'],
      description:
        'Summary traces and sequential searches: hexapolar (default, equal ray weights, matches the website) or gaussian (Gauss-Legendre in rho^2 x equally spaced arms; unbiased spot moments, rings = radial nodes).',
    },
    arms: integer(4, 64, 'Azimuthal arms for gaussian pupil sampling. Default 12.'),
  },
};
const nscTraceOptions = {
  type: 'object',
  additionalProperties: false,
  title: 'Non-sequential trace options',
  properties: {
    rays: integer(1, 1000000, 'Rays per enabled source with positive power.'),
    sources: {
      type: 'array',
      description: 'Per-source ray counts; do not combine with rays.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['object', 'rays'],
        properties: {object: integer(1), rays: integer(0, 1000000)},
      },
    },
    multiplier: {enum: [1, 4, 16]},
    maxDepth: integer(1, 1000, 'Maximum ray-tree depth. Default 160.'),
    seed: integer(0, 4294967295, 'Sampling seed. Fixed seeds give common random numbers across candidates.'),
    beam: {
      type: 'object',
      additionalProperties: false,
      properties: {
        enabled: {type: 'boolean'},
        axis: integer(0, 2),
        samples: {enum: [101, 201, 401]},
        extraPlanes: {
          type: 'array',
          minItems: 3,
          maxItems: 3,
          items: {type: 'array', maxItems: 100, items: {type: 'number'}},
        },
      },
    },
  },
};
export const traceOptionsSchema = {
  description: 'Sequential or non-sequential options; unknown keys are rejected.',
  anyOf: [seqTraceOptions, nscTraceOptions],
};
const inspectOptions = {
  type: 'object',
  additionalProperties: false,
  description:
    "NSC: rays or sources. Sequential: sag {surface, points: [[x, y], ...]} returns the engine's sag of that surface at local points (design units).",
  properties: {
    rays: nscTraceOptions.properties.rays,
    sources: nscTraceOptions.properties.sources,
    sag: {
      type: 'object',
      additionalProperties: false,
      required: ['surface', 'points'],
      properties: {
        surface: {type: 'string'},
        points: {
          type: 'array',
          minItems: 1,
          maxItems: 1000,
          items: {type: 'array', minItems: 2, maxItems: 2, items: {type: 'number'}},
        },
      },
    },
  },
};
const diffractionOptions = {
  type: 'object',
  additionalProperties: false,
  properties: {sampling: {enum: [32, 64, 128]}, field: integer(0)},
};

const variable = {
  type: 'object',
  additionalProperties: false,
  required: ['target', 'id', 'property', 'min', 'max'],
  properties: {
    target: {enum: ['surface', 'object']},
    id: {
      description: 'Surface id string (sequential) or 1-based object index (NSC).',
      anyOf: [{type: 'string'}, integer(1)],
    },
    property: {
      type: 'string',
      description:
        'Sequential: radius, curvature (1/radius; 0 = flat, can pass through flat), thickness, conic, semiDiameter, params.0-7; radiusX and curvatureX (TOROIDAL radius of rotation, BICONICX x radius; 0 = infinite), conicX (BICONICX), focalLength (PARAXIAL); decenterX, decenterY, tiltX, tiltY, irregularSpherical, irregularAstigmatism, irregularComa, irregularAngle (IRREGULA). NSC: position.0-5 ([x,y,z,tiltX,tiltY,tiltZ]) or parameter.N.',
    },
    min: number('Lower bound in design units (degrees for tilts).'),
    max: number('Upper bound.'),
    step: number('Initial step. Default (max-min)/4.'),
  },
};
const objective = {
  type: 'object',
  additionalProperties: false,
  properties: {
    metric: {
      enum: ['rms', 'wavefront', 'detectorRms', 'detectorPower', 'fiberPower', 'ramanSignal'],
      description:
        'rms: sequential polychromatic spot RMS (mm). wavefront: sequential RMS wavefront error (waves; Gaussian pupil; for near-diffraction-limited systems). detectorRms/detectorPower: NSC detector grid (mm, W). fiberPower: power a fibre collector core accepts (inside its core and NA, after end-face reflection; W); detector = the core object. ramanSignal maximizes collected Stokes signal from the front surface to depthMm, in relative units or calibrated W.',
    },
    reference: {
      enum: ['centroid', 'chief'],
      description: 'wavefront only: centroid (piston and tilt removed, default) or chief (piston removed).',
    },
    goal: {enum: ['min', 'max']},
    source: integer(1, undefined, 'Raman excitation source object index'),
    depthMm: {
      type: 'number',
      exclusiveMinimum: 0,
      description: 'Raman integration depth in mm from the front surface',
    },
    grid: integer(8, 64, 'Raman sample grid resolution'),
    maxElasticPower: {type: 'number', minimum: 0, description: 'Maximum elastic return in W for ramanSignal'},
    detector: integer(1, undefined, 'NSC detector object index.'),
    detectors: {
      type: 'array',
      items: integer(1),
      minItems: 1,
      uniqueItems: true,
      description:
        'For ramanSignal, sum the signal of these receivers in a single run. Omit detector when supplying this list.',
    },
    minThroughput: {
      type: 'number',
      minimum: 0,
      description:
        'Explicit throughput floor. Default: no loss relative to the baseline; detectorPower and fiberPower with goal "min" default to a floor of 0 (the minimised power is the objective). ramanSignal defaults to 0.',
    },
    fields: {
      description: 'Sequential: "all" or field indices. Default: [options.field ?? 0].',
      anyOf: [{const: 'all'}, {type: 'array', items: integer(0), minItems: 1, maxItems: 25}],
    },
    fieldWeights: {
      type: 'array',
      items: {type: 'number', minimum: 0},
      description: 'One weight per objective field. Default: design field weights.',
    },
    combine: {
      enum: ['rms', 'mean', 'max'],
      description: 'How field RMS values combine. Default rms (weighted quadratic mean).',
    },
  },
};
const band = description => ({type: 'array', items: {type: 'number'}, minItems: 2, maxItems: 2, description});
const constraints = {
  type: 'object',
  additionalProperties: false,
  description:
    "Geometry limits (sequential unfolded refractive systems, design length units; violating candidates are not traced) and first-order limits [min, max] checked against the engine's paraxial values; NSC layout limits (maxEnvelope, noNewOverlaps) checked on the engine's outlines and mounts with one audit per candidate before tracing. Violating candidates are infeasible.",
  properties: {
    minCenterThickness: {type: 'number', minimum: 0},
    minEdgeThickness: {type: 'number', minimum: 0},
    minAirGap: {type: 'number', minimum: 0},
    minEdgeAirGap: {type: 'number', minimum: 0},
    maxTotalTrack: {type: 'number', exclusiveMinimum: 0},
    efl: band('[min, max] paraxial effective focal length, mm (primary wavelength).'),
    bfl: band('[min, max] paraxial back focal distance from the last surface, mm.'),
    fNumber: band('[min, max] |efl| / EPD.'),
    maxEnvelope: {
      type: 'array',
      minItems: 3,
      maxItems: 3,
      items: {anyOf: [{type: 'number', exclusiveMinimum: 0}, {type: 'null'}]},
      description:
        'NSC: largest size [x, y, z] in mm of the box around all drawn objects and mounts (as inspect envelope); null = no limit on that axis.',
    },
    noNewOverlaps: {
      type: 'boolean',
      description:
        'NSC: no solid or mount may intersect one it did not intersect in the baseline (inspect boxOverlaps; parts of one group are not compared).',
    },
  },
};
const solves = {
  type: 'array',
  minItems: 1,
  maxItems: 8,
  description:
    "Paraxial solves applied to every candidate (and the baseline) after the variables, in surface order whatever their order in this list (on one surface the curvature solve comes before the focus solve): efl/fNumber set a surface curvature for an exact focal length (at most one; the efl value is a length in the design's units); focus sets a thickness so the paraxial marginal ray meets the axis at the next surface (+ offset). The engine's EFL is checked against the target. Solved properties cannot also be variables.",
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['type', 'surface'],
    properties: {
      type: {enum: ['efl', 'fNumber', 'focus']},
      surface: {type: 'string', description: 'Surface ID carrying the solve.'},
      value: {
        type: 'number',
        description: 'efl: focal length in mm (sign as the engine reports it); fNumber: |efl| / EPD.',
      },
      offset: {
        type: 'number',
        description: 'focus: defocus added to the solved thickness (design units). Default 0.',
      },
    },
  },
};
const verify = {
  description: 'true or settings for denser re-evaluation.',
  anyOf: [
    {type: 'boolean'},
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        rings: {
          type: 'array',
          items: integer(2, 100),
          maxItems: 6,
          description: 'Sequential ring ladder. Default [r, 2r, 4r] capped at 100.',
        },
        seeds: integer(2, 20, 'NSC seeds. Default 5.'),
        rayMultiplier: integer(1, 100, 'NSC ray multiplier. Default 4, capped at 1e6 rays per source.'),
        detectorResolution: {
          type: 'boolean',
          description: 'NSC: also trace with doubled detector pixel counts. Default true.',
        },
        relativeTolerance: {
          type: 'number',
          exclusiveMinimum: 0,
          exclusiveMaximum: 1,
          description: 'Convergence tolerance. Default 0.02.',
        },
      },
    },
  ],
};
const xyz = description => ({type: 'array', minItems: 3, maxItems: 3, items: {type: 'number'}, description});
const opticalProperty = description => ({
  description:
    description + ' Supply a scalar or increasing [nm, value] pairs covering the pump and all Stokes lines.',
  anyOf: [
    {type: 'number'},
    {
      type: 'array',
      minItems: 2,
      maxItems: 5000,
      items: {type: 'array', minItems: 2, maxItems: 2, items: {type: 'number'}},
    },
  ],
});
const ramanSample = {
  type: 'object',
  description:
    'One-run sample overrides. Give origin when attaching a new sample. Use catalog.ramanSamples for complete layer data or edit target "raman" to save changes.',
  additionalProperties: false,
  properties: {
    origin: xyz('Front surface centre in world mm'),
    normal: xyz('Inward normal in world coordinates, default +Z for a new preset'),
    width: number('Square sample side in mm'),
    name: {type: 'string'},
    peaks: {
      type: 'array',
      minItems: 1,
      maxItems: 16,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['shift', 'fwhm'],
        properties: {shift: number('Stokes shift in cm⁻¹'), fwhm: number('Line width in cm⁻¹')},
      },
    },
    layers: {
      type: 'array',
      minItems: 1,
      maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'thickness', 'n', 'muA', 'muSp', 'g', 'power', 'strengths'],
        properties: {
          name: {type: 'string'},
          thickness: number('Layer thickness in mm'),
          n: opticalProperty('Refractive index.'),
          muA: opticalProperty('Absorption in mm⁻¹.'),
          muSp: opticalProperty('Reduced scattering in mm⁻¹. A scalar is specified at 785 nm.'),
          g: opticalProperty('Scattering anisotropy.'),
          power: number('Wavelength exponent for reduced scattering. Use zero with tabulated muSp.'),
          strengths: {
            type: 'array',
            minItems: 1,
            maxItems: 16,
            items: {type: 'number', minimum: 0},
            description: 'One relative strength or calibrated coefficient per peak in the same order.',
          },
        },
      },
      description: 'All layers in order from the front surface. See catalog.ramanSamples for examples.',
    },
    calibrated: {
      type: 'boolean',
      description: 'Use true only with explicitly supplied, measured conversion coefficients in mm⁻¹.',
    },
  },
};

const edits = {
  type: 'array',
  maxItems: 1024,
  description:
    'Atomic edit list, applied in order, e.g. {"target":"raman","preset":"oral","sample":{"origin":[0,0,1]}}, {"target":"surface","id":"s2","thickness":45}, {"target":"object","id":3,"position":[0,0,70,0,0,0]}, {"target":"object","op":"add","type":"NSC_RBLK","position":[0,0,30,0,0,0],"material":"F_SILICA","parameters":{"Length":2},"coatings":{"1":"AR"}}, {"target":"fiber","op":"add","layout":"round","count":1,"core":{"role":"collector","diameterUm":200,"coreIndex":1.457,"na":0.39},"angular":"uniform-radiance","detectorPixels":16,"position":[0,0,80,180,0,0]}, {"target":"component","op":"add","component":<component>,"position":[0,0,40,0,0,0],"coating":"AR","mount":{"outerDiameter":12.7,"bore":9,"length":6,"offset":-1}}, {"target":"mount","id":7,"mount":{"outerDiameter":6,"bore":4.4,"length":3,"offset":-0.5}}, {"target":"coating","op":"add","name":"AR05","reflectance":0.005}, {"target":"element","from":"s4","to":"s6","decenter":[0,0.05],"tilt":[0.1,0,0]} or {"target":"surface","id":"s3","wedge":[0.02,0],"irregularity":{"fringes":1}} (a STANDARD surface becomes IRREGULA; also tir and decenter). See catalog.editing.',
  items: {type: 'object'},
};
// Offered by every operation that uses the engine (and by no other).
const timeoutMs = integer(
  1,
  undefined,
  'Time limit in ms for each engine request this operation makes (a search makes one per candidate; the start-up of the runtime is not counted). On expiry the runtime restarts and that request fails with TIMEOUT; searches and tolerancing list candidates lost this way under engineFailures.',
);

const op = (description, properties = {}, required = []) => ({
  description,
  input: {type: 'object', additionalProperties: false, properties, required},
});
export const operations = {
  catalog: op('Presets, components, parameter names/units, edit syntax, error codes and provenance.'),
  schema: op('JSON Schemas of the operations (this document); name selects one operation.', {
    name: {type: 'string'},
  }),
  status: op('Engine state, ramanAvailable, versions, counters (preparations, restarts) and limits.'),
  create: op('Create a design from a preset.', {
    preset: {
      enum: [
        'nsc-singlet',
        'raman-probe',
        'raman-focus',
        'raman-dichroic',
        'raman-edge',
        'raman-silica',
        'singlet',
        'doublet',
        'mirror',
        'empty',
      ],
    },
    name: {type: 'string'},
  }),
  import: op(
    'Import native .optics.json or text .zmx. Binary ZOS is unsupported.',
    {text: {type: 'string'}, filename: {type: 'string'}},
    ['text'],
  ),
  describe: op(
    'Stable identifiers, positions, face coatings, fibre bundles, mounts and editable parameters with units. For NSC, ramanSetup lists lasers, receivers, glass, unambiguous options and missing inputs.',
    {design: designSchema},
    ['design'],
  ),
  edit: op('Apply an atomic edit list to a copy.', {design: designSchema, edits}, ['design', 'edits']),
  export: op(
    'Native JSON, supported text ZMX, or (NSC) a placements table: CSV in mm and global coordinates of every object and mount (origin, local z and x axes, main dimensions) for CAD.',
    {design: designSchema, format: {enum: ['native', 'zmx', 'placements']}, timeoutMs},
    ['design'],
  ),
  validate: op(
    'Structure check; physics:true adds the engine audit.',
    {design: designSchema, physics: {type: 'boolean'}, options: inspectOptions, timeoutMs},
    ['design'],
  ),
  inspect: op(
    'Engine compatibility audit (materials, coatings, geometry records). NSC: also envelope (size of all drawn objects and mounts, mm) and boxOverlaps (solids and mounts whose boxes, each aligned with its part, intersect; parts of one group are not compared).',
    {design: designSchema, options: inspectOptions, timeoutMs},
    ['design'],
  ),
  raman: op(
    'Trace spontaneous Raman generation and collection through this NSC design. Read describe.ramanSetup for choices. Use the saved sample or supply preset and sample.origin in mm for this run. Set summary true for compact agent results. See guide raman.',
    {
      design: designSchema,
      preset: {
        enum: Object.keys(samples),
        description: 'Sample material for this run. Retains the placement of an attached sample.',
      },
      sample: ramanSample,
      summary: {
        type: 'boolean',
        description:
          'Omit maps, paths and histogram arrays. Keep peak and layer metrics, uncertainty, warnings, glass and insertion results.',
      },
      options: {
        type: 'object',
        additionalProperties: false,
        properties: {
          method: {enum: ['combined', 'adjoint', 'forward']},
          rays: integer(128, 1000000),
          grid: integer(8, 64),
          seed: integer(0, 4294967295),
          paths: {type: 'boolean'},
          maps: {type: 'boolean'},
          source: integer(1, undefined, 'Laser object ID. Required with multiple sources.'),
          detectors: {
            type: 'array',
            minItems: 1,
            uniqueItems: true,
            items: integer(1),
            description:
              'Receiver IDs, including collector cores. Required with multiple receivers. Reports their total.',
          },
          maxDepth: integer(1, 1000),
          depthMm: {type: 'number', exclusiveMinimum: 0},
          compareWithout: integer(
            1,
            undefined,
            'Also trace a paired control with this standalone plate or lens removed. Reports laser rejection in dB and fractional sample Raman loss at the selected receivers.',
          ),
          glass: {
            description:
              'Optional bulk glass Raman response in adjoint or combined mode. True evaluates reference bands and sample shifts. Supply object numbers and bands with optional photon conversion coefficients in mm⁻¹ for calibrated line powers.',
            anyOf: [
              {type: 'boolean'},
              {
                type: 'array',
                minItems: 1,
                maxItems: 16,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['object', 'peaks'],
                  properties: {
                    object: integer(1),
                    peaks: {
                      type: 'array',
                      minItems: 1,
                      maxItems: 32,
                      items: {
                        type: 'object',
                        additionalProperties: false,
                        required: ['shift'],
                        properties: {
                          shift: {type: 'number', minimum: 0.01, maximum: 50000},
                          coefficient: {type: 'number', minimum: 0, maximum: 1},
                        },
                      },
                    },
                  },
                },
              },
            ],
          },
        },
      },
      timeoutMs,
    },
    ['design'],
  ),
  trace: op(
    'Trace and return compact metrics; full:true returns ray paths and detector arrays. NSC: a ray the engine cannot resolve at one interaction is stopped and reported (metrics.unresolvedRays/unresolvedPower, unresolved: first events, plus a warning); fibre collectors report detectors[].fiber.acceptedPower. Repeated traces of the same design reuse the prepared scene across seeds and ray counts (result.preparation).',
    {design: designSchema, options: traceOptionsSchema, full: {type: 'boolean'}, timeoutMs},
    ['design'],
  ),
  diffraction: op(
    'Restricted scalar diffraction (on-axis, centred, image in air, primary wavelength).',
    {design: designSchema, options: diffractionOptions, timeoutMs},
    ['design'],
  ),
  material: op(
    'Refractive index of a material at the design (or given) wavelengths in micrometres.',
    {
      design: designSchema,
      name: {type: 'string'},
      wavelengths: {type: 'array', items: {type: 'number', exclusiveMinimum: 0}, minItems: 1, maxItems: 24},
      timeoutMs,
    },
    ['name'],
  ),
  geometry: op(
    'Sequential centre/edge thicknesses, air gaps and total track in design units; optional constraint check.',
    {design: designSchema, constraints},
    ['design'],
  ),
  evaluate: op(
    'Evaluate explicit candidates (variable points or edit lists) with one objective and feasibility policy.',
    {
      design: designSchema,
      variables: {type: 'array', items: variable, minItems: 1, maxItems: 20},
      points: {type: 'array', items: {type: 'array', items: {type: 'number'}}, minItems: 1, maxItems: 500},
      candidates: {
        type: 'array',
        minItems: 1,
        maxItems: 500,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['edits'],
          properties: {edits, label: {type: 'string'}},
        },
      },
      objective,
      options: traceOptionsSchema,
      constraints,
      solves,
      timeoutMs,
    },
    ['design'],
  ),
  sweep: op(
    'Evaluate listed values of one variable.',
    {
      design: designSchema,
      variable,
      values: {type: 'array', items: {type: 'number'}, minItems: 1, maxItems: 500},
      objective,
      options: traceOptionsSchema,
      constraints,
      solves,
      timeoutMs,
    },
    ['design', 'variable', 'values'],
  ),
  optimize: op(
    'Bounded local search with fixed sampling, feasibility guards, budgets and optional verification: coordinate, Hooke-Jeeves pattern, or damped least squares (dls) on Gaussian-pupil ray residuals for sequential RMS objectives.',
    {
      design: designSchema,
      variables: {type: 'array', items: variable, minItems: 1, maxItems: 20},
      objective,
      options: traceOptionsSchema,
      constraints,
      solves,
      algorithm: {
        enum: ['coordinate', 'pattern', 'dls'],
        description:
          'Default coordinate. dls: Levenberg-Marquardt on per-ray residuals (sequential rms, combine rms, goal min; defaults to Gaussian pupil sampling); usually needs far fewer evaluations on smooth problems.',
      },
      damping: {
        type: 'number',
        exclusiveMinimum: 0,
        maximum: 1e6,
        description:
          'dls only: initial Levenberg-Marquardt damping (relative to diag(J^T J)). Default 1e-3; reports return the final value for resuming.',
      },
      fdStep: {
        type: 'number',
        exclusiveMinimum: 0,
        maximum: 0.01,
        description: 'dls only: forward-difference step as a fraction of each variable range. Default 1e-5.',
      },
      maxEvaluations: integer(
        2,
        32000,
        'Includes the baseline. Default 50 (2-1000 for one start). With starts it is the total budget (default 50 x count, at least 2 x count + 1): the shared baseline is one evaluation of it and each start gets floor((total - 1) / count).',
      ),
      tolerance: {
        type: 'number',
        exclusiveMinimum: 0,
        exclusiveMaximum: 1,
        description: 'Stop when every step <= tolerance x range. Default 1e-5.',
      },
      improvementTolerance: {
        type: 'number',
        minimum: 0,
        description: 'Minimum relative improvement to accept a move. Default 1e-12.',
      },
      objectiveTolerance: {
        type: 'number',
        exclusiveMinimum: 0,
        exclusiveMaximum: 1,
        description: 'Stop when an improving iteration gains less than this relative amount.',
      },
      maxTimeMs: integer(1, undefined, 'Soft wall-clock budget checked between evaluations.'),
      starts: {
        description:
          'Multi-start: an integer 2-32 or {count, seed}. Start 0 is the given design, the rest a seeded Latin-hypercube sample of the bounds; maxEvaluations becomes the total budget: the shared baseline is one evaluation of it, each start gets floor((total - 1) / count), and the minimum total is 2 x count + 1. Starts run concurrently on the Python worker pool.',
        anyOf: [
          integer(2, 32),
          {
            type: 'object',
            additionalProperties: false,
            required: ['count'],
            properties: {count: integer(2, 32), seed: integer(0, 4294967295)},
          },
        ],
      },
      verify,
      timeoutMs,
    },
    ['design', 'variables'],
  ),
  tolerance: op(
    'Tolerance analysis: each tolerance at +/-delta (sensitivity, RSS) and seeded Monte Carlo trials with optional compensators; failed (ray-loss, constraint, trace) trials are counted, never dropped. Power objectives (detectorPower, fiberPower) have no default throughput floor: the lost power is the result. NSC parts and fibres move as one through their anchor object (position.N), also as compensators.',
    {
      design: designSchema,
      objective,
      options: traceOptionsSchema,
      constraints,
      tolerances: {
        type: 'array',
        minItems: 1,
        maxItems: 100,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['target', 'property'],
          properties: {
            target: {enum: ['surface', 'object', 'element', 'glass']},
            id: {anyOf: [{type: 'string'}, integer(1)], description: 'surface or object targets.'},
            name: {type: 'string', description: 'glass target: glass name (catalogue or imported AGF).'},
            surfaces: {
              type: 'array',
              items: {type: 'string'},
              description:
                'glass target: only these surfaces (whose following medium is the glass). Default: every surface using it.',
            },
            surface: {
              type: 'string',
              description:
                'surface irregularity, wedge, tir or decenter tolerance: the ID of a STANDARD surface (the copy becomes IRREGULA).',
            },
            wavelength: {
              type: 'number',
              exclusiveMinimum: 0,
              description: 'irregularity: test wavelength of the fringes in micrometres (default 0.6328).',
            },
            angle: {
              type: 'number',
              description:
                'irregularity: astigmatism angle in degrees (default 0 for sensitivity; drawn uniformly in [0, 180) per Monte Carlo trial when not given).',
            },
            from: {type: 'string', description: 'element target: first surface ID of the element.'},
            to: {type: 'string', description: 'element target: last surface ID of the element.'},
            property: {
              type: 'string',
              description:
                'surface/object: any search-variable property (radius, curvature, thickness, conic, params.N, radiusX, curvatureX, conicX, focalLength, position.N, parameter.N). element: decenter.x, decenter.y (design units), tilt.x, tilt.y, tilt.z (degrees, about the front vertex). glass: index (absolute nd change) or abbe (absolute Vd change). surface with surface: irregularity (fringes; half spherical, half astigmatism, Zs = Za = wavelength x fringes / 4), wedge.x, wedge.y (degrees, tilt about x / y), tir.x, tir.y (design units of runout across the clear diameter: tilt = atan(TIR / (2 semiDiameter))), decenter.x, decenter.y (design units).',
            },
            delta: {
              type: 'number',
              exclusiveMinimum: 0,
              description: 'Maximum deviation in the property units (design units, degrees for tilts).',
            },
            relative: {
              type: 'number',
              exclusiveMinimum: 0,
              description: 'Alternatively, the maximum deviation as a fraction of the nominal value.',
            },
            distribution: {
              enum: ['uniform', 'normal', 'endpoint'],
              description: 'uniform on [-d, d] (default); normal sigma d/2 truncated at +/-d; endpoint +/-d.',
            },
          },
        },
      },
      trials: integer(0, 2000, 'Monte Carlo trials. Default 50.'),
      seed: integer(0, 4294967295, 'Monte Carlo seed. Default 1.'),
      compensators: {
        type: 'array',
        items: variable,
        minItems: 1,
        maxItems: 10,
        description:
          'Bounded variables re-optimised for every perturbed design (for example the image distance).',
      },
      compensation: {
        type: 'object',
        additionalProperties: false,
        properties: {
          algorithm: {enum: ['dls', 'pattern', 'coordinate']},
          maxEvaluations: integer(2, 200, 'Per design. Default 20.'),
        },
      },
      spec: {type: 'number', description: 'Objective threshold for the yield (failed trials do not pass).'},
      budget: {
        type: 'object',
        additionalProperties: false,
        description:
          'Inverse sensitivity: for each tolerance alone, the largest deviation (up to its delta) that changes the objective by no more than this budget. relative: fraction of the nominal objective; absolute: objective units. Costs up to 20 extra evaluations per tolerance.',
        properties: {
          relative: {type: 'number', exclusiveMinimum: 0},
          absolute: {type: 'number', exclusiveMinimum: 0},
        },
      },
      timeoutMs,
    },
    ['design', 'tolerances'],
  ),
  glass: op(
    'Copy of the design in which one glass (all its surfaces, or the listed ones) has nd and/or Vd changed by exact amounts; an exact AGF entry audited by the engine.',
    {
      design: designSchema,
      name: {type: 'string'},
      deltaIndex: {type: 'number'},
      deltaAbbe: {type: 'number'},
      surfaces: {type: 'array', items: {type: 'string'}},
      timeoutMs,
    },
    ['design', 'name'],
  ),
  wavefront: op(
    'Wavefront error per field and wavelength with dense Gaussian pupil quadrature: RMS (centroid and chief-ray references, waves), peak-to-valley, Strehl (pupil integral; null above 0.35 waves RMS) and the Marechal estimate. Sequential designs.',
    {
      design: designSchema,
      options: {
        type: 'object',
        additionalProperties: false,
        properties: {
          fields: {type: 'array', items: integer(0), minItems: 1, maxItems: 25},
          rings: integer(2, 64, 'Radial quadrature nodes. Default 24.'),
          arms: integer(4, 64, 'Azimuths. Default 48.'),
        },
      },
      timeoutMs,
    },
    ['design'],
  ),
  mtf: op(
    'Diffraction (FFT) MTF per field: tangential and sagittal at the given frequencies (cycles/mm), per wavelength and weight-averaged, with the diffraction limit. Sequential designs.',
    {
      design: designSchema,
      options: {
        type: 'object',
        additionalProperties: false,
        required: ['frequencies'],
        properties: {
          frequencies: {type: 'array', items: {type: 'number', minimum: 0}, minItems: 1, maxItems: 100},
          fields: {type: 'array', items: integer(0), minItems: 1, maxItems: 25},
          numRays: {
            enum: [32, 64, 128, 256],
            description: 'Pupil sampling of the FFT (standard). Default 128.',
          },
        },
      },
      timeoutMs,
    },
    ['design', 'options'],
  ),
  transmission: op(
    'Radiometric transmission per field and wavelength (unpolarized, single pass): geometric (share of the pupil reaching the image), surfaces (Fresnel or coating losses with the polarization carried through the system; bare mirrors as aluminium), bulk (glass internal transmittance over each ray path), total, a per-surface ledger and a wavelength-weighted summary. Surface coatings: surface field coating, by value (edit target coating) or a COATING.DAT coating name. Sequential designs.',
    {
      design: designSchema,
      options: {
        type: 'object',
        additionalProperties: false,
        properties: {
          fields: {type: 'array', items: integer(0), minItems: 1, maxItems: 25},
          pupilSampling: {
            enum: ['gaussian', 'hexapolar'],
            description: 'gaussian (default): uniform pupil quadrature; hexapolar: equal-weight rays.',
          },
          rings: integer(2, 100, 'Radial nodes (gaussian) or rings (hexapolar). Default 8.'),
          arms: integer(4, 64, 'Azimuths, gaussian only. Default 12.'),
        },
      },
      timeoutMs,
    },
    ['design'],
  ),
  load: op(
    'Load a whole design file (ZMX (.zmx) or native JSON) with an audit. Unmodelled records stay blocking unless listed in allowRecords after review ("non-optical" = records with no effect on geometric rays); allowed records are kept as info issues. Sequential glasses come from the AGF catalogues named in the file (GCAT order) in glassCatalogs or OWB_CATALOG_DIR/Glasscat, plus supplied AGF.',
    {
      file: {type: 'string', description: 'Path of the design file.'},
      text: {type: 'string', description: 'Alternatively the file content.'},
      filename: {type: 'string'},
      allowRecords: {
        anyOf: [{type: 'array', items: {type: 'string'}}, {type: 'string'}],
        description:
          'Record names you reviewed and accept as not modelled: a list, or one name as a string. "non-optical" (alone or in the list) stands for the records with no effect on geometric rays.',
      },
      glassCatalogs: {
        type: 'string',
        description: 'Folder with .agf catalogues (default OWB_CATALOG_DIR/Glasscat).',
      },
      agf: {type: 'array', items: {type: 'string'}, description: 'Extra AGF catalogue texts.'},
      agfFiles: {type: 'array', items: {type: 'string'}, description: 'Extra AGF catalogue paths.'},
    },
    [],
  ),
  layout: op(
    "Picture of the layout as a standalone SVG (result.svg): the engine's part outlines (NSC) or surface profiles (sequential) and traced ray paths, projected on a plane you choose. Rays are coloured by source (NSC) or field (sequential); parts are labelled with object ids or surface ids; recorded mounts are dashed. NSC: mountCrossings counts drawn rays per source that pass through a mount wall (mounts are not traced). Nothing else is added: no housings.",
    {
      design: designSchema,
      axes: {
        type: 'array',
        items: {enum: ['x', 'y', 'z']},
        minItems: 2,
        maxItems: 2,
        description: '[across, up]. Default ["z","y"]. Sequential designs: y and z only.',
      },
      rays: {
        description:
          'true (default): trace with the design\'s own settings and draw the display rays; false: parts only; or trace options (NSC: as for trace, e.g. {"sources":[{"object":2,"rays":3000}],"seed":3}; sequential: {"rings":3,"fields":"all"|[i,...]}).',
        anyOf: [{type: 'boolean'}, {type: 'object'}],
      },
      window: {
        type: 'object',
        additionalProperties: false,
        required: ['across', 'up'],
        description: 'Region to draw, in mm: {across:[min,max], up:[min,max]}. Default: all parts and rays.',
        properties: {
          across: {type: 'array', items: {type: 'number'}, minItems: 2, maxItems: 2},
          up: {type: 'array', items: {type: 'number'}, minItems: 2, maxItems: 2},
        },
      },
      labels: {type: 'boolean', description: 'Label parts with their object or surface ids. Default true.'},
      width: integer(300, 4000, 'Picture width in pixels. Default 1000; the height follows at 1:1 scale.'),
      timeoutMs,
    },
    ['design'],
  ),
  report: op(
    'One-call overview for agents: system, first-order properties, element shapes and geometry, per-field RMS (Gaussian and hexapolar), material sources, compatibility issues, a best-focus check and suggestions. NSC: objects, fibres, mounts, envelope and boxOverlaps, a 10,000-ray trace, perSource (each source alone: power at every detector and fibre core) and suggestions.',
    {
      design: designSchema,
      focusCheck: {type: 'boolean', description: 'Run the quick best-focus search (default true).'},
      timeoutMs,
    },
    ['design'],
  ),
  component: op(
    'Extract a vendor part (for example a Thorlabs .zmx) as a reusable component: geometry and glass only, every dropped vendor record audited, glasses resolved exactly (catalogue or AGF), paraxial EFL/BFL.',
    {
      file: {
        type: 'string',
        description:
          'Path to a .zmx file (AGF catalogues in the same folder are used unless autoAgf is false) or a stock-lens catalogue .zmf (with part).',
      },
      part: {type: 'string', description: '.zmf catalogues: the part name, as library lists it.'},
      text: {type: 'string', description: 'Alternatively the file content.'},
      filename: {type: 'string'},
      glassCatalogs: {
        type: 'string',
        description:
          'Glasscat folder for the GCAT catalogues of the part (default OWB_CATALOG_DIR/Glasscat).',
      },
      from: {
        type: 'string',
        description: 'First surface ID of the range to extract (default: first physical surface).',
      },
      to: {type: 'string', description: 'Last surface ID (default: last physical surface).'},
      agf: {
        type: 'array',
        items: {type: 'string'},
        description: 'AGF catalogue texts for glasses that are not built in.',
      },
      agfFiles: {type: 'array', items: {type: 'string'}, description: 'Paths of AGF catalogues.'},
      autoAgf: {type: 'boolean'},
      allowRecords: {
        anyOf: [{type: 'array', items: {type: 'string'}}, {type: 'string'}],
        description:
          'Surface records you reviewed and accept although they may change the optics (default none): a list of record names, or one name as a string.',
      },
      prefix: {type: 'string'},
      name: {type: 'string'},
      wavelengths: {type: 'array', items: {type: 'number', exclusiveMinimum: 0}, minItems: 1, maxItems: 24},
      primary: integer(0, 23),
      timeoutMs,
    },
    [],
  ),
  insert: op(
    'Insert a component into an air gap before a surface; units are converted and glasses merged. gapBefore/gapAfter set the distances (design units); flip reverses the part.',
    {
      design: designSchema,
      component: {...designSchema, description: 'Component design from the component operation.'},
      before: {type: 'string'},
      gapBefore: {type: 'number', minimum: 0},
      gapAfter: {type: 'number', minimum: 0},
      flip: {type: 'boolean'},
      prefix: {type: 'string', description: 'Surface ID prefix (default L<n>.).'},
    },
    ['design', 'component', 'before'],
  ),
  replace: op(
    'Replace surfaces from..to (one element or group) by a component; the gap after is kept unless gapAfter is given; a stop inside the range moves to the new part.',
    {
      design: designSchema,
      component: {...designSchema, description: 'Component design from the component operation.'},
      from: {type: 'string'},
      to: {type: 'string'},
      gapAfter: {type: 'number', minimum: 0},
      flip: {type: 'boolean'},
      prefix: {type: 'string'},
    },
    ['design', 'component', 'from', 'to'],
  ),
  library: op(
    'Index a local folder of vendor .zmx files and/or stock-lens catalogues (.zmf, e.g. a Stockcat folder; default OWB_CATALOG_DIR/Stockcat) once, then search by EFL, diameter, type, glass or text. Lengths in mm. Extract a .zmf part with component {file: <catalogue>, part}.',
    {
      directory: {
        type: 'string',
        description:
          'Folder of .zmx files and/or stock-lens catalogues (.zmf). Default: OWB_CATALOG_DIR/Stockcat.',
      },
      refresh: {type: 'boolean'},
      glassCatalogs: {type: 'string', description: 'Glasscat folder (default OWB_CATALOG_DIR/Glasscat).'},
      efl: {
        type: 'array',
        items: {type: 'number'},
        minItems: 2,
        maxItems: 2,
        description: '[min, max] mm; results sorted by closeness to the middle.',
      },
      diameter: {type: 'array', items: {type: 'number'}, minItems: 2, maxItems: 2},
      type: {
        type: 'string',
        description: 'Substring, e.g. plano-convex, doublet, asphere, meniscus, window.',
      },
      glass: {type: 'string'},
      text: {type: 'string'},
      includeUnavailable: {
        type: 'boolean',
        description: 'Also list blocked / glass-missing entries with their problem.',
      },
      limit: integer(1, 500),
      timeoutMs,
    },
    [],
  ),
  guide: op(
    'Agent guide: workflow, vendor components, non-sequential building blocks and engine limits, Raman, objectives, pitfalls, errors. topic selects one section.',
    {
      topic: {
        enum: ['overview', 'workflow', 'components', 'nsc', 'raman', 'objectives', 'pitfalls', 'errors'],
      },
    },
  ),
  verify: op(
    'Re-evaluate a design at denser sampling: ring ladder + all fields (sequential) or several seeds, more rays and doubled detector resolution (NSC).',
    {design: designSchema, objective, options: traceOptionsSchema, constraints, verify, timeoutMs},
    ['design'],
  ),
};

export function schemaDocument(name) {
  if (name !== undefined) {
    if (!Object.hasOwn(operations, name)) return null;
    return {operation: name, ...operations[name]};
  }
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    request:
      'Every request is {"operation": name, ...input}. JSON-lines requests may add "id"; it is echoed back.',
    response:
      'API: the result object. CLI: result JSON on stdout. JSONL: {"id","ok":true,"result"} or {"id","ok":false,"error":{code,message,retryable,hint?,details?}}.',
    units: {
      length: 'design units for geometry edits; mm for engine results',
      wavelength: 'um',
      angle: 'deg',
      power: 'W',
    },
    operations,
  };
}
