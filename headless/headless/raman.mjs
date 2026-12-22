// Transport coefficients use mm, spectral coordinates nm and cm^-1.
// Synthetic engineering phantoms for optical design. See RAMAN.md for assumptions and sources.
import {fail} from './errors.mjs';
import {designMode} from '../lib/optics/model.ts';
import {nscPlacement} from '../lib/optics/nsc-edit.ts';

// Silicon n and absorption (mm^-1) calculated from Green 2008 n,k at
// selected wavelengths. CC0 database attribution and limits in RAMAN.md.
const silicon = [
  [400, 5.613, 9299.1],
  [450, 4.691, 2410],
  [500, 4.294, 1110],
  [530, 4.151, 785],
  [540, 4.112, 705],
  [550, 4.077, 639.01],
  [600, 3.94, 417.5],
  [630, 3.879, 328],
  [640, 3.861, 303.01],
  [650, 3.844, 278.99],
  [700, 3.772, 189],
  [750, 3.717, 131],
  [780, 3.691, 103],
  [790, 3.683, 92.8],
  [800, 3.675, 85.001],
  [810, 3.668, 77.5],
  [820, 3.661, 70.7],
  [830, 3.654, 64.7],
  [850, 3.641, 53.4],
  [900, 3.614, 30.3],
  [950, 3.591, 15.599],
  [1000, 3.572, 6.4001],
  [1050, 3.556, 1.63],
  [1060, 3.553, 1.11],
  [1070, 3.55, 0.8],
  [1100, 3.542, 0.35],
  [1120, 3.537, 0.2],
  [1130, 3.535, 0.15],
  [1150, 3.53, 0.068],
];
const layer = (name, thickness, n, muA, muSp, g, strengths, power = 1.2) => ({
  name,
  thickness,
  n,
  muA,
  muSp,
  g,
  strengths,
  power,
});
const phantom = (name, shifts, ...layers) => ({
  name,
  origin: [0, 0, 1],
  normal: [0, 0, 1],
  width: layers[0].muSp ? 12 : 4,
  peaks: shifts.map(shift => ({shift, fwhm: layers[0].muSp ? 22 : 4})),
  layers,
  calibrated: false,
});
export const samples = {
  oral: phantom(
    'Oral mucosa',
    [1003, 1250, 1450, 1655],
    layer('Epithelium', 0.3, 1.4, 0.09, 0.25, 0.9, [0.44, 0.5, 1, 0.83], 0.936),
    layer('Stroma', 3, 1.4, 0.045, 1.65, 0.9, [0.28, 0.88, 0.94, 1], 2.185),
  ),
  adipose: phantom(
    'Breast · adipose',
    [1260, 1302, 1440, 1660, 1740],
    layer('Adipose', 2, 1.44, 0.025, 0.7521, 0.9, [0.43, 0.74, 1, 0.61, 0.24], 0.958),
  ),
  glandular: phantom(
    'Breast · fibroglandular',
    [1003, 1245, 1450, 1660],
    layer('Fibroglandular', 2, 1.4, 0.06, 0.8175, 0.9, [0.32, 0.55, 0.91, 1], 0.958),
  ),
  colon: phantom(
    'Colon',
    [1004, 1265, 1302, 1450, 1655],
    layer('Mucosa', 0.7, 1.38, 0.095, 1.55, 0.91, [0.39, 0.52, 0.47, 1, 0.83]),
    layer('Submucosa', 0.8, 1.36, 0.05, 0.416, 0.956, [0.28, 0.76, 0.4, 0.95, 1]),
    layer('Muscle', 0.8, 1.357, 0.08, 0.813, 0.928, [0.34, 0.36, 0.38, 0.82, 0.7]),
  ),
  skin: phantom(
    'Skin',
    [1003, 1300, 1450, 1655],
    layer('Epidermis', 0.12, 1.4, 0.18, 2.6, 0.85, [0.4, 0.58, 1, 0.86]),
    layer('Dermis', 1.2, 1.4, 0.04, 1.8, 0.8, [0.3, 0.5, 0.93, 1]),
    layer('Fat', 0.68, 1.44, 0.03, 0.85, 0.9, [0.1, 0.77, 1, 0.62]),
  ),
  silicon: phantom(
    'Silicon',
    [520.7],
    layer(
      'Silicon',
      0.05,
      silicon.map(([nm, n]) => [nm, n]),
      silicon.map(([nm, , a]) => [nm, a]),
      0,
      0,
      [1],
      0,
    ),
  ),
  diamond: phantom('Diamond', [1332], layer('Diamond', 0.5, 2.4, 0.001, 0, 0, [1], 0)),
  custom: phantom('Custom slab', [1000], layer('Sample', 1, 1.33, 0, 0, 0, [1], 0)),
};
const bad = message => fail('INVALID_OPTIONS', 'Raman: ' + message);
function checkKeys(o, keys) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) bad('Expected a settings object.');
  for (const key of Object.keys(o)) if (!keys.includes(key)) bad('Unknown property ' + key);
}
function range(x, a, b, label, integer = false) {
  if (!Number.isFinite(x) || x < a || x > b || (integer && !Number.isInteger(x)))
    bad(label + ' must be ' + (integer ? 'an integer ' : '') + 'between ' + a + ' and ' + b + '.');
  return x;
}
function series(value, min, max, key) {
  if (!Array.isArray(value)) return range(value, min, max, key);
  if (value.length < 2 || value.length > 5000) bad(key + ' requires at least two [nm, value] pairs.');
  let prev = 0;
  for (const pair of value) {
    if (!Array.isArray(pair) || pair.length !== 2 || range(pair[0], 1, 1e6, key) <= prev)
      bad(key + ' wavelengths must increase.');
    prev = pair[0];
    range(pair[1], min, max, key);
  }
}
function interpolate(value, nm, key) {
  if (!Array.isArray(value)) return value;
  if (nm < value[0][0] - 1e-8 || nm > value.at(-1)[0] + 1e-8)
    bad(key + ' table does not cover ' + nm.toFixed(3) + ' nm.');
  const i = Math.max(
    1,
    value.findIndex(r => r[0] >= nm - 1e-8),
  );
  const [a, x] = value[i - 1],
    [b, y] = value[i];
  return x + (y - x) * Math.max(0, Math.min(1, (nm - a) / (b - a)));
}
export function validateSample(s) {
  checkKeys(s, ['name', 'origin', 'width', 'normal', 'peaks', 'layers', 'calibrated']);
  for (const v of [s.origin, s.normal]) {
    if (!Array.isArray(v) || v.length !== 3) bad('Expected XYZ triples for origin and inward normal.');
    v.forEach(x => range(x, -1e6, 1e6, 'coordinate'));
  }
  if (Math.hypot(...s.normal) < 1e-9) bad('Specify a nonzero inward normal.');
  range(s.width, 1e-5, 1e4, 'width');
  if (typeof s.calibrated !== 'boolean') bad('calibrated must be boolean.');
  if (!Array.isArray(s.peaks) || !s.peaks.length || s.peaks.length > 16) bad('Specify 1–16 peaks.');
  for (const p of s.peaks) {
    checkKeys(p, ['shift', 'fwhm']);
    range(p.shift, 0.01, 50000, 'shift');
    range(p.fwhm, 0.01, 5000, 'fwhm');
  }
  if (new Set(s.peaks.map(p => p.shift)).size !== s.peaks.length) bad('Peak shifts must be distinct.');
  if (!Array.isArray(s.layers) || !s.layers.length || s.layers.length > 8) bad('Specify 1–8 layers.');
  for (const l of s.layers) {
    checkKeys(l, ['name', 'thickness', 'n', 'muA', 'muSp', 'g', 'power', 'strengths']);
    range(l.thickness, 1e-6, 1e4, 'thickness');
    series(l.n, 1, 10, 'n');
    series(l.muA, 0, 1e6, 'muA');
    series(l.muSp, 0, 1e4, 'muSp');
    series(l.g, 0, 0.9999, 'g');
    range(l.power, 0, 6, 'power');
    if (Array.isArray(l.muSp) && l.power !== 0) bad('Use power 0 with tabulated muSp.');
    if (!Array.isArray(l.strengths) || l.strengths.length !== s.peaks.length)
      bad('Supply one strength per peak in every layer.');
    l.strengths.forEach(x => range(x, 0, 1e6, 'peak strength'));
  }
  for (const {name} of [s, ...s.layers])
    if (typeof name !== 'string' || !name.trim() || name.length > 100)
      bad('Specify a sample and layer name (1–100 characters).');
  return structuredClone(s);
}
export function editSample(d, edit) {
  if (designMode(d) !== 'NSC') bad('Only NSC systems support a sample.');
  checkKeys(edit, ['target', 'op', 'preset', 'sample']);
  const op = edit.op ?? 'set';
  if (op === 'remove') {
    delete d.raman;
    return d;
  }
  if (!['add', 'set'].includes(op) || (op === 'add' && d.raman)) bad('Use set to change an existing sample.');
  if (edit.preset !== undefined && !Object.hasOwn(samples, edit.preset)) bad('Unknown sample preset.');
  const base = edit.preset !== undefined ? samples[edit.preset] : d.raman;
  // A change of material must leave an aligned sample in place. Never
  // transfer the old material's spectral data or calibration to a new one.
  const {origin, normal, width} = d.raman ?? {};
  const placement = d.raman && edit.preset ? {origin, normal, width} : {};
  if (edit.sample !== undefined) checkKeys(edit.sample, Object.keys(samples.oral));
  if (edit.sample?.calibrated === true && (!edit.sample.layers || edit.preset))
    bad('Provide calibrated layers explicitly, without a preset.');
  if (!base && !edit.sample?.layers) bad('Choose a sample preset or supply a complete sample.');
  d.raman = validateSample({...base, ...placement, ...edit.sample});
  return d;
}

