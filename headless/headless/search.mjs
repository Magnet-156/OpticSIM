// Entry point for searches: bounded optimisation, sweeps, explicit candidate
// evaluation and verification. The code is in ./search/; this file re-exports
// the public names and the building blocks that tolerance.mjs uses.
import {
  sequentialMetric,
  keys,
  fail,
  finite,
  clone,
  readVariable,
  setVariable,
  designAt,
} from './search/objective.mjs';
import {
  context,
  measure,
  measureMany,
  build,
  compact,
  stripWaves,
  better,
  reportObjective,
  rethrowEngineFailure,
  isEngineFailure,
  throughputNote,
  FATAL,
} from './search/measure.mjs';
import {optimizeSingle, searchDefaults} from './search/optimize.mjs';

export {summarizeResult} from './summary.mjs';
export {MAX_UNRESOLVED_FRACTION} from './search/measure.mjs';
export {optimize} from './search/optimize.mjs';
export {prng} from './search/multistart.mjs';
export {sweep, evaluateCandidates} from './search/scan.mjs';
export {verifyDesign} from './search/verify.mjs';

/** Building blocks shared with tolerance.mjs (not part of the public API). */
export const internals = {
  sequentialMetric,
  keys,
  fail,
  finite,
  clone,
  readVariable,
  setVariable,
  designAt,
  context,
  measure,
  measureMany,
  build,
  compact,
  stripWaves,
  optimizeSingle,
  searchDefaults,
  better,
  reportObjective,
  rethrowEngineFailure,
  isEngineFailure,
  throughputNote,
  FATAL,
};
