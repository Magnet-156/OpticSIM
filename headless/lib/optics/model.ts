export type Issue = {
  severity: 'error' | 'warning' | 'info';
  message: string;
  surface?: number;
  record?: string;
};
export type Surface = {
  id: string;
  type: string;
  comment: string;
  radius: number;
  thickness: number | 'Infinity';
  material: string;
  semiDiameter: number;
  conic: number;
  params: number[];
  stop: boolean;
  aperture: {
    type: 'none' | 'circular' | 'rectangular' | 'elliptical';
    min: number;
    max: number;
    x: number;
    y: number;
  };
  raw: string[];
};
export type Glass = {
  name: string;
  catalog: string;
  formula: number;
  coefficients: number[];
  nd: number;
  vd: number;
  min: number;
  max: number;
  transmission: number[][];
  thermal: number[];
  raw: string[];
};
export type NscObject = {
  index: number;
  surface: number;
  type: string;
  comment: string;
  raw: string[];
  parameters: {index: string; value: string; extra: string[]}[];
};
export type OpticalSource = {name: string; text: string; encoding: string; bom?: boolean};
export type OpticalDependency = {
  scope?: 'prescription';
  name: string;
  text: string;
  originalText?: string;
  encoding: string;
  kind: 'polygon' | 'coatings' | 'encrypted-coating' | 'coating-response' | 'gradient9' | 'data';
};
export type ComponentOpticalData = {glasses: Glass[]; dependencies: OpticalDependency[]};
export type ComponentMaterialBinding = {kind: 'glass' | 'gradient9'; name: string; activeName: string};
export type NscComponent = {
  id: string;
  name: string;
  objects: number[];
  fiberBundle?: import('./fiber-bundle-layout.ts').FiberBundle;
  constituents?: NscComponent[];
  source?: OpticalSource;
  coatingMode?: 'uncoated';
  opticalData?: ComponentOpticalData;
  materialBindings?: ComponentMaterialBinding[];
};
export type Design = {
  coherent?: import('./coherent-model.ts').CoherentSettings;
  motion?: import('./motion.ts').MotionSettings;
  opticalAnalysis?: import('./optical-analysis.ts').OpticalAnalysis;
  nscPlacementExpressions?: Record<string, import('./placement-expressions.ts').NscPlacementExpression>;
  nscSourceSeeds?: Record<string, number>;
  opticalGraph?: import('./optical-graph-model.ts').OpticalGraph;
  nscComponents?: NscComponent[];
  nscCoatingRestore?: Record<string, string>;
  nscWorkspace?: import('./nsc-workspace.ts').NscWorkspaceSettings;
  format: 'optical-workbench';
  version: 1;
  mode?: 'SEQ' | 'NSC' | 'MIXED';
  objects?: NscObject[];
  companions?: {name: string; size: number}[];
  name: string;
  units: string;
  aperture: {type: string; value: number};
  fields: {x: number; y: number; weight: number}[];
  fieldType: number;
  wavelengths: {value: number; weight: number}[];
  primary: number;
  aiming: string;
  surfaces: Surface[];
  glasses: Glass[];
  issues: Issue[];
  catalogs: string[];
  source?: OpticalSource;
  originalSource?: OpticalSource;
  dependencies?: OpticalDependency[];
  header: string[];
};
export function textDesignMode(text: string): 'SEQ' | 'NSC' | 'MIXED' {
  if (/^\s*MODE\s+NSC\b/im.test(text)) return 'NSC';
  if (/^\s*(?:TYPE\s+NONSEQCO|NSOH\s+)\b/im.test(text)) return 'MIXED';
  return 'SEQ';
}
export function designMode(d: Design): 'SEQ' | 'NSC' | 'MIXED' {
  const retained = textDesignMode(d.source?.text ?? '');
  if (retained !== 'SEQ') return retained;
  if (d.mode === 'NSC' || d.mode === 'MIXED') return d.mode;
  if (d.objects?.length || d.surfaces.some(s => s.type.toUpperCase() === 'NONSEQCO')) return 'MIXED';
  return textDesignMode(d.header.join('\n'));
}
export const unitScale: Record<string, number> = {MM: 1, CM: 10, M: 1000, IN: 25.4, INCH: 25.4};
export const surfaceTypes: Record<string, string> = {
  STANDARD: 'Standard',
  EVENASPH: 'Even asphere',
  ODDASPHE: 'Odd asphere',
  COORDBRK: 'Coordinate break',
  TOROIDAL: 'Toroidal',
  BICONICX: 'Biconic',
  PARAXIAL: 'Paraxial (ideal lens)',
  IRREGULA: 'Irregular',
};
export const blankSurface = (id = crypto.randomUUID()): Surface => ({
  id,
  type: 'STANDARD',
  comment: '',
  radius: 0,
  thickness: 10,
  material: 'AIR',
  semiDiameter: 12.5,
  conic: 0,
  params: Array(8).fill(0),
  stop: false,
  aperture: {type: 'none', min: 0, max: 12.5, x: 12.5, y: 12.5},
  raw: [],
});
export function exampleDesign(kind = 'singlet'): Design {
  const make = (id: string, extra: Partial<Surface>) => ({...blankSurface(id), ...extra});
  const base: Design = {
    format: 'optical-workbench',
    version: 1,
    name: 'Biconvex singlet',
    units: 'MM',
    aperture: {type: 'EPD', value: 10},
    fieldType: 0,
    fields: [
      {x: 0, y: 0, weight: 1},
      {x: 0, y: 3, weight: 1},
    ],
    wavelengths: [
      {value: 0.4861327, weight: 1},
      {value: 0.5875618, weight: 1},
      {value: 0.6562725, weight: 1},
    ],
    primary: 1,
    aiming: 'paraxial',
    surfaces: [],
    glasses: [],
    issues: [],
    catalogs: ['SCHOTT'],
    header: [],
  };
  base.surfaces = [
    make('object', {comment: 'Object at infinity', thickness: 'Infinity'}),
    make('s1', {comment: 'Crown glass · front', radius: 50, thickness: 5, material: 'N-BK7', stop: true}),
    make('s2', {comment: 'Crown glass · back', radius: -50, thickness: 46.6333}),
    make('image', {comment: 'Image', thickness: 0, semiDiameter: 10}),
  ];
  if (kind === 'doublet') {
    base.name = 'Achromatic doublet';
    base.surfaces = [
      base.surfaces[0],
      make('s1', {radius: 30, thickness: 4, material: 'N-BK7', stop: true, comment: 'Crown'}),
      make('s2', {radius: -20, thickness: 2, material: 'N-F2', comment: 'Flint'}),
      make('s3', {radius: -80, thickness: 49.3}),
      base.surfaces[3],
    ];
  }
  if (kind === 'mirror') {
    base.name = 'Parabolic mirror';
    base.fields = [{x: 0, y: 0, weight: 1}];
    base.surfaces = [
      base.surfaces[0],
      make('s1', {
        radius: -100,
        conic: -1,
        material: 'MIRROR',
        thickness: -50,
        stop: true,
        comment: 'Paraboloid',
      }),
      base.surfaces[3],
    ];
  }
  if (kind === 'new') {
    base.name = 'Untitled optical system';
    base.fields = [{x: 0, y: 0, weight: 1}];
    base.surfaces = [base.surfaces[0], make('s1', {stop: true, thickness: 50}), base.surfaces[3]];
  }
  return base;
}
export function validateDesign(d: Design): Issue[] {
  const issues = [...d.issues];
  const err = (message: string, surface?: number) => issues.push({severity: 'error', message, surface});
  if (designMode(d) !== 'SEQ') {
    err(
      'This design uses the separate non-sequential workspace. Its simulation readiness is checked there; the sequential solver cannot trace it.',
    );
    return issues.filter((x, i, a) => a.findIndex(y => y.message === x.message) === i);
  }
  if (!unitScale[d.units]) err(`Unsupported lens units: ${d.units}.`);
  if (d.surfaces.length < 3 || d.surfaces.length > 300)
    err('A system must contain an object, an image, and 1–298 intermediate surfaces.');
  if (!['EPD', 'imageFNO', 'paraxialImageFNO', 'objectNA'].includes(d.aperture.type))
    err(`Aperture specification ${d.aperture.type} is not supported.`);
  if (!Number.isFinite(d.aperture.value) || d.aperture.value <= 0)
    err('System aperture must be positive and finite.');
  if (![0, 1].includes(d.fieldType))
    err('Only angle and object-height fields have verified import handling.');
  if (d.fields.length < 1 || d.fields.length > 25) err('Specify 1–25 fields.');
  if (d.wavelengths.length < 1 || d.wavelengths.length > 24 || !d.wavelengths[d.primary])
    err('Specify 1–24 wavelengths and a valid primary wavelength.');
  d.wavelengths.forEach(w => {
    if (!Number.isFinite(w.value) || w.value <= 0 || !Number.isFinite(w.weight) || w.weight < 0)
      err('Wavelengths must be positive, with nonnegative weights.');
  });
  if (!d.wavelengths.some(w => w.weight > 0)) err('At least one wavelength needs a positive weight.');
  d.fields.forEach(f => {
    if (
      ![f.x, f.y, f.weight].every(Number.isFinite) ||
      f.weight < 0 ||
      (d.fieldType === 0 && Math.hypot(f.x, f.y) >= 89)
    )
      err('Invalid field coordinate or weight.');
  });
  if (d.surfaces.filter(s => s.stop).length !== 1) err('Choose exactly one aperture stop.');
  let direction = 1;
  d.surfaces.forEach((s, i) => {
    if (!surfaceTypes[s.type]) err(`Surface ${i}: ${s.type} is not yet implemented.`, i);
    if (![s.radius, s.conic, s.semiDiameter, ...s.params].every(Number.isFinite) || s.semiDiameter < 0)
      err(`Surface ${i}: invalid numerical value.`, i);
    if (s.thickness === 'Infinity' && i !== 0)
      err(`Surface ${i}: an infinite gap is only supported at the object.`, i);
    if (s.thickness !== 'Infinity' && !Number.isFinite(s.thickness))
      err(`Surface ${i}: thickness must be finite.`, i);
    if (s.stop && (i === 0 || i === d.surfaces.length - 1 || s.type === 'COORDBRK'))
      err('The stop must be a physical intermediate surface.', i);
    if (!['none', 'circular', 'rectangular', 'elliptical'].includes(s.aperture.type))
      err(`Surface ${i}: unsupported aperture type.`, i);
    if (s.type === 'COORDBRK' && (i === 0 || i === d.surfaces.length - 1))
      err('Coordinate breaks cannot be the object or image.', i);
    if (s.type === 'COORDBRK' && s.params.slice(6).some(v => v !== 0))
      err('Unsupported coordinate-break parameters.', i);
    if (s.type === 'STANDARD' && s.params.some(v => v !== 0))
      err('Standard surfaces cannot contain active extra parameters.', i);
    if (['EVENASPH', 'ODDASPHE'].includes(s.type) && s.params.slice(8).some(v => v !== 0))
      err('Asphere parameters above order 8 are not supported.', i);
    if (
      (s.type === 'EVENASPH' && s.params[0] !== 0) ||
      (s.type === 'ODDASPHE' && (s.params[0] !== 0 || s.params[1] !== 0))
    )
      err(
        'Linear/quadratic aspheric departures need corrected paraxial pupil handling before simulation.',
        i,
      );
    if (s.type === 'TOROIDAL' && s.params[1] !== 0)
      err(
        'A toroidal y^2 term (parameter 2) changes the paraxial curvature; put it in the radius instead.',
        i,
      );
    if (s.type === 'BICONICX' && s.params.slice(2).some(v => v !== 0))
      err('Biconic parameters above 2 (x radius, x conic) are not used and must be zero.', i);
    // 0.18.0: standard Irregular surface. The terms are normalised to the semi-diameter.
    if (s.type === 'IRREGULA') {
      if (!(s.semiDiameter > 0))
        err('An irregular surface needs a fixed positive semi-diameter: its terms are normalised to it.', i);
      if (i === d.surfaces.length - 1) err('The image surface cannot be an irregular surface.', i);
      if (s.params.slice(8).some(v => v !== 0))
        err('Irregular surfaces have eight parameters (PARM 1-8).', i);
      if (s.params.slice(2, 4).some(v => Math.abs(v) >= 90))
        err('Irregular surface tilts must be smaller than 90 degrees.', i);
    }
    if (s.type === 'PARAXIAL') {
      if (i === d.surfaces.length - 1) err('The image surface cannot be a paraxial (ideal lens) surface.', i);
      if (s.params[0] === 0)
        err('A paraxial (ideal lens) surface needs a nonzero focal length (parameter 1).', i);
      if (s.params.slice(2).some(v => v !== 0) || s.radius !== 0 || s.conic !== 0)
        err(
          'A paraxial (ideal lens) surface has only a focal length and an OPD mode; set radius, conic and other parameters to zero.',
          i,
        );
      const before = d.surfaces.slice(0, i).findLast(p => p.type !== 'COORDBRK');
      if (s.material !== 'AIR' || (before && before.material !== 'AIR'))
        err('A paraxial (ideal lens) surface must have air on both sides.', i);
    }
    if (i === 0 && (s.type !== 'STANDARD' || s.radius !== 0 || s.conic !== 0))
      err('Only planar object surfaces are supported.', i);
    if (i === d.surfaces.length - 1 && s.thickness !== 0) err('Image surface thickness must be zero.', i);
    if (s.type === 'COORDBRK' && s.material !== 'AIR')
      err('A coordinate break cannot change the material.', i);
    if (s.material === 'MIRROR') direction *= -1;
    if (
      i > 0 &&
      i < d.surfaces.length - 1 &&
      s.type !== 'COORDBRK' &&
      typeof s.thickness === 'number' &&
      s.thickness * direction < -1e-10
    )
      err(`Surface ${i}: virtual propagation is not yet validated.`, i);
    if (s.type === 'COORDBRK' && s.params.slice(2, 5).some(v => v !== 0))
      issues.push({
        severity: 'warning',
        message:
          'Tilted geometry uses exact coordinate transforms; centered paraxial and scalar diffraction analyses are disabled.',
        surface: i,
      });
    if (
      s.aperture.type !== 'none' &&
      (!Object.values(s.aperture)
        .filter(v => typeof v === 'number')
        .every(v => Number.isFinite(v) && v >= 0) ||
        s.aperture.max <= s.aperture.min ||
        s.aperture.x <= 0 ||
        s.aperture.y <= 0)
    )
      err(`Surface ${i}: invalid clear aperture.`, i);
  });
  if (d.aperture.type === 'objectNA' && d.surfaces[0]?.thickness === 'Infinity')
    err('Object numerical aperture requires a finite object.');
  if (d.aperture.type === 'paraxialImageFNO')
    err(
      'Paraxial working F-number conversion is not yet verified; retain the original setting until its entrance pupil is established.',
    );
  if (d.aperture.type === 'imageFNO' && d.surfaces[0]?.thickness !== 'Infinity')
    err('F-number apertures for finite objects need additional validation.');
  if (!['paraxial', 'robust'].includes(d.aiming)) err('Unsupported ray-aiming mode.');
  if (d.surfaces[0]?.thickness === 'Infinity' && d.fieldType === 1)
    err('Object-height fields require a finite object distance.');
  if (typeof d.surfaces[0]?.thickness === 'number' && d.surfaces[0].thickness <= 0)
    err('Finite object distance must be positive.');
  if (d.surfaces[0]?.thickness !== 'Infinity' && d.fieldType === 0)
    err('Finite objects currently require object-height fields.');
  return issues.filter(
    (x, i, a) => a.findIndex(y => y.message === x.message && y.surface === x.surface) === i,
  );
}
export function decodeOpticalFile(bytes: Uint8Array): {text: string; encoding: string; bom: boolean} {
  let encoding = 'utf-8';
  if (bytes[0] === 255 && bytes[1] === 254) encoding = 'utf-16le';
  else if (bytes[0] === 254 && bytes[1] === 255) encoding = 'utf-16be';
  else if (bytes.length > 4 && bytes[1] === 0 && bytes[3] === 0) encoding = 'utf-16le';
  let text: string;
  try {
    text = new TextDecoder(encoding, {fatal: true}).decode(bytes);
  } catch (error) {
    if (encoding !== 'utf-8' || (bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191)) throw error;
    encoding = 'windows-1252';
    text = new TextDecoder(encoding, {fatal: true}).decode(bytes);
  }
  text = text.replace(/^\uFEFF/, '');
  if (text.includes('\0') || /[\x01-\x08\x0B\x0C\x0E-\x1F]/.test(text))
    throw new Error(
      'This is a binary or unsupported file. Binary ZOS files must first be exported as text ZMX.',
    );
  const bom =
    (bytes[0] === 255 && bytes[1] === 254) ||
    (bytes[0] === 254 && bytes[1] === 255) ||
    (bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191);
  return {text, encoding, bom};
}
export function encodeOpticalSource(source: OpticalSource): Uint8Array {
  const {text, encoding, bom} = source;
  if (encoding === 'utf-16le' || encoding === 'utf-16be') {
    const bytes = new Uint8Array(text.length * 2 + (bom ? 2 : 0));
    const view = new DataView(bytes.buffer);
    const little = encoding === 'utf-16le';
    if (bom) view.setUint16(0, 0xfeff, little);
    for (let i = 0; i < text.length; i++) view.setUint16(i * 2 + (bom ? 2 : 0), text.charCodeAt(i), little);
    return bytes;
  }
  if (encoding === 'windows-1252') {
    const decoder = new TextDecoder('windows-1252'),
      table = new Map(Array.from({length: 256}, (_, i) => [decoder.decode(Uint8Array.of(i)), i] as const)),
      bytes: number[] = [];
    for (const character of text) {
      const byte = table.get(character);
      if (byte === undefined)
        throw new Error(
          'This text cannot be represented in the original Windows-1252 encoding. Save the project to preserve it.',
        );
      bytes.push(byte);
    }
    return Uint8Array.from(bytes);
  }
  if (encoding !== 'utf-8') throw new Error(`Cannot reproduce source encoding ${encoding}.`);
  const body = new TextEncoder().encode(text);
  if (!bom) return body;
  const bytes = new Uint8Array(body.length + 3);
  bytes.set([239, 187, 191]);
  bytes.set(body, 3);
  return bytes;
}