// Reference positions only. Neither a dispersion catalogue nor a band
// location supplies an absolute Raman conversion coefficient. See RAMAN.md.
const glassFeatures = material => {
  if (['N-BK7', 'BK7'].includes(material)) return [501, 632, 1080];
  if (['F_SILICA', 'FUSED_SILICA', 'FUSED SILICA'].includes(material)) return [440];
  return [];
};
const glassTypes = new Set(['NSC_SLEN', 'NSC_EVAS', 'NSC_CYLENS', 'NSC_RBLK', 'NSC_CBLK', 'NSC_SPHE']);

function glassObjects(design) {
  return design.objects
    .filter(o => glassTypes.has(o.type))
    .map(o => ({
      object: o.index,
      name: o.comment || o.type,
      material: nscPlacement(o).material.toUpperCase(),
    }))
    .filter(o => !['', 'AIR', 'ABSORB', 'MIRROR'].includes(o.material));
}

function prepareGlass(design, request, method, shifts) {
  if (request === undefined || request === false) return [];
  if (method === 'forward') bad('Glass background requires adjoint or combined transport.');
  const solids = glassObjects(design);
  // Reuse receiver launches at sample shifts. Add other wavelengths once,
  // even when several elements use the same material.
  if (request === true) {
    const bands = [...new Set([...shifts, ...solids.flatMap(o => glassFeatures(o.material))])];
    request = solids.map(o => ({object: o.object, peaks: bands.map(shift => ({shift}))}));
    if (!request.length) return [];
  }
  if (!Array.isArray(request) || !request.length || request.length > 16)
    bad('Use glass: true or specify 1–16 optical solids with peaks.');
  const seen = new Set();
  return request.map(item => {
    checkKeys(item, ['object', 'peaks']);
    const optic = solids.find(o => o.object === item.object);
    if (!optic || seen.has(item.object)) bad('Choose distinct glass lens, block or solid sphere objects.');
    seen.add(item.object);
    if (!Array.isArray(item.peaks) || !item.peaks.length || item.peaks.length > 32)
      bad('Specify 1–32 glass bands per object.');
    const lines = new Set();
    const peaks = item.peaks.map(p => {
      checkKeys(p, ['shift', 'coefficient']);
      const shift = range(p.shift, 0.01, 50000, 'glass shift');
      if (lines.has(shift)) bad('Glass shifts must be distinct for each optic.');
      lines.add(shift);
      if (p.coefficient !== undefined) range(p.coefficient, 0, 1, 'glass coefficient (mm⁻¹)');
      if (!shifts.includes(shift)) shifts.push(shift);
      if (shifts.length > 32) bad('Use at most 32 distinct sample and glass shifts combined.');
      return {
        ...p,
        band: shifts.indexOf(shift),
        referenceBand: glassFeatures(optic.material).includes(shift),
      };
    });
    return {...optic, peaks};
  });
}

