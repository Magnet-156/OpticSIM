import {carryPlacementExpressions} from './placement-expression-carry.ts';
import {carryNscSourceSeeds} from './source-seeds.ts';
import {
  decodeOpticalFile,
  designMode,
  unitScale,
  type Design,
  type Glass,
  type OpticalSource,
  type NscComponent,
  type ComponentMaterialBinding,
} from './model.ts';
import {parseAgf, parseZmx} from './files.ts';
import {extractZarFiles} from './zar.ts';
import {componentSourceKey, glassPhysicsKey} from './component-identity.ts';
import {isGradientData, hasGradientMaterial} from './component-data.ts';
import {selectGradient9, renameGradient9} from './gradient-data.ts';
import {nscPlacement} from './nsc-edit.ts';

export type ComponentInput = {name: string; arrayBuffer: () => Promise<ArrayBuffer>};
type Dependency = NonNullable<Design['dependencies']>[number];
type PartSurface = {
  index: number;
  type: string;
  comment: string;
  curvature: number;
  conic: number;
  thickness: number;
  material: string;
  radius: number;
  rectangle?: [number, number];
  params: number[];
  coating: string;
  raw: string[];
};
export type ComponentElement = {
  type: 'NSC_SLEN' | 'NSC_EVAS' | 'NSC_GRIN9' | 'NSC_CYLENS';
  coatings?: [string, string];
  material: string;
  comment: string;
  zMm: number;
  parameters: number[];
  lengthPowers: number[];
  surfaceIndices: [number, number];
};
export type ComponentImportBundle = {
  name: string;
  source: OpticalSource;
  lengthMm: number;
  elements: ComponentElement[];
  glasses: Glass[];
  dependencies: Dependency[];
  requiredMaterials: string[];
  catalogs: string[];
  notes: string[];
  archiveEntries: {name: string; size: number}[];
};
const fail = (message: string): never => {
  throw new Error(message);
};
const number = (s: string | undefined) => {
  if (s === undefined || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?$/.test(s))
    return fail(`Invalid component number: ${s}`);
  const n = Number(s.replace(/[dD]/, 'e'));
  return Number.isFinite(n) ? n : fail('Component dimensions must be finite.');
};
const words = (s: string) => s.trim().split(/\s+/);
const blankMaterial = (s: string) =>
  ['', 'AIR', '___BLANK', 'BLANK'].includes(s.toUpperCase()) ? 'AIR' : s.toUpperCase();
