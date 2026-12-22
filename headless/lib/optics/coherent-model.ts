import type {Design, NscObject} from './model.ts';
import {componentFrames} from './component-placement.ts';
import {modelMillimetres} from './detector-edit.ts';
import {nscPlacement} from './nsc-edit.ts';

/** Explicit native ideal interfaces. Imported power tables never imply phase. */
export type CoherentSettings = {
  version: 1;
  mode: 'ideal-michelson';
  source: number;
  splitter: number;
  mirrors: [number, number];
  detectors: number[];
  edgeSamples: 2 | 4 | 8;
};
export const coherentAssumptions = [
  'Monochromatic, fully coherent scalar plane wave with common polarization; near-normal detector incidence (within 1°).',
  'Air paths, flat ideal mirrors and a zero-thickness lossless 50/50 splitter: t = 1/√2, r = i/√2, mirror r = −1. Imported coating tables are not used.',
  'Finite rectangular apertures with geometric clipping. No aperture diffraction, lens focusing, dispersion, finite coherence length or vector polarization propagation.',
  'The return-port monitor observes only returning light without absorbing the incident beam.',
  'Pixels integrate the interference fringes; aperture edges use spatial quadrature. Image brightness uses a fixed incident-irradiance scale.',
];
export function validateCoherentSettings(value: unknown): asserts value is CoherentSettings {
  const c = value as CoherentSettings;
  if (
    !c ||
    c.version !== 1 ||
    c.mode !== 'ideal-michelson' ||
    !Array.isArray(c.mirrors) ||
    c.mirrors.length !== 2 ||
    !Array.isArray(c.detectors) ||
    c.detectors.length < 1 ||
    c.detectors.length > 2 ||
    ![2, 4, 8].includes(c.edgeSamples)
  )
    throw new Error('Invalid coherent Michelson settings.');
  const ids = [c.source, c.splitter, ...c.mirrors, ...c.detectors];
  if (ids.some(n => !Number.isSafeInteger(n) || n < 1) || new Set(ids).size !== ids.length)
    throw new Error('Choose a different existing object for each coherent optical role.');
}
export function remapCoherent(
  c: CoherentSettings | undefined,
  map: Map<number, number>,
): CoherentSettings | undefined {
  if (!c) return;
  const get = (id: number) => map.get(id) ?? -1;
  // A removed optical role deliberately stays invalid, never rebinds to a new object.
  return {
    ...c,
    source: get(c.source),
    splitter: get(c.splitter),
    mirrors: c.mirrors.map(get) as [number, number],
    detectors: c.detectors.map(get),
  };
}
const param = (o: NscObject, n: number) =>
  Number(o.parameters.find(p => Number(p.index) === n)?.value.replace(/[dD]/, 'e'));