function laserInfo(design, laser) {
  const parameter = i =>
    Number(String(laser.parameters.find(p => Number(p.index) === i)?.value ?? 0).replace(/[dD]/, 'e'));
  const powerW = parameter(3);
  const index = parameter(4);
  const active = design.wavelengths.filter(w => w.weight > 0);
  const pump = index === 0 && active.length === 1 ? active[0].value : design.wavelengths[index - 1]?.value;
  const info = {
    powerW,
    pumpNm: pump ? pump * 1000 : null,
  };
  if (!(powerW > 0)) info.issue = 'Choose an excitation source with positive power.';
  else if (!Number.isInteger(index) || index < 0 || index > design.wavelengths.length)
    info.issue = 'Invalid laser wavelength index. Select a wavelength on the source.';
  else if (!pump)
    info.issue = 'The excitation source must be monochromatic. Select a wavelength on the source.';
  return {info, pump};
}

const lasersOf = design => design.objects.filter(o => o.type === 'NSC_SR2A');
const receiversOf = design => design.objects.filter(o => o.type === 'NSC_DETE');

// Cheap discovery for Studio and agents. This does not run the optical audit.
export function describeRaman(design, fibers) {
  const cores = new Map(fibers.flatMap(f => f.cores.map(c => [c.object, c])));
  const identify = o => {
    const core = cores.get(o.index);
    return {
      id: o.index,
      name: o.comment || o.type,
      ...(core ? {fiber: {role: core.role, diameterUm: core.diameterUm, na: core.na}} : {}),
    };
  };
  const sources = lasersOf(design).map(o => ({...identify(o), ...laserInfo(design, o).info}));
  const detectors = receiversOf(design).map(identify);
  const options = {};
  const needs = [];
  if (!design.raman) needs.push('Provide a preset and sample.origin in mm, or a complete sample.');
  if (!sources.length) needs.push('Add a monochromatic NSC_SR2A source.');
  else if (sources.length > 1) needs.push('Set options.source to one laser ID.');
  else if (sources[0].issue) needs.push(sources[0].issue);
  else options.source = sources[0].id;
  if (!detectors.length) needs.push('Add a detector or collector fiber core.');
  else if (detectors.length > 1) needs.push('Set options.detectors to an array of receiver IDs.');
  else options.detectors = [detectors[0].id];
  return {
    sampleAttached: Boolean(design.raman),
    sources,
    detectors,
    glassObjects: glassObjects(design),
    options,
    needs,
  };
}