const zeros = (a: string[]) => a.every(x => x === '""' || number(x) === 0);
const bytesEqual = (a: Uint8Array, b: Uint8Array) => {
  const x = decodeOpticalFile(a),
    y = decodeOpticalFile(b);
  if (componentSourceKey(x.text) === componentSourceKey(y.text)) return true;
  try {
    return (
      partPhysicsKey(parsePart({name: 'paired.zmx', ...x})) ===
      partPhysicsKey(parsePart({name: 'paired.zmx', ...y}))
    );
  } catch {
    return false;
  }
};
// Compare only after both complete prescriptions pass the strict converter.
// Source fields and virtual image positions are deliberately not imported.
function partPhysicsKey(part: {elements: ComponentElement[]; catalogs: string[]}) {
  return JSON.stringify({
    elements: part.elements.map(({type, material, zMm, parameters, lengthPowers, coatings}) => ({
      type,
      material,
      zMm,
      parameters,
      lengthPowers,
      coatings,
    })),
    catalogs: part.catalogs,
  });
}
export const componentPhysicsKey = (bundle: ComponentImportBundle) => partPhysicsKey(bundle);
const physicsKey = glassPhysicsKey;
function agfForNames(text: string, filename: string, names: Set<string>): Glass[] {
  // Do not activate or validate unrelated entries in the supplier's full catalogue.
  const blocks = text.split(/(?=^\s*NM\s+)/im).filter(x => {
    const m = x.match(/^\s*NM\s+(\S+)/im);
    return m && names.has(m[1].toUpperCase());
  });
  return blocks.flatMap(block => parseAgf(block, filename));
}
function parsePart(source: OpticalSource): {
  elements: ComponentElement[];
  name: string;
  materials: string[];
  catalogs: string[];
  notes: string[];
} {
  const text = source.text;
  if (designMode({source, mode: 'SEQ', surfaces: [], header: []} as unknown as Design) !== 'SEQ')
    return fail(
      'Use Open system for an NSC design. Component import requires a sequential vendor prescription.',
    );
  if (!/^\s*MODE\s+SEQ\b/im.test(text)) return fail('Component import requires an explicit MODE SEQ record.');
  const sections = text.split(/^\s*SURF\s+(\d+)\s*$/im),
    header = sections[0];
  if (sections.length < 7)
    return fail('A component prescription needs an object plane, its optical faces, and an image plane.');
  if (/^\s*(?:MCOM|CONF|CNUM|MCOP|MCON|GCON)\b/im.test(text))
    return fail('Resolve multi-configuration or global solves before importing this component.');
  const units = header.match(/^\s*UNIT\s+(\S+)/im)?.[1].toUpperCase(),
    scale = units && unitScale[units];
  if (!scale) return fail('Component units are missing or unsupported.');
  const env = header.match(/^\s*ENVD\s+([^\r\n]+)/im);
  if (env) {
    const a = words(env[1]);
    if (number(a[0]) !== 20 || number(a[1]) !== 1 || !zeros(a.slice(2)))
      return fail(
        'Non-reference temperature or pressure needs an explicit material conversion before component import.',
      );
  }
  const catalogLine = header.match(/^\s*GCAT\s+([^\r\n]*)/im)?.[1] ?? '',
    catalogs = words(catalogLine)
      .filter(Boolean)
      .map(x => x.toUpperCase());
  const surfaces: PartSurface[] = [];
  for (let i = 1; i < sections.length; i += 2) {
    const index = number(sections[i]);
    if (index !== surfaces.length) return fail('Nonconsecutive sequential surface indices are unsupported.');
    const raw = sections[i + 1].split(/\r?\n/),
      map = new Map<string, string[]>();
    for (const line of raw) {
      const a = words(line),
        key = a.shift()!.toUpperCase();
      if (key && !map.has(key)) map.set(key, a);
    }
    const c = map.get('CURV');
    const type = map.get('TYPE')?.[0]?.toUpperCase() ?? '';
    const material = blankMaterial(map.get('GLAS')?.[0] ?? '');
    surfaces.push({
      index,
      type,
      comment: map.get('COMM')?.join(' ') ?? '',
      curvature: c ? number(c[0]) / scale : 0,
      conic: map.has('CONI') ? number(map.get('CONI')![0]) : 0,
      thickness: 0,
      material,
      radius: 0,
      params: [],
      coating: map.get('COAT')?.[0]?.replace(/^"|"$/g, '') ?? '',
      raw,
    });
  }
  if (surfaces.length < 4 || surfaces.length > 300)
    return fail('Import supports a bounded component prescription with 2–298 optical faces.');
  if (surfaces[0].material !== 'AIR' || surfaces.at(-2)!.material !== 'AIR')
    return fail(
      'The component must start and finish in air; object and image planes are not physical closing faces.',
    );
  const allowed = new Set(
    'COMM STOP TYPE CURV CONI DISZ GLAS DIAM MEMA FLAP CLAP SQAP XDAT PARM COAT HIDE MIRR SLAB FIMP SCAT POPS'.split(
      ' ',
    ),
  );
  for (const s of surfaces.slice(1, -1)) {
    if (!['STANDARD', 'EVENASPH', 'GRINSUR9', 'TOROIDAL'].includes(s.type))
      return fail(
        `Surface ${s.index}: ${s.type} is not supported by the component converter; its physics will not be discarded.`,
      );
    const records = new Map<string, string[]>(),
      seen = new Set<string>();
    for (const line of s.raw) {
      const a = words(line),
        key = a.shift()!.toUpperCase();
      if (!key) continue;
      if (!allowed.has(key)) return fail(`Surface ${s.index}: unsupported physical record ${key}.`);
      if (!['PARM', 'XDAT'].includes(key) && seen.has(key))
        return fail(`Surface ${s.index}: duplicate ${key} record.`);
      seen.add(key);
      records.set(key, a);
      if (key === 'CURV' || key === 'CONI') {
        if (!zeros(a.slice(1)))
          return fail(`Surface ${s.index}: active ${key} solve or pickup is unsupported.`);
      }
      if (key === 'XDAT') {
        if (
          s.type !== 'TOROIDAL' ||
          ![1, 2].includes(number(a[0])) ||
          seen.has('XDAT' + number(a[0])) ||
          (number(a[0]) === 1 && number(a[1]) !== 0) ||
          (number(a[0]) === 2 && number(a[1]) <= 0) ||
          a.length !== 8 ||
          a[7] !== '""' ||
          a.slice(2, 7).some((v, j) => number(v) !== [0, 0, 1, 0, 0][j])
        )
          return fail(`Surface ${s.index}: active, duplicate, or unsupported XDAT.`);
        seen.add('XDAT' + number(a[0]));
      }
      if (key === 'PARM') {
        const p = number(a[0]);
        if (s.type === 'TOROIDAL' && p === 0) {
          if (seen.has('PARM0') || !zeros(a.slice(1)))
            return fail(`Surface ${s.index}: toroidal extrapolation is unsupported.`);
          seen.add('PARM0');
          continue;
        }
        if (!Number.isInteger(p) || p < 1 || p > 8 || s.params[p - 1] !== undefined || !zeros(a.slice(2)))
          return fail(`Surface ${s.index}: unsupported, duplicate, or solved surface parameter.`);
        s.params[p - 1] = number(a[1]);
      }
      if (key === 'GLAS' && (number(a[1] ?? '0') !== 0 || number(a[2] ?? '0') !== 0 || !zeros(a.slice(5))))
        return fail(`Surface ${s.index}: model/index/pickup glass cannot be replaced with catalogue glass.`);
      if (['FIMP', 'SCAT'].includes(key) && !zeros(a))
        return fail(`Surface ${s.index}: active ${key} is not supported.`);
      if (key === 'MIRR' && a.join(' ') !== '2 0')
        return fail(`Surface ${s.index}: nondefault MIRR flags are not verified.`);
    }
    if (!records.has('CURV') || !records.has('DISZ'))
      return fail(`Surface ${s.index}: missing explicit curvature or thickness.`);
    const thickness = records.get('DISZ')!;
    if (thickness.length !== 1) return fail(`Surface ${s.index}: a thickness solve must be resolved first.`);
    s.thickness = number(thickness[0]) * scale;
    if (s.thickness < 0 && s.index !== surfaces.length - 2)
      return fail(`Surface ${s.index}: negative or virtual propagation cannot form a supported solid.`);
    if (['MIRROR', 'ABSORB'].includes(s.material))
      return fail(
        `Surface ${s.index}: sequential mirrors/absorbers require a separate physical component model.`,
      );
    if (s.coating && /[\s"\0]/.test(s.coating)) return fail(`Surface ${s.index}: invalid coating name.`);
    const aperture = records.get('CLAP') ?? records.get('FLAP'),
      diam = records.get('DIAM');
    if (Number(records.has('CLAP')) + Number(records.has('FLAP')) + Number(records.has('SQAP')) > 1)
      return fail(`Surface ${s.index}: competing clear aperture definitions.`);
    const rectangle = records.get('SQAP');
    if (rectangle) {
      if (s.type !== 'TOROIDAL' || rectangle.length !== 3 || !zeros(rectangle.slice(2)))
        return fail(`Surface ${s.index}: unsupported rectangular aperture.`);
      s.rectangle = [number(rectangle[0]) * scale, number(rectangle[1]) * scale];
      if (s.rectangle.some(v => v <= 0))
        return fail(`Surface ${s.index}: rectangular half-widths must be positive.`);
      s.radius = s.rectangle[1];
    } else if (aperture) {
      if (number(aperture[0]) !== 0 || !zeros(aperture.slice(2)))
        return fail(`Surface ${s.index}: obscured or displaced apertures are unsupported.`);
      s.radius = number(aperture[1]) * scale;
    } else if (diam && number(diam[1] ?? '0') === 1) {
      s.radius = number(diam[0]) * scale;
    } else
      return fail(
        `Surface ${s.index}: specify a fixed circular clear aperture; automatic drawing semi-diameters are not physical lens edges.`,
      );
    if (!(s.radius > 0)) return fail(`Surface ${s.index}: clear radius must be positive.`);
    if (diam) {
      if (
        (!s.rectangle && number(diam[0]) * scale !== s.radius) ||
        ![0, 1].includes(number(diam[1] ?? '0')) ||
        !zeros(diam.slice(2, 4)) ||
        number(diam[4] ?? '1') !== 1 ||
        !zeros(diam.slice(5))
      )
        return fail(
          `Surface ${s.index}: unequal, solved, or nonstandard edge/clear aperture settings are unsupported.`,
        );
    }
    if (s.type === 'TOROIDAL' && (!s.rectangle || s.params.some(x => x !== 0)))
      return fail(
        `Surface ${s.index}: only cylindrical toroids (zero rotation curvature and polynomial terms), with a rectangular aperture, are implemented.`,
      );
    const mechanical = records.get('MEMA');
    if (s.rectangle && mechanical)
      return fail(
        `Surface ${s.index}: separate mechanical edges of cylindrical lenses need explicit geometry.`,
      );
    if (
      mechanical &&
      (number(mechanical[0]) * scale !== s.radius ||
        !zeros(mechanical.slice(1, 4)) ||
        number(mechanical[4] ?? '1') !== 1 ||
        !zeros(mechanical.slice(5)))
    )
      return fail(
        `Surface ${s.index}: mechanical edge or chip-zone geometry differs from the clear aperture.`,
      );
    s.params = Array.from({length: 8}, (_, i) => s.params[i] ?? 0);
    if (s.type === 'STANDARD' && s.params.some(x => x !== 0))
      return fail(`Surface ${s.index}: a Standard surface has unsupported nonzero parameters.`);
  }
  const elements: ComponentElement[] = [];
  let z = 0;
  for (let i = 1; i < surfaces.length - 2; i++) {
    const front = surfaces[i],
      back = surfaces[i + 1];
    if (front.material === 'AIR') {
      // The preceding solid's exit face is allowed; a separate air-air aperture is not dropped.
      if (surfaces[i - 1].material === 'AIR')
        return fail(`Surface ${i}: a separate aperture or air-air surface needs an explicit NSC object.`);
      z += front.thickness;
      continue;
    }
    if (front.thickness <= 0)
      return fail(`Surface ${i}: a material interval must have positive physical thickness.`);
    if (front.radius !== back.radius)
      return fail(
        `Surface ${i}: front/rear clear radii differ; tapered or stepped lens edges are not supported.`,
      );
    const comment =
        front.comment || `${source.name.replace(/\.[^.]+$/, '')} · element ${elements.length + 1}`,
      radius = (s: PartSurface) => (s.curvature === 0 ? 0 : 1 / s.curvature);
    if (front.type === 'TOROIDAL' || back.type === 'TOROIDAL') {
      if (
        front.type !== 'TOROIDAL' ||
        back.type !== 'TOROIDAL' ||
        !front.rectangle ||
        !back.rectangle ||
        front.rectangle.some((v, j) => v !== back.rectangle![j])
      )
        return fail(`Surface ${i}: cylindrical front/rear faces require matching rectangular apertures.`);
      elements.push({
        type: 'NSC_CYLENS',
        material: front.material,
        comment,
        zMm: z,
        parameters: [
          ...front.rectangle,
          front.thickness,
          radius(front),
          front.conic,
          radius(back),
          back.conic,
        ],
        lengthPowers: [1, 1, 1, 1, 0, 1, 0],
        surfaceIndices: [i, i + 1],
      });
    } else if (front.type === 'GRINSUR9') {
      if (scale !== 1)
        return fail(
          'Gradient 9 catalogue coefficients use the source lens length unit. Non-millimetre vendor prescriptions require an explicit gradient coefficient conversion before import.',
        );
      if (
        front.curvature !== 0 ||
        front.conic !== 0 ||
        back.type !== 'STANDARD' ||
        back.curvature !== 0 ||
        back.conic !== 0 ||
        front.params.slice(3).some(x => x !== 0) ||
        front.params[0] <= 0
      )
        return fail(
          `Surface ${i}: Gradient 9 import currently requires a planar tilted entrance, planar exit, and a positive integration step.`,
        );
      if (surfaces[i - 1].material !== 'AIR' || back.material !== 'AIR')
        return fail('Gradient 9 contact with another solid requires additional interface validation.');
      const [step, alpha, beta] = front.params;
      if (front.thickness <= front.radius * Math.hypot(alpha, beta))
        return fail('Gradient 9 tilted entrance intersects its exit plane.');
      elements.push({
        type: 'NSC_GRIN9',
        material: front.material,
        comment,
        zMm: z,
        parameters: [front.radius, front.thickness, step * scale, alpha, beta],
        lengthPowers: [1, 1, 1, 0, 0],
        surfaceIndices: [i, i + 1],
      });
    } else {
      if (back.type === 'GRINSUR9')
        return fail('An ordinary lens cannot use a Gradient 9 entrance as its closing face.');
      const coeff = (s: PartSurface) => s.params.map((a, j) => a / scale ** (2 * (j + 1) - 1));
      if (front.type === 'EVENASPH' || back.type === 'EVENASPH') {
        elements.push({
          type: 'NSC_EVAS',
          material: front.material,
          comment,
          zMm: z,
          parameters: [
            front.radius,
            front.thickness,
            0,
            0,
            radius(front),
            front.conic,
            ...coeff(front),
            radius(back),
            back.conic,
            ...coeff(back),
            front.radius,
            back.radius,
            back.radius,
          ],
          lengthPowers: [
            1,
            1,
            0,
            0,
            1,
            0,
            ...Array.from({length: 8}, (_, j) => 1 - 2 * (j + 1)),
            1,
            0,
            ...Array.from({length: 8}, (_, j) => 1 - 2 * (j + 1)),
            1,
            1,
            1,
          ],
          surfaceIndices: [i, i + 1],
        });
      } else
        elements.push({
          type: 'NSC_SLEN',
          material: front.material,
          comment,
          zMm: z,
          parameters: [
            radius(front),
            front.conic,
            front.radius,
            front.radius,
            front.thickness,
            radius(back),
            back.conic,
            back.radius,
            back.radius,
          ],
          lengthPowers: [1, 0, 1, 1, 1, 1, 0, 1, 1],
          surfaceIndices: [i, i + 1],
        });
    }
    elements.at(-1)!.coatings = [front.coating || '_NONE_', back.coating || '_NONE_'];
    z += front.thickness;
  }
  if (!elements.length) return fail('No supported glass or Gradient 9 component was found.');
  const materials = [...new Set(elements.filter(e => e.type !== 'NSC_GRIN9').map(e => e.material))];
  const notes = [
    'Imported geometry uses saved vendor values. Object/image planes, source fields, wavelengths, stop aiming, merit functions, and tolerances are not added to the receiving system.',
    'Lens clear radii are explicit physical apertures; cylindrical side faces close the imported solids.',
  ];
  if (/FOR INFORMATION ONLY|TYPICAL AND THEORETICAL/i.test(text))
    notes.push(
      'The vendor labels this model as typical/theoretical and not for manufacturing. Its original notice is retained.',
    );
  if (elements.some(e => e.type === 'NSC_GRIN9'))
    notes.push(
      'Gradient 9 uses an app-native object with the original gradient dataset; its saved NSC representation is not a native NSOH type.',
    );
  return {
    elements,
    materials,
    catalogs,
    name: surfaces[1].comment || source.name.replace(/\.[^.]+$/, ''),
    notes,
  };
}
async function inspectSingleComponentFiles(files: ComponentInput[]): Promise<ComponentImportBundle> {
  if (!files.length) return fail('Choose a sequential ZMX file or its ZAR archive.');
  const entries: {name: string; bytes: Uint8Array; archive: boolean}[] = [];
  const archiveEntries: {name: string; size: number}[] = [];
  let total = 0;
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    total += bytes.length;
    if (bytes.length > 25 * 1024 * 1024 || total > 100 * 1024 * 1024)
      return fail('Component import exceeds its input size limit.');
    if (/\.zar$/i.test(file.name)) {
      for (const e of extractZarFiles(bytes)) {
        entries.push({...e, archive: true});
        archiveEntries.push({name: e.name, size: e.bytes.length});
      }
    } else entries.push({name: file.name.split(/[\\/]/).at(-1)!, bytes, archive: false});
  }
  const lenses = entries.filter(e => /\.zmx$/i.test(e.name));
  if (!lenses.length) return fail('The selection contains no sequential text ZMX prescription.');
  const selected = lenses.find(e => !e.archive) ?? lenses[0];
  if (lenses.some(e => !bytesEqual(e.bytes, selected.bytes)))
    return fail(
      'The selected ZMX files are different prescriptions. Import one component at a time; its paired ZAR must contain the same supported lens geometry and material assignments.',
    );
  const source = {name: selected.name, ...decodeOpticalFile(selected.bytes)},
    part = parsePart(source),
    required = new Set(part.materials),
    glasses: Glass[] = [],
    dependencies: Dependency[] = [];
  for (const other of lenses.filter(e => e !== selected)) {
    const decoded = decodeOpticalFile(other.bytes);
    if (decoded.text !== source.text)
      dependencies.push({name: other.name, text: decoded.text, encoding: decoded.encoding, kind: 'data'});
  }
  for (const entry of entries.filter(e => !lenses.includes(e))) {
    if (/\.zec$/i.test(entry.name)) {
      let binary = '';
      for (let i = 0; i < entry.bytes.length; i += 32768)
        binary += String.fromCharCode(...entry.bytes.subarray(i, i + 32768));
      const dep: Dependency = {
          name: entry.name,
          text: btoa(binary),
          encoding: 'base64',
          kind: 'encrypted-coating',
        },
        prior = dependencies.find(d => d.name.toUpperCase() === dep.name.toUpperCase());
      if (prior && prior.text !== dep.text) return fail(`Conflicting dependency files named ${entry.name}.`);
      if (!prior) dependencies.push(dep);
      continue;
    }
    if (/\.(?:ses|zda)$/i.test(entry.name)) continue;
    if (!/\.(?:agf|dat|cat)$/i.test(entry.name))
      return fail(
        `Unsupported component dependency ${entry.name}; it must be handled explicitly before importing this part.`,
      );
    const decoded = decodeOpticalFile(entry.bytes),
      dep: Dependency = {name: entry.name, text: decoded.text, encoding: decoded.encoding, kind: 'data'};
    const prior = dependencies.find(d => d.name.toUpperCase() === dep.name.toUpperCase());
    if (prior && prior.text !== dep.text) return fail(`Conflicting dependency files named ${entry.name}.`);
    if (!prior) dependencies.push(dep);
    if (
      /\.(agf|cat)$/i.test(entry.name) &&
      (!part.catalogs.length || part.catalogs.includes(entry.name.replace(/\.(agf|cat)$/i, '').toUpperCase()))
    )
      for (const g of agfForNames(decoded.text, entry.name, required)) {
        const old = glasses.find(x => x.name === g.name);
        if (old && physicsKey(old) !== physicsKey(g))
          return fail(`The archive contains conflicting definitions of required material ${g.name}.`);
        if (!old) glasses.push(g);
      }
  }
  const gradient = part.elements.filter(e => e.type === 'NSC_GRIN9');
  if (gradient.length) {
    const dataset = dependencies.find(d => d.name.toUpperCase() === 'GRADIENT_9.DAT');
    if (!dataset)
      part.notes.push(
        'Gradient 9 requires the exact GRADIENT_9.DAT dataset from the vendor archive or the optical library.',
      );
    else
      for (const e of gradient) {
        if (
          !new RegExp('^\\s*' + e.material.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'im').test(
            dataset.text,
          )
        )
          return fail(`GRADIENT_9.DAT lacks material ${e.material}.`);
      }
  }
  const lengthMm = Math.max(
    ...part.elements.map(
      e => e.zMm + e.parameters[e.type === 'NSC_SLEN' ? 4 : e.type === 'NSC_CYLENS' ? 2 : 1],
    ),
  );
  return {
    name: part.name,
    source,
    lengthMm,
    elements: part.elements,
    requiredMaterials: part.materials,
    catalogs: part.catalogs,
    notes: part.notes,
    glasses,
    dependencies,
    archiveEntries,
  };
}
/** Each distinct prescription is one part; paired files may differ in encoding or line endings. */
export async function inspectComponentFiles(files: ComponentInput[]): Promise<ComponentImportBundle[]> {
  if (files.length > 128) return fail('Select at most 128 component and dependency files.');
  const groups: {lens: Uint8Array; files: ComponentInput[]}[] = [],
    shared: ComponentInput[] = [];
  let total = 0,
    expanded = 0;
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    total += bytes.length;
    if (bytes.length > 25 * 1024 * 1024 || total > 100 * 1024 * 1024)
      return fail('Component import exceeds its input size limit.');
    const cached: ComponentInput = {name: file.name, arrayBuffer: async () => bytes.slice().buffer};
    let lens: Uint8Array | undefined;
    if (/\.zar$/i.test(file.name)) {
      const extracted = extractZarFiles(bytes);
      expanded += extracted.reduce((n, e) => n + e.bytes.length, 0);
      if (expanded > 100 * 1024 * 1024) return fail('Combined ZAR extraction exceeds the size limit.');
      const entries = extracted.filter(x => /\.zmx$/i.test(x.name));
      if (entries.length !== 1)
        return fail(`${file.name}: component archives must contain exactly one ZMX prescription.`);
      lens = entries[0].bytes;
    } else if (/\.zmx$/i.test(file.name)) lens = bytes;
    else {
      shared.push(cached);
      continue;
    }
    const group = groups.find(g => bytesEqual(g.lens, lens!));
    if (group) group.files.push(cached);
    else groups.push({lens, files: [cached]});
  }
  if (!groups.length) return fail('Choose a sequential ZMX file or its ZAR archive.');
  const bundles: ComponentImportBundle[] = [];
  for (const group of groups) bundles.push(await inspectSingleComponentFiles([...group.files, ...shared]));
  return bundles;
}
/** Appends atomically. Existing records, object references, source options and wavelengths are retained. */
export function appendComponent(
  d: Design,
  bundle: ComponentImportBundle,
  options: {id?: string; name?: string; coatingMode?: 'uncoated'} = {},
): {design: Design; component: NscComponent; notes: string[]} {
  if (designMode(d) !== 'NSC' || !d.source || !d.objects?.length)
    return fail('Open a pure non-sequential system before adding a component.');
  const scale = unitScale[d.units];
  if (!scale) return fail('Receiving system units are unsupported.');
  if (scale !== 1 && bundle.elements.some(e => e.type === 'NSC_GRIN9'))
    return fail(
      'Gradient 9 tracing currently requires a millimetre system so the retained radial-index coefficients keep their exact units.',
    );
  const last = d.objects.at(-1)!;
  if (d.objects.some(o => o.surface !== last.surface) || d.objects.some((o, i) => o.index !== i + 1))
    return fail('Component append requires one consecutive NSC object group.');
  if (
    !bundle.elements.length ||
    bundle.elements.some(
      e =>
        e.parameters.length !== e.lengthPowers.length ||
        ![e.zMm, ...e.parameters, ...e.lengthPowers].every(Number.isFinite),
    )
  )
    return fail('Invalid component geometry bundle.');
  const id = options.id ?? crypto.randomUUID();
  if (!/^[\w-]{1,100}$/.test(id) || d.nscComponents?.some(c => c.id === id))
    return fail('Component group ID is invalid or already present.');
  const name = (options.name ?? bundle.name).trim();
  if (!name || /[\r\n\0]/.test(name)) return fail('Use a nonempty single-line component name.');
  const coated = componentCoatings(bundle);
  if (coated.length && options.coatingMode !== 'uncoated')
    return fail(
      `This component uses coating ${coated.join(', ')}. Choose an explicit uncoated import to use bare-interface refraction and Fresnel reflections; the original coating data will remain saved.`,
    );
  const restore = {...d.nscCoatingRestore};
  const notes = [
      ...bundle.notes,
      ...(coated.length
        ? [
            'Imported in explicit uncoated mode; original coating assignments and supporting files are retained.',
          ]
        : []),
    ],
    glasses = [...d.glasses],
    aliases = new Map<string, string>(),
    gradientAliases = new Map<string, string>(),
    bindings: ComponentMaterialBinding[] = [];
  const used = new Set((d.objects ?? []).map(o => nscPlacement(o).material.toUpperCase()));
  const hostGradients = new Set(
    (d.objects ?? []).filter(o => o.type === 'NSC_GRIN9').map(o => nscPlacement(o).material.toUpperCase()),
  );
  const dependencies = [...(d.dependencies ?? [])];
  const uniqueAlias = (name: string) => {
    let alias = `IMP_${id.replace(/-/g, '').slice(0, 12)}_${name}`.toUpperCase(),
      suffix = 2;
    while (
      used.has(alias) ||
      glasses.some(g => g.name.toUpperCase() === alias) ||
      hasGradientMaterial(dependencies, alias) ||
      [...aliases.values(), ...gradientAliases.values()].includes(alias)
    )
      alias = `IMP_${id.replace(/-/g, '').slice(0, 12)}_${suffix++}_${name}`.toUpperCase();
    return alias;
  };
  for (const g of bundle.glasses) {
    const name = g.name.toUpperCase(),
      existing = glasses.find(x => x.name.toUpperCase() === name);
    const collision =
      hostGradients.has(name) ||
      (!existing && used.has(name)) ||
      (!!existing && physicsKey(existing) !== physicsKey(g));
    if (!collision) {
      if (!existing) glasses.push(g);
      continue;
    }
    const alias = uniqueAlias(name);
    aliases.set(name, alias);
    glasses.push({
      ...g,
      name: alias,
      raw: g.raw.map(line => (/^\s*NM\s/i.test(line) ? line.replace(/^(\s*NM\s+)\S+/i, `$1${alias}`) : line)),
    });
    notes.push(`${g.name} is kept separately as ${alias}; existing components keep their material.`);
  }
  for (const name of [
    ...new Set(bundle.elements.filter(e => e.type === 'NSC_GRIN9').map(e => e.material.toUpperCase())),
  ]) {
    const own = bundle.dependencies.filter(dep => isGradientData(dep) && hasGradientMaterial([dep], name));
    const ordinaryCollision =
      glasses.some(g => g.name.toUpperCase() === name) ||
      bundle.requiredMaterials.includes(name) ||
      (d.objects ?? []).some(o => o.type !== 'NSC_GRIN9' && nscPlacement(o).material.toUpperCase() === name);
    let alias = ordinaryCollision ? uniqueAlias(name) : name;
    if (own.length) {
      const record = selectGradient9(
        own.map(dep => ({source: dep.name, text: dep.text})),
        name,
      ).record;
      const existing = dependencies.filter(dep => isGradientData(dep) && hasGradientMaterial([dep], name));
      let same = false;
      if (existing.length === 1) {
        try {
          same =
            selectGradient9(
              existing.map(dep => ({source: dep.name, text: dep.text})),
              name,
            ).record.identity === record.identity;
        } catch {}
      }
      if (alias === name && existing.length && !same) alias = uniqueAlias(name);
      if (alias !== name || !existing.length)
        dependencies.push({
          name: `${id}__active_${alias}.dat`,
          kind: 'gradient9',
          encoding: 'utf-8',
          text: renameGradient9(record, alias),
        });
    }
    gradientAliases.set(name, alias);
    bindings.push({kind: 'gradient9', name, activeName: alias});
  }
  for (const name of bundle.requiredMaterials)
    bindings.push({kind: 'glass', name, activeName: aliases.get(name) ?? name});
  for (const original of bundle.dependencies) {
    // Complete supplier files remain verbatim and inactive. Only selected entries
    // above become active, so unrelated catalogue names cannot change the model.
    const dep = {...original, kind: 'data' as const, name: `${id}__${original.name}`};
    const existing = dependencies.find(x => x.name.toUpperCase() === dep.name.toUpperCase());
    if (existing) {
      if (existing.text !== dep.text) fail(`Conflicting retained dependency ${original.name}.`);
    } else dependencies.push(dep);
  }
  const anchor = last.index + 1,
    objects = [anchor],
    records = [
      ` NSOH NSC_NULL 0 0 ${name} · front reference`,
      ' NSOP 0 0 0 0 0 0',
      ' NSOV 0 0 0 0 0 0 0',
      ' NSOW 0 0 0 0 0 0',
      ' NSOS 1 1 1 1 1 1',
      ' NSOO 0 0 0 0 0 0',
    ];
  const finite = (n: number) =>
    Number.isFinite(n)
      ? Object.is(n, -0)
        ? '-0'
        : String(n)
      : fail('Converted component dimensions overflow receiving units.');
  for (const e of bundle.elements) {
    const index = anchor + objects.length;
    objects.push(index);
    const material =
      (e.type === 'NSC_GRIN9' ? gradientAliases : aliases).get(e.material.toUpperCase()) ?? e.material;
    if (/[\s"\r\n\0]/.test(material) || /[\r\n\0]/.test(e.comment))
      return fail('Invalid component material or comment.');
    // Snapshot even bare faces: a deleted original object may have used this index.
    ['_NONE_', ...(e.coatings ?? ['_NONE_', '_NONE_'])].forEach((coat, face) => {
      restore[`${last.surface}:${index}:${face}`] = coat;
    });
    records.push(
      ` NSOH ${e.type} ${anchor} 0 ${e.comment}`,
      ` NSOP 0 0 ${finite(e.zMm / scale)} 0 0 0 ${material}`,
      ' NSOV 0 0 0 0 0 0 0',
      ' NSOW 0 0 0 0 0 0',
      ' NSOS 1 1 1 1 1 1',
      ' NSOO 0 0 0 0 0 0',
      ...e.parameters.map(
        (value, i) => ` NSOD ${i + 1} ${finite(value / scale ** e.lengthPowers[i])} 0 0 1 0 0 ""`,
      ),
      ' NSCS 1 0 _NONE_',
      ' NSCS 1 1 _NONE_',
      ' NSCS 1 2 _NONE_',
    );
  }
  const lines = d.source.text.split(/\r?\n/),
    newline = d.source.text.includes('\r\n') ? '\r\n' : '\n';
  let group = -1,
    index = 0,
    start = -1,
    end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const a = words(lines[i]),
      key = a[0].toUpperCase();
    if (key === 'SURF') {
      if (start >= 0) {
        end = i;
        break;
      }
      group = Number(a[1]);
      index = 0;
    }
    if (key === 'NSOH') {
      index++;
      if (group === last.surface && index === last.index) start = i;
    } else if (start >= 0 && key && !/^NS[A-Z0-9]+$/.test(key)) {
      end = i;
      break;
    }
  }
  if (start < 0) return fail('The receiving source and object list disagree.');
  lines.splice(end, 0, ...records);
  const text = lines.join(newline),
    parsed = parseZmx(text, d.source.name, d.source.encoding);
  parsed.source!.bom = d.source.bom;
  const component: NscComponent = {
    id,
    name,
    objects,
    source: bundle.source,
    opticalData: {glasses: bundle.glasses, dependencies: bundle.dependencies},
    materialBindings: bindings,
    ...(coated.length ? {coatingMode: 'uncoated' as const} : {}),
  };
  const design: Design = {
    ...d,
    ...parsed,
    source: parsed.source,
    originalSource: d.originalSource ?? d.source,
    glasses,
    dependencies,
    catalogs: [...new Set([...d.catalogs, ...bundle.catalogs])],
    companions: d.companions,
    nscCoatingRestore: restore,
    nscWorkspace: d.nscWorkspace,
    nscComponents: [...(d.nscComponents ?? []), component],
  };
  return {design: carryNscSourceSeeds(d, carryPlacementExpressions(d, design)), component, notes};
}

/** Preserve system-file dropping while treating vendor sequential files as parts. */
export async function componentDropKind(files: ComponentInput[]): Promise<'components' | 'system' | 'files'> {
  let component = false;
  for (const file of files) {
    if (!/\.(?:zmx|zar)$/i.test(file.name)) continue;
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length > 25 * 1024 * 1024) throw new Error('Optical file exceeds the 25 MB import limit.');
    const entries = /\.zar$/i.test(file.name) ? extractZarFiles(bytes) : [{name: file.name, bytes}];
    for (const entry of entries.filter(e => /\.zmx$/i.test(e.name))) {
      const decoded = decodeOpticalFile(entry.bytes),
        d = parseZmx(decoded.text, entry.name, decoded.encoding);
      if (designMode(d) !== 'SEQ') return 'system';
      component = true;
    }
  }
  return component ? 'components' : 'files';
}

export function componentCoatings(bundle: ComponentImportBundle) {
  return [
    ...new Set(
      bundle.elements
        .flatMap(e => e.coatings ?? [])
        .filter(c => !['', 'NONE', '_NONE_'].includes(c.toUpperCase())),
    ),
  ];
}