export function prepareCoherentScene(design: Design, options: any = {}) {
  const c = design.coherent;
  validateCoherentSettings(c);
  if (design.mode !== 'NSC') throw new Error('Coherent Michelson mode requires a component system.');
  const ids = new Set([c.source, c.splitter, ...c.mirrors, ...c.detectors]);
  const extra = design.objects?.find(o => !ids.has(o.index) && o.type !== 'NSC_NULL');
  if (extra)
    throw new Error(
      `Object ${extra.index}: this coherent mode supports only the assigned source, flat splitter, mirrors and detectors. Use the ordinary ray tracer for lens systems.`,
    );
  const frames = componentFrames(design),
    scale = modelMillimetres(design);
  const object = (id: number, type: string) => {
    const o = design.objects?.find(o => o.index === id);
    if (!o || o.type !== type)
      throw new Error(
        `Coherent role #${id} needs ${type === 'NSC_RBLK' ? 'a flat rectangular optic' : type === 'NSC_DETE' ? 'a rectangular detector' : 'a plane-wave source'}.`,
      );
    if (nscPlacement(o).inside) throw new Error('Coherent Michelson paths must be in air.');
    return o;
  };
  const plane = (id: number, type = 'NSC_RBLK') => {
    const o = object(id, type),
      f = frames.get(id)!;
    if (type === 'NSC_RBLK' && (param(o, 3) !== 0 || [6, 7, 8, 9].some(n => param(o, n) !== 0)))
      throw new Error(`Object ${id}: the ideal coherent interface must be a flat zero-thickness plane.`);
    const w = param(o, type === 'NSC_SR2A' ? 6 : 1) * scale,
      h = param(o, type === 'NSC_SR2A' ? 7 : 2) * scale;
    if (!(w > 0 && h > 0 && Number.isFinite(w + h)))
      throw new Error(`Object ${id}: use positive finite aperture half widths.`);
    return {
      object: id,
      name: o.comment || `Object ${id}`,
      origin: f.origin,
      u: f.rotation.map(r => r[0]),
      v: f.rotation.map(r => r[1]),
      normal: f.rotation.map(r => r[2]),
      halfWidth: w,
      halfHeight: h,
    };
  };
  const sourceObject = object(c.source, 'NSC_SR2A'),
    sourcePlane = plane(c.source, 'NSC_SR2A'),
    wave = param(sourceObject, 4),
    power = param(sourceObject, 3);
  if (
    !Number.isInteger(wave) ||
    wave < 1 ||
    !design.wavelengths[wave - 1] ||
    design.wavelengths[wave - 1].value <= 0
  )
    throw new Error('Choose one positive source wavelength for coherent tracing.');
  if (param(sourceObject, 8) !== 0 || param(sourceObject, 9) !== 0 || param(sourceObject, 10) !== 0)
    throw new Error('Coherent mode requires a rectangular plane-wave source with zero angular spread.');
  if (!Number.isFinite(power) || power <= 0) throw new Error('Use positive finite source power.');
  const enabled = options.sources?.find((s: any) => s.object === c.source)?.rays !== 0;
  if (!enabled) throw new Error('Enable the coherent source before calculating its field.');
  const source = {
    ...sourcePlane,
    d: sourcePlane.normal,
    power: enabled ? power : 0,
    wavelengthMm: design.wavelengths[wave - 1].value * 0.001,
  };
  const splitter = plane(c.splitter),
    mirrors = c.mirrors.map(id => plane(id));
  const detectors = c.detectors.map(id => {
    const p = plane(id, 'NSC_DETE'),
      o = object(id, 'NSC_DETE'),
      pixelsX = param(o, 3),
      pixelsY = param(o, 4);
    if (
      ![pixelsX, pixelsY].every(n => Number.isSafeInteger(n) && n >= 1 && n <= 2048) ||
      pixelsX * pixelsY > 1048576
    )
      throw new Error('Coherent detectors support up to 1,048,576 pixels each (maximum 2048 per axis).');
    return {
      ...p,
      width: 2 * p.halfWidth,
      height: 2 * p.halfHeight,
      pixelsX,
      pixelsY,
      frontOnly: param(o, 10) === 1,
    };
  });
  return {source, splitter, mirrorA: mirrors[0], mirrorB: mirrors[1], detectors, edgeSamples: c.edgeSamples};
}
export function coherentGeometry(design: Design) {
  const frames = componentFrames(design),
    s = modelMillimetres(design);
  return (design.objects ?? []).map(o => {
    const f = frames.get(o.index)!,
      w = (param(o, o.type === 'NSC_SR2A' ? 6 : 1) || 1) * s,
      h = (param(o, o.type === 'NSC_SR2A' ? 7 : 2) || 1) * s;
    const point = (x: number, y: number) =>
      f.origin.map((v, i) => v + f.rotation[i][0] * x + f.rotation[i][1] * y);
    return {
      object: o.index,
      type: o.type,
      comment: o.comment,
      ...f,
      references: [{label: 'Optical plane', point: f.origin}],
      lines: [[point(-w, -h), point(w, -h), point(w, h), point(-w, h), point(-w, -h)]],
    };
  });
}
export function coherentAudit(design: Design, options: any = {}) {
  let scene;
  const issues: {message: string}[] = [];
  try {
    scene = prepareCoherentScene(design, options);
  } catch (e) {
    issues.push({message: e instanceof Error ? e.message : String(e)});
  }
  let geometry: ReturnType<typeof coherentGeometry> = [];
  try {
    geometry = coherentGeometry(design);
  } catch (e) {
    if (!issues.length) issues.push({message: String(e)});
  }
  return {
    issues,
    warnings: coherentAssumptions,
    repairs: [],
    materials: [],
    geometry,
    sources: scene
      ? [{object: scene.source.object, name: scene.source.name, rays: 0, power: scene.source.power}]
      : [],
    coherent: true,
  };
}