// The Workbench supplies a validated, private design copy. A one-off run
// uses the same sample edits as a saved design without changing its handle.
export function configureRaman(design, {preset, sample, options = {}, summary}) {
  if (preset !== undefined || sample !== undefined) {
    if (!design.raman && sample?.origin === undefined)
      bad('Set sample.origin to the front surface centre [x, y, z] in world mm.');
    editSample(design, {target: 'raman', preset, sample});
  }
  if (!options || typeof options !== 'object' || Array.isArray(options)) bad('Expected an options object.');
  if (!summary) return options;
  if (
    (options.maps !== undefined && options.maps !== false) ||
    (options.paths !== undefined && options.paths !== false)
  )
    bad('Omit maps and paths when using summary. Request the full result for maps or ray paths.');
  return {...options, maps: false, paths: false};
}

export function summarizeRaman(result) {
  // Maps and ray paths were disabled before transport. Keep all diagnostics,
  // peak and layer data, but skip sampled axes and depth histograms.
  delete result.grid.xEdges;
  delete result.grid.zEdges;
  for (const mode of ['adjoint', 'forward']) if (result[mode]) delete result[mode].depth;
  return result;
}

export function prepareRaman(design, options = {}) {
  if (designMode(design) !== 'NSC') bad('Choose a non-sequential design.');
  if (!design.raman)
    bad(
      'Add a sample with preset and sample.origin in mm, or save it with a target "raman" edit. See guide raman.',
    );
  const sample = validateSample(design.raman);
  checkKeys(options, [
    'method',
    'rays',
    'seed',
    'source',
    'detectors',
    'grid',
    'maps',
    'paths',
    'maxDepth',
    'depthMm',
    'glass',
  ]);
  const {
    method = 'combined',
    rays = 20000,
    grid = 32,
    seed = 42,
    maps = true,
    paths = false,
    maxDepth = 256,
  } = options;
  if (!['forward', 'adjoint', 'combined'].includes(method)) bad('Choose forward, adjoint or combined.');
  if (typeof paths !== 'boolean') bad('paths must be boolean.');
  if (typeof maps !== 'boolean') bad('maps must be boolean.');
  range(rays, 128, 1000000, 'rays', true);
  range(grid, 8, 64, 'grid', true);
  range(seed, 0, 2 ** 32 - 1, 'seed', true);
  range(maxDepth, 1, 1000, 'maxDepth', true);
  const thickness = sample.layers.reduce((n, l) => n + l.thickness, 0);
  const depthMm = range(options.depthMm ?? thickness, 1e-8, thickness + 1e-10, 'depthMm');
  const sources = lasersOf(design);
  if (!sources.length) bad('Add a monochromatic NSC_SR2A source.');
  const source = options.source ?? (sources.length === 1 ? sources[0].index : null);
  const laser = sources.find(o => o.index === source);
  if (!laser)
    bad(
      'Set options.source to one excitation source ID. Available IDs: ' +
        sources.map(o => o.index).join(', '),
    );
  const {info, pump} = laserInfo(design, laser);
  if (info.issue) bad(info.issue);
  const ids = receiversOf(design).map(o => o.index);
  if (!ids.length) bad('Add a detector or collector fiber core.');
  const detectors = options.detectors ?? (ids.length === 1 ? ids : []);
  if (
    !Array.isArray(detectors) ||
    !detectors.length ||
    new Set(detectors).size !== detectors.length ||
    detectors.some(i => !ids.includes(i))
  )
    bad('Set options.detectors to an array of distinct receiver IDs. Available IDs: ' + ids.join(', '));
  const shifts = sample.peaks.map(p => p.shift);
  const glass = prepareGlass(design, options.glass, method, shifts);
  const waves = [
    pump,
    ...shifts.map(shift => range(1 / (1 / pump - shift / 1e4), pump, 100, 'Stokes wavelength (µm)')),
  ];
  const optics = waves.map(w =>
    sample.layers.map(l => {
      const nm = w * 1000;
      const g = interpolate(l.g, nm, 'g');
      return {
        n: interpolate(l.n, nm, 'n'),
        g,
        muA: interpolate(l.muA, nm, 'muA'),
        muS: range(
          (interpolate(l.muSp, nm, 'muSp') * (785 / nm) ** l.power) / (1 - g),
          0,
          1e6,
          'scattering coefficient',
        ),
      };
    }),
  );
  // Ask the normal audit to resolve every material and coating at every required
  // wavelength. The native pump launcher selects the original laser line only.
  // Shallow-copy immutable fields (source.text, dependencies, glasses) and clone only mutated parts.
  const {raman: _, ...scene} = design;
  scene.wavelengths = design.wavelengths.map(w => ({...w, weight: w.value === pump ? 1 : 0}));
  for (const value of waves.slice(1)) scene.wavelengths.push({value, weight: 1});
  scene.header = design.header.map(line =>
    line.replace(/^(\s*FTYP\s+\S+\s+\S+\s+\S+\s+)(\S+)/i, (record, prefix, count) => {
      if (Number(count) !== design.wavelengths.length)
        bad('Active wavelength count mismatch in original design.');
      return prefix + scene.wavelengths.length;
    }),
  );
  // Strength is the probability of conversion per unit length (or relative
  // equivalent). Scale each photon by its Stokes-to-pump energy ratio.
  for (const l of sample.layers) l.strengths = l.strengths.map((x, k) => (x * pump) / waves[k + 1]);
  scene.objects = design.objects.map(o =>
    o.index === source
      ? {
          ...o,
          parameters: o.parameters.map(p => (Number(p.index) === 4 ? {...p, value: '0'} : p)),
        }
      : o,
  );
  const config = {
    sample,
    glass,
    optics,
    waves,
    source,
    detectors,
    method,
    grid,
    maps,
    paths,
    rays,
    seed,
    depthMm,
    maxDepth,
  };
  return {
    action: 'trace',
    design: scene,
    options: {sources: [{object: source, rays}], seed, maxDepth},
    raman: config,
  };
}

