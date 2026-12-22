/** Structured, machine-readable failures shared by the API, CLI, JSONL and MCP.
 * Every error reaching a caller has a stable `code`. `retryable` is true only
 * when repeating the identical request can succeed (for example after an
 * engine crash or timeout); physical rejections are never retryable.
 */
export const ERROR_CODES = Object.freeze({
  INVALID_REQUEST: 'Malformed request, unknown operation or unknown argument.',
  INVALID_OPTIONS: 'Trace, inspection or diffraction options are outside the supported contract.',
  INVALID_DESIGN: 'The design is not a valid Optical Workbench native design.',
  INVALID_EDIT: 'An edit could not be applied; the input design is unchanged.',
  INVALID_FORMAT: 'Unsupported import/export format.',
  INVALID_SEARCH: 'A sweep, evaluation, optimisation or verification specification is invalid.',
  CONSTRAINT_UNSUPPORTED: 'A requested geometry constraint cannot be evaluated for this design.',
  INFEASIBLE_BASELINE: 'The starting design violates the objective feasibility or geometry constraints.',
  UNSUPPORTED: 'The requested calculation is outside the adapter scope (mixed mode, coherent mode, ...).',
  PHYSICS_AUDIT_FAILED:
    'The engine audit rejected the prescription (materials, coatings, geometry records, ...). See details.issues.',
  PHYSICS_REJECTED:
    'The optical engine rejected the calculation (for example a failed intersection check, invalid aperture or unresolved material).',
  ENGINE_UNAVAILABLE:
    'The numerical runtime cannot start (Python missing, packages missing or integrity failure).',
  ENGINE_CRASHED: 'The numerical runtime stopped unexpectedly; it restarts on the next request.',
  ENGINE_CLOSED: 'The Workbench/Engine was closed.',
  ENGINE_ERROR: 'An unexpected internal engine error.',
  TIMEOUT: 'The request exceeded timeoutMs; the runtime was restarted.',
  UNKNOWN_HANDLE: 'An MCP designId is not held by this session.',
  RESOURCE_LIMIT: 'A session resource limit was reached.',
  REQUEST_FAILED: 'Unclassified failure.',
});

export class OwbError extends Error {
  constructor(code, message, {hint, details, retryable = false, cause} = {}) {
    super(message, cause ? {cause} : undefined);
    this.name = 'OwbError';
    this.code = Object.hasOwn(ERROR_CODES, code) ? code : 'REQUEST_FAILED';
    if (hint) this.hint = hint;
    if (details !== undefined) this.details = details;
    this.retryable = retryable;
  }
}

export const fail = (code, message, extra) => {
  throw new OwbError(code, message, extra);
};

/** Plain-language hints for engine messages that are hard to act on. They are
 * added to the error; the engine message itself is unchanged. */
const ENGINE_HINTS = [
  [
    /Boundary media remain unresolved/,
    'A ray met a boundary whose media the engine cannot resolve: it grazes a rim, or touches coincident or overlapping solids. The compiled engine stops such rays and reports them under unresolved; the reference engine rejects the trace. Check inspect boxOverlaps, or move the parts apart.',
  ],
  [
    /Nonconvex polynomial asphere/,
    "The engine certifies aspheric lens objects only where the sag is convex over the clear aperture. Use a smaller clear aperture (the part's real clear aperture may be smaller than its outline) or another part.",
  ],
  [
    /equal clear and edge apertures|separate clear\/edge apertures/,
    'Lens objects need one aperture radius: equal front clear, front edge, rear clear and rear edge radii.',
  ],
  [
    /material definition differs from the calibration|no unique response at/,
    'This sampled coating response was calibrated for other glasses or directions and has no data here. Use a thin-film coating from the coating file, or calibrate the response for this glass.',
  ],
  [
    /non-passive response/,
    'A coating or interface response gave reflectance plus transmittance above 1 at this angle and wavelength (sampled data interpolated outside its valid range). The compiled engine stops that ray and reports it.',
  ],
  [
    /catalogue reference temperature is not 20/,
    'The glass catalogue is defined at another temperature; thermal normalisation is not implemented. Choose a glass from a 20 °C catalogue.',
  ],
];
export function engineHint(message) {
  for (const [pattern, hint] of ENGINE_HINTS) if (pattern.test(String(message ?? ''))) return hint;
  return undefined;
}

/** Re-label an inherited plain Error without losing an existing code. */
export function withCode(error, code, extra = {}) {
  if (error instanceof OwbError) return error;
  const wrapped = new OwbError(
    error?.code && Object.hasOwn(ERROR_CODES, error.code) ? error.code : code,
    error?.message ?? String(error),
    {...extra, cause: error},
  );
  return wrapped;
}

export function errorObject(error) {
  const code = error?.code && Object.hasOwn(ERROR_CODES, error.code) ? error.code : 'REQUEST_FAILED';
  return {
    code,
    message: error?.message ?? String(error),
    retryable: Boolean(error?.retryable),
    ...(error?.hint ? {hint: error.hint} : {}),
    ...(error?.details !== undefined ? {details: error.details} : {}),
  };
}
