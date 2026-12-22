/** End-face dimensions are in micrometres, independently of the system units. */
export type FiberLayout = 'round' | 'hexagonal' | 'line' | 'rectangle' | 'ring' | 'custom';
export type FiberRole = 'emitter' | 'collector' | 'inactive';
export type FiberCladding = {diameterUm: number; index: number};
export type FiberCore = {
  id: string;
  xUm: number;
  yUm: number;
  role: FiberRole;
  diameterUm: number;
  coreIndex: number;
  cladding: FiberCladding[];
  na: number;
  naMode: 'specified' | 'indices';
  powerW: number;
  rays: number;
  wavelength: number;
};
export type FiberBundleSpec = {
  version: 1;
  layout: FiberLayout;
  pitchUm: number;
  columns: number;
  cores: FiberCore[];
  angular: 'uniform-radiance' | 'uniform-solid-angle';
  detectorPixels: number;
};
export type FiberBundle = {spec: FiberBundleSpec; anchor: number; coreObjects: Record<string, number>};
export const fiberNA = (c: FiberCore) =>
  c.naMode === 'indices'
    ? Math.sqrt(Math.max(0, c.coreIndex ** 2 - (c.cladding[0]?.index ?? c.coreIndex) ** 2))
    : c.na;
export const fiberLayoutNames: Record<FiberLayout, string> = {
  round: 'Round',
  hexagonal: 'Hexagonal',
  line: 'Line',
  rectangle: 'Rectangular',
  ring: 'Ring',
  custom: 'Custom',
};
export const fiberOuterDiameter = (c: FiberCore) => c.cladding.at(-1)?.diameterUm ?? c.diameterUm;
const finite = (v: number) => typeof v === 'number' && Number.isFinite(v);
export function fiberLayoutPoints(
  layout: FiberLayout,
  count: number,
  pitchUm: number,
  columns = 1,
): [number, number][] {
  if (!Number.isSafeInteger(count) || count < 1 || count > 4096) throw new Error('Use 1–4,096 cores.');
  if (!finite(pitchUm) || pitchUm <= 0) throw new Error('Core spacing must be positive.');
  if (!Number.isSafeInteger(columns) || columns < 1 || columns > 4096)
    throw new Error('Use a positive whole number of columns.');
  let points: [number, number][] = [];
  if (layout === 'line') points = Array.from({length: count}, (_, i) => [(i - (count - 1) / 2) * pitchUm, 0]);
  else if (layout === 'ring') {
    const r = count === 1 ? 0 : pitchUm / (2 * Math.sin(Math.PI / count));
    points = Array.from({length: count}, (_, i) => [
      r * Math.cos((2 * Math.PI * i) / count),
      r * Math.sin((2 * Math.PI * i) / count),
    ]);
  } else if (layout === 'rectangle') {
    const cols = Math.min(count, columns),
      rows = Math.ceil(count / cols);
    points = Array.from({length: count}, (_, i) => [
      ((i % cols) - (cols - 1) / 2) * pitchUm,
      (Math.floor(i / cols) - (rows - 1) / 2) * pitchUm,
    ]);
  } else if (layout === 'round' || layout === 'hexagonal') {
    // Enumerate complete hexagonal shells; round packing selects the closest
    // lattice sites to the centre, while hexagonal packing preserves shell order.
    const lattice: {q: number; r: number; shell: number; angle: number}[] = [];
    const limit = Math.ceil(Math.sqrt(count)) + 1;
    for (let q = -limit; q <= limit; q++)
      for (let r = -limit; r <= limit; r++) {
        const shell = Math.max(Math.abs(q), Math.abs(r), Math.abs(q + r));
        lattice.push({q, r, shell, angle: Math.atan2((r * Math.sqrt(3)) / 2, q + r / 2)});
      }
    lattice.sort((a, b) => {
      const metric = (p: typeof a) => (layout === 'round' ? p.q * p.q + p.q * p.r + p.r * p.r : p.shell);
      return metric(a) - metric(b) || a.angle - b.angle || a.q - b.q || a.r - b.r;
    });
    points = lattice
      .slice(0, count)
      .map(({q, r}) => [(q + r / 2) * pitchUm, ((r * Math.sqrt(3)) / 2) * pitchUm]);
  } else throw new Error('Custom layouts retain the individual core positions.');
  return points;
}
export function makeFiberBundle(
  layout: FiberLayout = 'round',
  count = 7,
  pitchUm = 150,
  columns = 4,
): FiberBundleSpec {
  const points = fiberLayoutPoints(layout, count, pitchUm, columns);
  return {
    version: 1,
    layout,
    pitchUm,
    columns,
    angular: 'uniform-radiance',
    detectorPixels: 16,
    cores: points.map(([xUm, yUm], i) => ({
      id: `core-${i + 1}`,
      xUm,
      yUm,
      role: 'emitter',
      diameterUm: 100,
      coreIndex: 1.46,
      cladding: [{diameterUm: 125, index: 1.4433294842154978}],
      na: 0.22,
      naMode: 'specified',
      powerW: 0.001,
      rays: 10000,
      wavelength: 1,
    })),
  };
}
export function rearrangeFiberBundle(
  spec: FiberBundleSpec,
  layout: FiberLayout,
  count: number,
  pitchUm: number,
  columns: number,
): FiberBundleSpec {
  if (layout === 'custom') {
    if (count !== spec.cores.length) throw new Error('Add or remove cores before editing a custom layout.');
    return {...spec, layout, pitchUm, columns};
  }
  const points = fiberLayoutPoints(layout, count, pitchUm, columns),
    template = spec.cores[0] ?? makeFiberBundle('line', 1).cores[0];
  const ids = new Set(spec.cores.map(c => c.id));
  let suffix = 1;
  const freshId = () => {
    while (ids.has(`core-${suffix}`)) suffix++;
    const id = `core-${suffix++}`;
    ids.add(id);
    return id;
  };
  return {
    ...spec,
    layout,
    pitchUm,
    columns,
    cores: points.map(([xUm, yUm], i) => ({
      ...structuredClone(spec.cores[i] ?? template),
      id: spec.cores[i]?.id ?? freshId(),
      xUm,
      yUm,
    })),
  };
}
export function validateFiberBundle(spec: FiberBundleSpec): void {
  if (
    !spec ||
    spec.version !== 1 ||
    !Object.hasOwn(fiberLayoutNames, spec.layout) ||
    !Array.isArray(spec.cores) ||
    spec.cores.length < 1 ||
    spec.cores.length > 4096
  )
    throw new Error('Invalid fiber bundle.');
  if (!finite(spec.pitchUm) || spec.pitchUm <= 0 || !Number.isSafeInteger(spec.columns) || spec.columns < 1)
    throw new Error('Invalid bundle spacing or columns.');
  if (
    !['uniform-radiance', 'uniform-solid-angle'].includes(spec.angular) ||
    !Number.isSafeInteger(spec.detectorPixels) ||
    spec.detectorPixels < 1 ||
    spec.detectorPixels > 512 ||
    spec.cores.filter(c => c.role === 'collector').length * spec.detectorPixels ** 2 > 4194304
  )
    throw new Error('Use 1–512 detector pixels per side, with at most 4,194,304 pixels across the bundle.');
  const ids = new Set<string>();
  for (const c of spec.cores) {
    if (!c || typeof c.id !== 'string' || !c.id || /[\r\n\0]/.test(c.id) || ids.has(c.id))
      throw new Error('Each core needs a unique identity.');
    ids.add(c.id);
    if (
      !['emitter', 'collector', 'inactive'].includes(c.role) ||
      ![c.xUm, c.yUm, c.diameterUm, c.coreIndex, c.na, c.powerW].every(finite) ||
      c.diameterUm <= 0 ||
      c.coreIndex <= 0 ||
      c.na < 0 ||
      c.na >= c.coreIndex ||
      c.powerW < 0 ||
      !Number.isSafeInteger(c.rays) ||
      c.rays < 1 ||
      c.rays > 2 ** 30 ||
      !Number.isSafeInteger(c.wavelength) ||
      c.wavelength < 0
    )
      throw new Error(`${c.id}: invalid geometry or optical settings.`);
    if (!Array.isArray(c.cladding) || c.cladding.length > 16)
      throw new Error(`${c.id}: use up to 16 cladding layers.`);
    let outer = c.diameterUm;
    for (const layer of c.cladding) {
      if (
        !layer ||
        !finite(layer.diameterUm) ||
        !finite(layer.index) ||
        layer.diameterUm <= outer ||
        layer.index <= 0
      )
        throw new Error(
          `${c.id}: cladding diameters must increase outwards, with positive refractive indices.`,
        );
      outer = layer.diameterUm;
    }
    if (
      !['specified', 'indices'].includes(c.naMode) ||
      (c.naMode === 'indices' && (!c.cladding.length || c.cladding[0].index >= c.coreIndex)) ||
      !finite(fiberNA(c))
    )
      throw new Error(`${c.id}: index-derived NA needs a core index greater than its first cladding index.`);
  }
  for (let i = 0; i < spec.cores.length; i++)
    for (let j = 0; j < i; j++) {
      const a = spec.cores[i],
        b = spec.cores[j],
        distance = Math.hypot(a.xUm - b.xUm, a.yUm - b.yUm),
        minimum = (fiberOuterDiameter(a) + fiberOuterDiameter(b)) / 2;
      if (distance < minimum - Math.max(1e-9, minimum * 1e-12))
        throw new Error(`${a.id} and ${b.id}: cladding overlaps. Increase spacing or reduce diameters.`);
    }
}