const sum = a => a.reduce((x, y) => x + y, 0);
function quantile(hist, edges, p) {
  const goal = p * sum(hist);
  if (!goal) return null;
  let before = 0;
  for (const [i, w] of hist.entries()) {
    if (before + w >= goal && w > 0) return edges[i] + ((edges[i + 1] - edges[i]) * (goal - before)) / w;
    before += w;
  }
  return edges.at(-1);
}
function glassReport(raw, q, warnings) {
  const optics = raw.optics.map((v, i) => {
    const {object, name, material, peaks} = q.glass[i];
    if (v.object !== object) bad('Glass response does not match the requested object.');
    const response = peaks.map(({band, ...p}) => {
      const row = v.bands[band];
      const {generatedPerCoefficient, detectedPerCoefficient, standardErrorPerCoefficient} = row;
      const efficiency = generatedPerCoefficient ? detectedPerCoefficient / generatedPerCoefficient : null;
      const calibrated =
        p.coefficient !== undefined
          ? {
              generatedW: p.coefficient * generatedPerCoefficient,
              detectedW: p.coefficient * detectedPerCoefficient,
              standardErrorW:
                standardErrorPerCoefficient == null ? null : p.coefficient * standardErrorPerCoefficient,
            }
          : {};
      return {...p, wavelengthNm: q.waves[band + 1] * 1000, ...row, efficiency, ...calibrated};
    });
    if (sum(response.map(p => p.generatedW ?? 0)) > 0.01 * raw.inputPower)
      warnings.push(
        'Glass object ' + object + ' exceeds 1% pump conversion. Check the first-order approximation.',
      );
    return {object, name, material, pumpTrackWmm: v.pumpTrackWmm, peaks: response};
  });
  return {method: 'adjoint', grid: {nx: raw.nx, ny: raw.nx, nz: raw.nz}, responseUnit: 'W·mm', optics};
}

