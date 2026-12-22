import {graphForDesign} from './optical-graph-model.ts';
import {validateMotionSettings} from './motion.ts';
import {validateAnalysisWorkspace} from './optical-analysis.ts';
import {validatePlacementExpressions} from './placement-expressions.ts';
import {validateSharedParameterDefinitions} from './shared-parameters.ts';
import {validateGraph} from './optical-connections.ts';
import {normalizeNscSourceSeeds} from './source-seeds.ts';
import {validateComponents} from './component-parts.ts';
import {
  blankSurface,
  exampleDesign,
  validateDesign,
  designMode,
  textDesignMode,
  type Design,
  type Glass,
  type Issue,
  type Surface,
} from './model.ts';
import {inspectNonSequential} from './nonsequential.ts';
const tokens = (s: string) => s.trim().split(/\s+/);
// A decimal number with an optional E or D exponent. Number() alone would also
// take prefixed forms such as 0x10, which ZMX never uses.
const numeric = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?$/;
function num(s: string | undefined, fallback = 0): number {
  if (s === undefined || s === '""') return fallback;
  const n = numeric.test(s) ? Number(s.replace(/[dD]/, 'e')) : NaN;
  if (!Number.isFinite(n)) throw new Error(`Invalid numeric token: ${s}`);
  return n;
}
const ignoredHeader = new Set(
  'VERS NOTE COMM PFIL LANG DMFS GCAT PUPD PUSH SDMA OMMA RDMA DMVA DIMX RAID RANF RANG RAAD RAED GSTD GSTD2 PICB POPS NSCD COFN MNUM MNON MOFF DOBJ DNUM DONM DMFS EFNO FTST'.split(
    ' ',
  ),
);
const ignoredSurface = new Set('COMM HIDE MIRR SCAT SLAB FLAP FIMP VDSZ MEMA XDAT'.split(' '));
const knownHeader = new Set(
  'NAME MODE UNIT ENPD FNUM OBNA FLOA FTYP XFLN YFLN XFLD YFLD FWGN FWGT WAVM WAVL WWGT PWAV ENVD RAIM GFAC POLS VANN VCXN VCYN VDXN VDYN VIGN VIGX VIGY MCOM CONF CNUM'.split(
    ' ',
  ),
);
const knownSurface = new Set(
  'TYPE CURV DISZ GLAS DIAM CONI PARM STOP CLAP SQAP ELAP COAT OBDC SDIA COBS SOBS EOBS THIC'.split(' '),
);
export function parseZmx(text: string, name: string, encoding = 'utf-8'): Design {
  if (!/^\s*SURF\s+\d+/im.test(text) || !/^\s*(VERS|MODE|NAME)\b/im.test(text))
    throw new Error(
      'The file does not contain a recognized ZMX text lens prescription. Its extension alone is not enough to identify the format.',
    );
  if (textDesignMode(text) !== 'SEQ') return inspectNonSequential(text, name, encoding);
  const d = exampleDesign('new');
  Object.assign(d, {
    name: name.replace(/\.[^.]+$/, ''),
    surfaces: [],
    header: [],
    fields: [],
    wavelengths: [],
    catalogs: [],
    issues: [],
    source: {name, text, encoding},
  });
  const seen = new Set<string>();
  let s: Surface | undefined,
    nFields = 0,
    nWaves = 0;
  let xs: number[] = [],
    ys: number[] = [],
    ws: number[] = [];
  let oldW: number[] = [],
    oldWeights: number[] = [];
  const waves = new Map<number, {value: number; weight: number}>();
  const xdat = new Map<number, [number, number][]>();
  // 0.18.0: DIAM solve type per surface (0 = automatic, 1 = fixed).
  const diam = new Map<number, number>();
  const issue = (severity: Issue['severity'], message: string, record: string) =>
    d.issues.push({severity, message, record, surface: s ? d.surfaces.length - 1 : undefined});
  for (const raw of text.split(/\r\n?|\n/)) {
    const a = tokens(raw),
      key = a.shift()?.toUpperCase() ?? '';
    if (!key) continue;
    if (key === 'SURF') {
      if (num(a[0]) !== d.surfaces.length)
        throw new Error('Nonconsecutive SURF indices cannot be imported safely.');
      s = blankSurface(`s${d.surfaces.length}`);
      s.thickness = 0;
      s.semiDiameter = 0;
      d.surfaces.push(s);
      continue;
    }
    (s ? s.raw : d.header).push(raw);
    try {
      if (!s) {
        seen.add(key);
        if (key === 'NAME') d.name = a.join(' ');
        else if (key === 'MODE' && a[0] !== 'SEQ')
          issue('error', 'Non-sequential and mixed-mode ZMX systems are not yet supported.', key);
        else if (key === 'UNIT') d.units = a[0].toUpperCase();
        else if (key === 'GCAT') d.catalogs = a;
        else if (key === 'ENPD') d.aperture = {type: 'EPD', value: num(a[0])};
        else if (key === 'FNUM')
          d.aperture = {type: num(a[1]) === 1 ? 'paraxialImageFNO' : 'imageFNO', value: num(a[0])};
        else if (key === 'OBNA')
          d.aperture = {type: num(a[1]) === 0 ? 'objectNA' : 'objectCone', value: num(a[0])};
        else if (key === 'FLOA') d.aperture = {type: 'floatingStop', value: num(a[0])};
        else if (key === 'FTYP') {
          d.fieldType = num(a[0]);
          nFields = num(a[2]);
          nWaves = num(a[3]);
          if (num(a[1]) !== 0 || num(a[6]) !== 0)
            issue(
              'error',
              'Telecentric object-space or afocal image-space settings need additional validation.',
              key,
            );
        } else if (['XFLN', 'XFLD'].includes(key)) xs = a.map(x => num(x));
        else if (['YFLN', 'YFLD'].includes(key)) ys = a.map(x => num(x));
        else if (['FWGN', 'FWGT'].includes(key)) ws = a.map(x => num(x));
        else if (key === 'WAVM') waves.set(num(a[0]) - 1, {value: num(a[1]), weight: num(a[2], 1)});
        else if (key === 'WAVL') oldW = a.map(x => num(x));
        else if (key === 'WWGT') oldWeights = a.map(x => num(x));
        else if (key === 'PWAV') d.primary = num(a[0]) - 1;
        else if (key === 'ENVD' && (Math.abs(num(a[0], 20) - 20) > 1e-9 || Math.abs(num(a[1], 1) - 1) > 1e-9))
          issue(
            'error',
            'Non-reference temperature or pressure is not yet supported. This engine currently uses catalogue reference conditions.',
            key,
          );
        else if (key === 'RAIM') {
          // The mode is the second value (0 off, 1 paraxial, 2 real). Files this
          // toolkit wrote up to 0.14.0 carry it in the first value instead.
          d.aiming = num(a[0]) === 0 && num(a[1]) === 0 ? 'paraxial' : 'robust';
          if (d.aiming !== 'paraxial')
            issue(
              'warning',
              'Real ray aiming is used, but agreement with the original ZMX aiming settings needs a reference comparison.',
              key,
            );
        } else if (/^(VANN|VCXN|VCYN|VDXN|VDYN|VIGN|VIGX|VIGY)$/.test(key) && a.some(x => num(x) !== 0))
          issue('error', 'Nonzero pupil vignetting transformations are not yet imported.', key);
        else if (['MCOM', 'CONF', 'CNUM'].includes(key))
          issue('error', 'Multi-configuration definitions are preserved but cannot yet be simulated.', key);
        else if (key === 'GFAC') {
          // Apodization factor and type (0 uniform, 1 Gaussian, 2 cosine cubed).
          if (num(a[1]) !== 0)
            issue(
              'error',
              `Pupil apodization (type ${num(a[1])}, factor ${num(a[0])}) is not yet reproduced: rays are weighted uniformly.`,
              key,
            );
        } else if (key === 'POLS') {
          // The first value is the "unpolarized" flag: 0 means polarized light.
          if (a.length > 0 && num(a[0]) === 0)
            issue('error', 'Active source polarization is not yet reproduced.', key);
        } else if (!ignoredHeader.has(key) && !knownHeader.has(key) && key !== 'GCAT')
          issue(
            'error',
            `Unrecognized system record ${key}; simulation is blocked to avoid ignoring physical settings.`,
            key,
          );
      } else {
        const i = d.surfaces.length - 1;
        if (key === 'TYPE') s.type = a[0];
        else if (key === 'COMM') s.comment = a.join(' ');
        else if (key === 'CURV') {
          const c = num(a[0]);
          s.radius = c === 0 ? 0 : 1 / c;
          if (a.slice(1).some(x => num(x) !== 0))
            issue('error', `Surface ${i}: curvature solve/pickup information needs support.`, key);
        } else if (key === 'DISZ') s.thickness = /^INF(INITY)?$/i.test(a[0]) ? 'Infinity' : num(a[0]);
        else if (key === 'GLAS') {
          s.material = a[0]?.toUpperCase() || 'AIR';
          if (['___BLANK', 'BLANK'].includes(s.material)) s.material = 'AIR';
          if (num(a[1]) !== 0 || num(a[2]) !== 0)
            issue(
              'error',
              `Surface ${i}: model/index/pickup glass cannot be replaced by a catalogue material.`,
              key,
            );
        } else if (key === 'DIAM') {
          s.semiDiameter = num(a[0]);
          diam.set(i, num(a[1]));
          if (num(a[1]) !== 0 && !(s.type.toUpperCase() === 'IRREGULA' && num(a[1]) === 1))
            issue(
              'warning',
              `Surface ${i}: semi-diameter solve is retained as its saved value; it will not be recomputed.`,
              key,
            );
        } else if (key === 'CONI') s.conic = num(a[0]);
        else if (key === 'PARM') {
          const p = num(a[0]) - 1;
          // ZMX files write an unused PARM 0 for some surface types (TOROIDAL).
          if (p === -1 && num(a[1]) === 0) continue;
          if (!Number.isInteger(p) || p < 0 || p > 31)
            throw new Error('Sequential surface parameters must use integer indices 1–32.');
          while (s.params.length <= p) s.params.push(0);
          s.params[p] = num(a[1]);
        } else if (key === 'STOP') s.stop = true;
        else if (key === 'CLAP')
          s.aperture = {type: 'circular', min: num(a[0]), max: num(a[1]), x: num(a[1]), y: num(a[1])};
        else if (key === 'SQAP')
          s.aperture = {
            type: 'rectangular',
            min: 0,
            max: Math.max(num(a[0]), num(a[1])),
            x: num(a[0]),
            y: num(a[1]),
          };
        else if (key === 'ELAP')
          s.aperture = {
            type: 'elliptical',
            min: 0,
            max: Math.max(num(a[0]), num(a[1])),
            x: num(a[0]),
            y: num(a[1]),
          };
        else if (key === 'COAT' && a[0] && a[0] !== 'NONE')
          issue('error', `Surface ${i}: coating ${a[0]} is not yet imported.`, key);
        else if (['OBDC', 'SDIA', 'COBS', 'SOBS', 'EOBS', 'THIC'].includes(key))
          issue(
            'error',
            `Surface ${i}: aperture offset, obscuration or thickness solve ${key} needs support.`,
            key,
          );
        else if (key === 'SCAT' && a.some(x => num(x) !== 0))
          issue('error', `Surface ${i}: scattering is not yet supported.`, key);
        else if (key === 'FIMP' && a.some(x => num(x) !== 0))
          issue('error', `Surface ${i}: field mapping is not yet supported.`, key);
        else if (key === 'XDAT') {
          // Judged once the surface type is known (TYPE may follow, as in this
          // exporter's output, which writes retained records first).
          if (!xdat.has(i)) xdat.set(i, []);
          xdat.get(i)!.push([num(a[0]), num(a[1])]);
        } else if (!ignoredSurface.has(key) && !knownSurface.has(key))
          issue(
            'error',
            `Surface ${i}: unrecognized record ${key}; its effect must be resolved before simulation.`,
            key,
          );
      }
    } catch (e) {
      throw new Error(`${key}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // Toroidal extra data: 1 = number of Zernike terms, 2 = their normalization
  // radius, 3+ = coefficients. Without terms it has no effect (0.17.0).
  for (const [i, rows] of xdat) {
    const toroidal = d.surfaces[i].type.toUpperCase() === 'TOROIDAL';
    const message = !toroidal
      ? `Surface ${i}: extra surface data is not yet supported.`
      : rows.some(([n, v]) => n !== 2 && v !== 0)
        ? `Surface ${i}: toroidal Zernike terms are not yet supported.`
        : null;
    if (message) d.issues.push({severity: 'error', message, record: 'XDAT', surface: i});
  }
  // Irregular terms are normalised to the semi-diameter, which ZMX
  // recomputes from the rays when it is automatic (0.18.0).
  d.surfaces.forEach((s, i) => {
    if (s.type.toUpperCase() === 'IRREGULA' && diam.get(i) !== 1)
      d.issues.push({
        severity: 'error',
        message: `Surface ${i}: an irregular surface needs a fixed semi-diameter (DIAM solve type 1); its terms are normalised to it, and an automatic or missing one is not a fixed value.`,
        record: 'DIAM',
        surface: i,
      });
  });
  for (const key of ['MODE', 'UNIT', 'FTYP', 'PWAV'])
    if (!seen.has(key))
      d.issues.push({
        severity: 'error',
        message: `Missing ${key} system record. No implicit physical default can be validated.`,
      });
  if (!['ENPD', 'FNUM', 'OBNA', 'FLOA'].some(k => seen.has(k)))
    d.issues.push({severity: 'error', message: 'Missing system aperture specification.'});
  if (!seen.has('XFLN') && !seen.has('XFLD') && !seen.has('YFLN') && !seen.has('YFLD'))
    d.issues.push({severity: 'error', message: 'Missing field coordinates.'});
  const short = [
    [seen.has('XFLN') || seen.has('XFLD'), xs, 'x'],
    [seen.has('YFLN') || seen.has('YFLD'), ys, 'y'],
    [seen.has('FWGN') || seen.has('FWGT'), ws, 'weight'],
  ].filter(([given, list]) => given && (list as number[]).length < nFields);
  if (short.length)
    d.issues.push({
      severity: 'warning',
      message: `FTYP announces ${nFields} fields, but the file lists fewer values (${short.map(([, list, label]) => `${label}: ${(list as number[]).length}`).join(', ')}). Missing coordinates are read as 0 and missing weights as 1.`,
      record: 'FTYP',
    });
  nFields = nFields || Math.max(xs.length, ys.length, 1);
  if (nFields > 25) throw new Error('More than 25 fields are not supported.');
  d.fields = Array.from({length: nFields}, (_, i) => ({x: xs[i] ?? 0, y: ys[i] ?? 0, weight: ws[i] ?? 1}));
  if (waves.size)
    d.wavelengths = Array.from({length: nWaves || waves.size}, (_, i) => {
      const w = waves.get(i);
      if (!w) throw new Error(`Missing wavelength ${i + 1}.`);
      return w;
    });
  else
    d.wavelengths = oldW
      .slice(0, nWaves || undefined)
      .map((value, i) => ({value, weight: oldWeights[i] ?? 1}));
  if (!d.wavelengths.length) throw new Error('No wavelengths were found. Import will not invent one.');
  if (!d.surfaces.some(s => s.stop))
    d.issues.push({
      severity: 'error',
      message:
        'The file does not identify a stop surface. Choose a stop only after checking the source prescription.',
    });
  d.issues.push({
    severity: 'info',
    message:
      'Source records are retained. DIAM is used for drawing; only explicit clear apertures clip rays. Full external-solver numerical equivalence has not been established.',
  });
  return d;
}
// Catalogue values are required physical data, never optional ZMX defaults.
function agfNumber(token: string | undefined): number {
  if (token === undefined || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?$/.test(token))
    throw new Error(`Invalid AGF numeric token: ${token}`);
  const value = Number(token.replace(/[dD]/, 'e'));
  if (!Number.isFinite(value)) throw new Error(`Invalid AGF numeric token: ${token}`);
  return value;
}
export function parseAgf(text: string, filename: string): Glass[] {
  const glasses: Glass[] = [];
  let g: Glass | undefined;
  for (const raw of text.split(/\r\n?|\n/)) {
    const a = tokens(raw),
      key = a.shift()?.toUpperCase();
    if (!key) continue;
    if (key === 'NM') {
      if (a.length < 5) throw new Error('Malformed AGF NM record.');
      g = {
        name: a[0].toUpperCase(),
        catalog: filename.replace(/\.[^.]+$/, '').toUpperCase(),
        formula: agfNumber(a[1]),
        nd: agfNumber(a[3]),
        vd: agfNumber(a[4]),
        coefficients: [],
        min: 0,
        max: Infinity,
        transmission: [],
        thermal: [],
        raw: [raw],
      };
      glasses.push(g);
    } else if (g) {
      g.raw.push(raw);
      if (key === 'CD') g.coefficients = a.map(x => agfNumber(x));
      if (key === 'LD') {
        g.min = agfNumber(a[0]);
        g.max = agfNumber(a[1]);
      }
      if (key === 'IT') {
        const row = a.slice(0, 3).map(x => agfNumber(x));
        if (row.length < 3 || row[0] <= 0 || row[1] < 0 || row[1] > 1 || row[2] <= 0)
          throw new Error(`Invalid transmission record for ${g.name}.`);
        g.transmission.push(row);
      }
      if (key === 'TD') g.thermal = a.map(x => agfNumber(x));
    }
  }
  if (!glasses.length)
    throw new Error(
      'This catalogue does not contain recognized AGF material records. CAT is accepted only when its contents follow AGF syntax.',
    );
  for (const g of glasses) {
    if (!g.coefficients.length) throw new Error(`Missing dispersion coefficients for ${g.name}.`);
    if (!Number.isFinite(g.max) || g.min < 0 || g.max <= g.min)
      throw new Error(`Missing or invalid dispersion wavelength range for ${g.name}.`);
  }
  return glasses;
}
const clean = (s: string) => {
  if (/[\r\n\0]/.test(s)) throw new Error('Names and comments must be a single line.');
  return s;
};
const f = (x: number | 'Infinity') => (x === 'Infinity' ? 'INFINITY' : String(x));
export function exportZmx(d: Design, auditOnly = false): string {
  if (designMode(d) !== 'SEQ')
    throw new Error(
      'Non-sequential source cannot be rewritten by the sequential exporter. Download the original ZMX or save an inspection project.',
    );
  if (!auditOnly && validateDesign(d).some(i => i.severity === 'error'))
    throw new Error(
      'Resolve compatibility blockers before exporting an edited ZMX. The original file remains available.',
    );
  const replaceH = new Set(
    'NAME MODE UNIT ENPD FNUM OBNA FLOA FTYP XFLN YFLN XFLD YFLD FWGN FWGT WAVM WAVL WWGT PWAV GCAT RAIM'.split(
      ' ',
    ),
  );
  const lines = d.header.filter(line => !replaceH.has(tokens(line)[0].toUpperCase()));
  if (!lines.some(l => tokens(l)[0].toUpperCase() === 'VERS')) lines.unshift('VERS 190513 80 123457 L123457');
  lines.push(
    `MODE SEQ`,
    `NAME ${clean(d.name)}`,
    `UNIT ${d.units}`,
    `GCAT ${d.catalogs.map(clean).join(' ')}`,
  );
  lines.push(
    d.aperture.type === 'EPD'
      ? `ENPD ${f(d.aperture.value)}`
      : d.aperture.type === 'objectNA'
        ? `OBNA ${f(d.aperture.value)} 0`
        : `FNUM ${f(d.aperture.value)} ${d.aperture.type === 'paraxialImageFNO' ? 1 : 0}`,
  );
  lines.push(
    `FTYP ${d.fieldType} 0 ${d.fields.length} ${d.wavelengths.length} 0 0 0`,
    `XFLN ${d.fields.map(x => f(x.x)).join(' ')}`,
    `YFLN ${d.fields.map(x => f(x.y)).join(' ')}`,
    `FWGN ${d.fields.map(x => f(x.weight)).join(' ')}`,
    `PWAV ${d.primary + 1}`,
    `RAIM 0 ${d.aiming === 'paraxial' ? 0 : 2} 1 1 0 0 0 0 0`,
  );
  d.wavelengths.forEach((w, i) => lines.push(`WAVM ${i + 1} ${f(w.value)} ${f(w.weight)}`));
  const replaceS = new Set('TYPE COMM CURV DISZ GLAS DIAM CONI PARM STOP CLAP SQAP ELAP'.split(' '));
  d.surfaces.forEach((s, i) => {
    lines.push(
      `SURF ${i}`,
      ...s.raw.filter(line => !replaceS.has(tokens(line)[0].toUpperCase())),
      `  TYPE ${s.type}`,
      `  COMM ${clean(s.comment)}`,
      `  CURV ${f(s.radius === 0 ? 0 : 1 / s.radius)} 0 0 0 0`,
      `  DISZ ${f(s.thickness)}`,
      `  DIAM ${f(s.semiDiameter)} ${s.type === 'IRREGULA' ? 1 : 0} 0 0 1 ""`,
      `  CONI ${f(s.conic)}`,
    );
    if (s.stop) lines.push('  STOP');
    if (s.material && s.material !== 'AIR') lines.push(`  GLAS ${clean(s.material)} 0 0`);
    if (s.type !== 'STANDARD') s.params.forEach((v, j) => lines.push(`  PARM ${j + 1} ${f(v)}`));
    if (s.aperture.type === 'circular') lines.push(`  CLAP ${f(s.aperture.min)} ${f(s.aperture.max)}`);
    if (s.aperture.type === 'rectangular') lines.push(`  SQAP ${f(s.aperture.x)} ${f(s.aperture.y)}`);
    if (s.aperture.type === 'elliptical') lines.push(`  ELAP ${f(s.aperture.x)} ${f(s.aperture.y)}`);
  });
  return lines.join('\r\n') + '\r\n';
}
export function exportNative(d: Design) {
  return JSON.stringify(d, null, 2);
}
export function parseNative(text: string): Design {
  const d = JSON.parse(text);
  if (
    d?.format !== 'optical-workbench' ||
    d.version !== 1 ||
    !Array.isArray(d.surfaces) ||
    !Array.isArray(d.glasses) ||
    !Array.isArray(d.issues) ||
    !Array.isArray(d.header) ||
    !Array.isArray(d.fields) ||
    !Array.isArray(d.wavelengths)
  )
    throw new Error('Not a supported Optical Workbench project.');
  if (designMode(d) !== 'SEQ') {
    if (!d.source?.text || textDesignMode(d.source.text) === 'SEQ')
      throw new Error(
        'The original non-sequential ZMX source is required to restore this inspection project.',
      );
    const restored = parseZmx(d.source.text, d.source.name, d.source.encoding);
    restored.source = d.source;
    restored.originalSource = d.originalSource;
    restored.coherent = d.coherent;
    restored.motion = d.motion;
    if (d.motion) {
      const errors = validateMotionSettings(d.motion);
      if (errors.length) throw new Error(errors[0]);
    }
    restored.dependencies = d.dependencies;
    restored.glasses = d.glasses;
    restored.catalogs = Array.from(new Set([...restored.catalogs, ...d.catalogs]));
    restored.companions = d.companions;
    restored.nscWorkspace = d.nscWorkspace;
    if (d.opticalAnalysis) {
      const errors = validateAnalysisWorkspace(d.opticalAnalysis);
      if (errors.length) throw new Error(errors[0]);
      restored.opticalAnalysis = d.opticalAnalysis;
    }
    if (Object.hasOwn(d, 'nscSourceSeeds')) restored.nscSourceSeeds = d.nscSourceSeeds;
    if (Object.hasOwn(d, 'nscPlacementExpressions'))
      restored.nscPlacementExpressions = d.nscPlacementExpressions;
    validatePlacementExpressions(restored);
    if (Object.hasOwn(d, 'nscComponents')) restored.nscComponents = d.nscComponents;
    restored.nscCoatingRestore = d.nscCoatingRestore;
    validateComponents(restored);
    if (d.opticalGraph) {
      restored.opticalGraph = d.opticalGraph;
      validateGraph(restored, d.opticalGraph);
      validateSharedParameterDefinitions(restored, d.opticalGraph);
    }
    if (restored.coherent) restored.opticalGraph = graphForDesign(restored);
    return normalizeNscSourceSeeds(restored);
  }
  validateDesign(d);
  const regenerated = parseZmx(exportZmx({...d, issues: []}, true), 'native-audit.zmx').issues;
  // From the original text: its errors, and the short-field-list warning (the
  // regenerated file always lists every field, so only the original shows it).
  const original = d.source?.text
    ? parseZmx(d.source.text, d.source.name, d.source.encoding).issues.filter(
        i => i.severity === 'error' || (i.severity === 'warning' && i.record === 'FTYP'),
      )
    : [];
  d.issues = [...regenerated, ...original];
  return d;
}
