/** Decide startup availability only. A physical trace error must never enter
 * this recovery path or be retried through a different engine. */
export async function compiledAvailability({isolated, sharedMemory, start}) {
  if (!isolated)
    return {
      engine: null,
      reason: 'This page did not enable the browser isolation required for fast tracing.',
    };
  if (!sharedMemory)
    return {
      engine: null,
      reason: 'This browser does not provide the shared memory required for fast tracing.',
    };
  try {
    return {engine: await start(), reason: null};
  } catch {
    return {engine: null, reason: 'The fast tracing engine could not load. Reload the page to try again.'};
  }
}