export function reportRaman(raw, q, notes) {
  const {waves, sample, grid, depthMm, method, rays, seed, detectors, source} = q;
  const {threads, batches, inputPower, physicalMs, zEdges, layerAt, guidedLaunch} = raw;
  const warnings = [...notes];
  if (!sample.calibrated)
    warnings.push(
      'Relative peak strengths. Sample defaults are illustrative. Absolute signal requires calibrated coefficients.',
    );
  const result = {
    sampleName: sample.name,
    sourceSampling: 'random',
    executionEngine: 'native-raman',
    method,
    rays,
    seed,
    threads,
    maxDepth: q.maxDepth,
    batches,
    inputPower,
    source,
    detectors,
    fiberCores: raw.fiberCores ?? [],
    physicalMs,
    guidedLaunch: method !== 'forward' && guidedLaunch,
    pumpNm: waves[0] * 1000,
    unit: sample.calibrated ? 'W' : 'a.u.',
    depthMm,
    grid: {nx: grid, nz: layerAt.length, xEdges: raw.xEdges, zEdges, width: sample.width},
    warnings,
  };
  for (const mode of ['adjoint', 'forward']) {
    const r = raw[mode];
    if (!r) continue;
    const {detected, generated, standardErrors, efficiencyErrors, depth, fiber, glass, ...rest} = r;
    if (glass) result.glass = glassReport({...glass, inputPower}, q, warnings);
    // The conditional coupling denominator includes only light arriving from
    // the front inside the circular cores. A mixed set can include other sensors.
    const facet = ({peaks: _, ...f}) => ({
      ...f,
      coupling: f.frontIncident > 0 ? f.accepted / f.frontIncident : null,
    });
    const total = sum(detected),
      born = sum(generated);
    const layers = sample.layers.map((l, i) => ({
      name: l.name,
      detected: 0,
      startMm: zEdges[layerAt.indexOf(i)],
      endMm: zEdges[layerAt.lastIndexOf(i) + 1],
    }));
    depth.forEach((v, z) => {
      layers[layerAt[z]].detected += v;
    });
    for (const l of layers) l.fraction = total ? l.detected / total : null;
    const peaks = sample.peaks.map((peak, k) => ({
      ...peak,
      wavelengthNm: waves[k + 1] * 1000,
      generated: generated[k],
      detected: detected[k],
      efficiency: generated[k] ? detected[k] / generated[k] : null,
      standardError: detected[k] ? standardErrors[k] : null,
      efficiencyStandardError: detected[k] ? (efficiencyErrors?.[k] ?? null) : null,
      ...(fiber ? {fiber: facet(fiber.peaks[k])} : {}),
    }));
    result[mode] = {
      ...rest,
      generated: born,
      detected: total,
      efficiency: born ? total / born : null,
      standardError: total ? standardErrors.at(-1) : null,
      efficiencyStandardError: total ? (efficiencyErrors?.at(-1) ?? null) : null,
      ...(fiber ? {fiber: facet(fiber)} : {}),
      medianDepth: quantile(depth, zEdges, 0.5),
      depth90: quantile(depth, zEdges, 0.9),
      depth,
      layers,
      peaks,
    };
    if (!r.elasticPower) result[mode].elasticStandardError = null;
    if (!r.target) result[mode].targetStandardError = null;
    if (sample.calibrated && born > inputPower * 0.01)
      warnings.push(
        mode +
          ' — generated signal exceeds 1% of pump power. Check the weak-scattering approximation and coefficient units.',
      );
    if (!born)
      warnings.push(
        mode + ' — no Raman generation. Check sample placement, illumination and peak strengths.',
      );
    else if (!total)
      warnings.push(
        mode + ' — no detected signal resolved. Check receiver alignment and increase histories.',
      );
    else if (peaks.some(p => p.generated && (!p.detected || p.standardError > p.detected * 0.15)))
      warnings.push(
        mode +
          ' — at least one line is unresolved or has over 15% estimated sampling error. Increase histories.',
      );
    if (r.truncated)
      warnings.push(
        mode + ' — ' + r.truncated + ' paths stopped at the optical bounce limit. Increase maxDepth.',
      );
    if (r.internalRoulette > r.histories * 0.01)
      warnings.push(
        mode +
          ' — over 1% of histories ended by roulette inside optics after many internal reflections. Check for trapped paths and repeat with more seeds.',
      );
    if (r.edgeLosses > r.histories * 0.05)
      warnings.push(
        mode +
          ' — paths reached black lateral edges. Check convergence with a wider sample at comparable grid spacing.',
      );
  }
  if (result.forward && result.adjoint) {
    result.comparison = result.adjoint.peaks.map((a, i) => {
      const b = result.forward.peaks[i];
      const se = Math.hypot(a.standardError, b.standardError);
      return {
        shift: a.shift,
        relativeDifference: b.detected ? (a.detected - b.detected) / b.detected : null,
        sigma: se && a.detected && b.detected ? (a.detected - b.detected) / se : null,
      };
    });
    if (result.comparison.some(c => Math.abs(c.sigma) > 3))
      warnings.push(
        'Methods differ by over three estimated standard errors. Check grid convergence, reverse coating data and sampling.',
      );
  }
  return result;
}

