import type {Design} from './model.ts';

export type ResponseSummary = {
  format: 'optical-workbench-coating-response';
  version: 1;
  mode: 'samples' | 'interpolate';
  profiles: unknown[];
  summary: {maxPowerError: number; maxCoherencyError: number; heldOutChecks: number; description: string};
};
export function parseCoatingResponse(text: string): ResponseSummary {
  const data = JSON.parse(text);
  if (
    data?.format !== 'optical-workbench-coating-response' ||
    data.version !== 1 ||
    !['samples', 'interpolate'].includes(data.mode) ||
    !Array.isArray(data.profiles) ||
    data.profiles.length < 1 ||
    data.profiles.length > 200 ||
    !data.summary ||
    ![data.summary.maxPowerError, data.summary.maxCoherencyError].every(
      (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0,
    ) ||
    !Number.isInteger(data.summary.heldOutChecks) ||
    data.summary.heldOutChecks < 1 ||
    typeof data.summary.description !== 'string'
  )
    throw new Error('Not a supported coating-response package.');
  // The physics engine validates the actual rows, held-out checks, materials,
  // encrypted-file or readable TABLE identities, environment and per-ray coverage before use.
  return data;
}
export function setCoatingResponseMode(
  design: Design,
  name: string,
  mode: 'samples' | 'interpolate',
): Design {
  if (!['samples', 'interpolate'].includes(mode)) throw new Error('Unknown coating calculation mode.');
  const file = design.dependencies?.find(d => d.name === name && d.kind === 'coating-response');
  if (!file) throw new Error('Select a coating-response package.');
  const data = parseCoatingResponse(file.text);
  return {
    ...design,
    dependencies: design.dependencies!.map(d =>
      d === file ? {...d, text: JSON.stringify({...data, mode})} : d,
    ),
  };
}

// A file rename must not duplicate a calibration, and reloading an old folder
// must not discard a verified extension. Only exact record supersets qualify:
// changed measurements or physical identities still require an explicit choice.
type Dependency = NonNullable<Design['dependencies']>[number];
const stable = (v: any): string =>
  v === null || typeof v !== 'object'
    ? JSON.stringify(v)
    : Array.isArray(v)
      ? `[${v.map(stable).join(',')}]`
      : `{${Object.keys(v)
          .sort()
          .map(k => `${JSON.stringify(k)}:${stable(v[k])}`)
          .join(',')}}`;
function comparison(data: any) {
  const metadata = new Set(['mode', 'summary', 'provenance', 'materials', 'coatings', 'profiles']);
  return {
    core: stable(Object.fromEntries(Object.entries(data).filter(([k]) => !metadata.has(k)))),
    records: ['materials', 'coatings', 'profiles'].map(key =>
      Array.isArray(data[key]) ? new Set<string>(data[key].map(stable)) : null,
    ),
  };
}
function containsResponse(broad: ReturnType<typeof comparison>, narrow: ReturnType<typeof comparison>) {
  return (
    broad.core === narrow.core &&
    narrow.records.every(
      (rows, i) =>
        rows !== null && broad.records[i] !== null && [...rows].every(row => broad.records[i]!.has(row)),
    )
  );
}
export function mergeOpticalDependencies(existing: Dependency[], incoming: Dependency[]) {
  let dependencies = [...existing];
  const warnings: string[] = [];
  for (const dep of incoming) {
    if (dep.kind !== 'coating-response') {
      dependencies = [...dependencies.filter(old => old.name.toLowerCase() !== dep.name.toLowerCase()), dep];
      continue;
    }
    const data: any = parseCoatingResponse(dep.text),
      names = new Set((data.coatings ?? []).map((c: any) => String(c.name).toUpperCase()));
    const overlaps = dependencies.filter(old => {
      if (old.kind !== 'coating-response') return old.name.toLowerCase() === dep.name.toLowerCase();
      const prior: any = parseCoatingResponse(old.text);
      return (
        old.name.toLowerCase() === dep.name.toLowerCase() ||
        (prior.coatings ?? []).some((c: any) => names.has(String(c.name).toUpperCase()))
      );
    });
    for (const old of overlaps)
      if (old.kind !== 'coating-response')
        throw new Error(`${dep.name}: a different supporting file already uses this name.`);
    const candidates = [...overlaps, dep].map(file => ({
      file,
      data: comparison(parseCoatingResponse(file.text)),
    }));
    const winner = candidates.find(candidate =>
      candidates.every(other => containsResponse(candidate.data, other.data)),
    );
    if (!winner)
      throw new Error(
        `${dep.name} conflicts with the loaded response package. The loaded calibration was kept. Open a separate project to use different response measurements.`,
      );
    if (winner.file !== dep)
      warnings.push(
        `${winner.file.name}: kept the loaded response package; the selected file adds no new calibration coverage.`,
      );
    dependencies = [...dependencies.filter(old => !overlaps.includes(old)), winner.file];
  }
  return {dependencies, warnings};
}