// Evaluate each nonlinear metric on the same leave-one-batch-out pairs.
// A zero estimate cannot establish infinite rejection or a precise 100% loss.
function pairedError(a, b, extract, metric) {
  const values = a.map((row, i) => metric(extract(row), extract(b[i])));
  if (values.some(v => !Number.isFinite(v))) return null;
  const n = values.length,
    mean = sum(values) / n;
  return Math.sqrt(((n - 1) / n) * sum(values.map(v => (v - mean) ** 2)));
}

export function compareRamanInsertion(result, control, optic) {
  const insertion = {
    object: optic.index,
    name: optic.comment || optic.type,
    controlMs: control.physicalMs,
    ...(control.glass ? {controlGlass: control.glass} : {}),
  };
  const db = (after, before) => (after > 0 && before > 0 ? 10 * Math.log10(before / after) : null);
  const loss = (after, before) => (after > 0 && before > 0 ? 1 - after / before : null);
  for (const mode of ['adjoint', 'forward']) {
    const m = result[mode],
      c = control[mode];
    if (!m) continue;
    if (!m.omissions || !c.omissions) bad('Rebuild the native addon to use paired filter comparisons.');
    const se = (extract, metric) => pairedError(m.omissions, c.omissions, extract, metric);
    insertion[mode] = {
      laserBeforeW: c.elasticPower,
      laserBeforeSE: c.elasticStandardError,
      laserAfterW: m.elasticPower,
      laserAfterSE: m.elasticStandardError,
      rejectionDb: db(m.elasticPower, c.elasticPower),
      rejectionDbSE: se(row => row.elasticPower, db),
      ramanBefore: c.detected,
      ramanAfter: m.detected,
      ramanBeforeSE: c.standardError,
      ramanAfterSE: m.standardError,
      ramanLoss: loss(m.detected, c.detected),
      ramanLossSE: se(row => row.detected, loss),
      collectionBefore: c.efficiency,
      collectionAfter: m.efficiency,
      peaks: m.peaks.map((p, i) => ({
        shift: p.shift,
        wavelengthNm: p.wavelengthNm,
        before: c.peaks[i].detected,
        after: p.detected,
        loss: loss(p.detected, c.peaks[i].detected),
        lossSE: se(row => row.peaks[i], loss),
      })),
    };
    if (!m.elasticPower || !c.elasticPower)
      result.warnings.push(
        mode + ' — laser rejection unresolved. Zero accepted laser power is a sampling limit.',
      );
    if (m.truncated || c.truncated)
      result.warnings.push(
        mode + ' — optical paths truncated in the insertion comparison. Increase maxDepth.',
      );
    delete m.omissions;
  }
  for (const w of control.warnings) if (!result.warnings.includes(w)) result.warnings.push('Control — ' + w);
  return {...result, insertion};
}

// Same right-handed frame as the native transport grid. The ordinary live
// trace is an optics preview only. The slab participates in Raman runs.
export function sampleElement(s) {
  const unit = v => v.map(x => x / Math.hypot(...v));
  const cross = ([a, b, c], [x, y, z]) => [b * z - c * y, c * x - a * z, a * y - b * x];
  const n = unit(s.normal),
    u = unit(cross(Math.abs(n[1]) < 0.99 ? [0, 1, 0] : [0, 0, 1], n)),
    v = cross(n, u);
  const corners = z =>
    [
      [-1, -1],
      [-1, 1],
      [1, 1],
      [1, -1],
      [-1, -1],
    ].map(([x, y]) => s.origin.map((o, i) => o + z * n[i] + (s.width / 2) * (x * u[i] + y * v[i])));
  const lines = [corners(0)];
  let z = 0;
  for (const l of s.layers) lines.push(corners((z += l.thickness)));
  const back = lines.at(-1);
  for (let i = 0; i < 4; i++) lines.push([lines[0][i], back[i]]);
  return {
    id: 'raman-sample',
    kind: 'sample',
    label: s.name,
    draggable: false,
    position: s.origin,
    polylines: lines,
  };
}
