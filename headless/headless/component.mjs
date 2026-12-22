import {createDesign, importDesign, validateDesignInput, floatingApertures} from './design.mjs';
import {designMode, unitScale, decodeOpticalFile} from '../lib/optics/model.ts';
import {parseAgf} from '../lib/optics/files.ts';
import {OwbError} from './errors.mjs';

/** Vendor components (for example Thorlabs .zmx files) as reusable parts.
 *
 * extractComponent() keeps only the geometry and glass of a range of physical
 * surfaces and audits every vendor record it does not carry over:
 * - system records (fields, aperture, wavelengths, aiming, polarization, OPD
 *   reference, environment, ...) describe the vendor's demonstration system,
 *   not the part; the target design defines its own;
 * - surface records with no effect on geometric ray paths are dropped and
 *   listed (physical-optics settings, display flags, coatings: the sequential
 *   adapter has no radiometry); floating apertures (FLAP) are optical and are
 *   carried over as circular apertures by importDesign where the
 *   semi-diameter is fixed;
 * - anything else on the extracted surfaces (solves, obscurations, aperture
 *   offsets, unknown records) blocks extraction unless the caller explicitly
 *   allows that record after reviewing it; model and pickup glasses block and
 *   can never be allowed (NEVER_ALLOWED, shared with load).
 * Glasses must resolve exactly (catalogue or supplied AGF); nothing is
 * substituted. A glass the engine refuses (AGF reference temperature other
 * than 20 °C) blocks extraction; a glass its catalogue defines but the strict
 * parser rejected, and that is left to built-in data, is named in the notes.
 */
const fail = (message, code = 'INVALID_REQUEST', extra) => {
  throw new OwbError(code, message, extra);
};
const DROPPED = {
  POPS: 'physical-optics propagation settings; no effect on geometric ray tracing',
  COAT: 'coating; the sequential adapter traces geometry only (no radiometry), so the coating is not modelled',
  HIDE: 'display setting',
  MIRR: 'mirror-substrate display setting',
  SLAB: 'surface label',
  MEMA: 'mechanical semi-diameter (drawing only)',
  DIAM: 'semi-diameter solve; the saved value is kept (used for drawing and geometry checks only)',
  SSID: 'surface identifier (one integer label per surface in newer ZMX files); no optical meaning',
  // A stock part is fixed: solves, pickups and variable flags only say how
  // the vendor's file was built; the saved values are the part's geometry.
  CURV: 'curvature solve, pickup or variable flag: the saved curvature is the part geometry and is kept',
  PKUP: 'pickup: the saved value is kept',
  PPAR: 'parameter pickup: the saved value is kept',
  PZUP: 'thickness pickup: the saved value is kept',
  VPAR: 'variable-parameter flag (optimisation status only)',
  VCON: 'variable-conic flag (optimisation status only)',
  MAZH: 'record with all-zero values (default; 13,550 of 13,550 stock-catalogue occurrences are "0 0")',
};
// Dropped even though the importer reports them as errors (MAZH only when all zero).
const ALWAYS_DROPPED = new Set(['POPS', 'COAT', 'SSID', 'CURV', 'PKUP', 'PPAR', 'PZUP', 'VPAR', 'VCON']);
const zeroRecord = (surface, record) =>
  (surface?.raw ?? [])
    .filter(line => line.trim().split(/\s+/)[0]?.toUpperCase() === record)
    .every(line =>
      line
        .trim()
        .split(/\s+/)
        .slice(1)
        .every(v => Number(v) === 0),
    );
export const VENDOR_RECORDS = DROPPED;

/** Records that can never be allowed, in load and in component: the importer
 * cannot represent what they say, so allowing them would change the optics. */
export const NEVER_ALLOWED = {
  GLAS: 'a model, index or pickup glass cannot be replaced by a catalogue glass',
  CURV: 'curvature solves and pickups are not evaluated',
};

/** allowRecords as upper-case record names: a list of names, or one name. */
export function allowedRecords(list) {
  if (list === undefined) return [];
  const names = typeof list === 'string' ? [list] : list;
  if (!Array.isArray(names) || names.some(r => typeof r !== 'string' || !r.trim()))
    fail('allowRecords must list record names (for example ["POPS", "COAT"]) or "non-optical".');
  const records = names.map(r => r.trim().toUpperCase());
  for (const record of records)
    if (NEVER_ALLOWED[record]) fail(`${record} cannot be allowed: ${NEVER_ALLOWED[record]}.`);
  return records;
}

/** Why the engine refuses to build a catalogue glass, or null. The same rule
 * and wording as CatalogueGlass in public/engine/bridge.py (the 7th value of
 * the AGF TD record is the reference temperature), so load, component and
 * library can say so before the first trace does. */
export function glassRefusal(glass) {
  const thermal = glass?.thermal;
  return Array.isArray(thermal) && thermal.length >= 7 && Math.abs(thermal[6] - 20) > 1e-9
    ? `${glass.name}: catalogue reference temperature is not 20°C; thermal normalization is required.`
    : null;
}
export const GLASS_REFUSAL_HINT =
  'Thermal normalisation is not implemented: choose a glass whose catalogue is defined at 20 °C.';

/** The glasses of a resolved set that the engine refuses: [{glass, catalog, reason}]. */
export function refusedGlasses(glasses) {
  return [...glasses].flatMap(glass => {
    const reason = glassRefusal(glass);
    return reason ? [{glass: glass.name, catalog: glass.catalog, reason}] : [];
  });
}

/** One sentence per glass that a catalogue defines but the strict parser
 * rejected, and that is therefore left to the engine's built-in data. */
export function builtInFallbacks(glassSources) {
  return glassSources
    .filter(g => g.source === 'built-in' && g.rejectedIn?.length)
    .map(g => ({
      glass: g.name,
      message: `${g.name}: the entry in ${g.rejectedIn.map(r => `${r.catalog} was rejected (${r.reason.replace(/\.$/, '')})`).join(', the entry in ')}, so the engine's built-in data for this glass name is used instead of the catalogue's.`,
    }));
}

/** Parse an AGF catalogue glass by glass with the inherited strict parser.
 * A glass whose own records are invalid (for example a "no data" transmission
 * of -999) is left out and reported, instead of rejecting the whole
 * catalogue; nothing is repaired or substituted. */
export function parseCatalogue(text, filename) {
  const lines = text.split(/\r\n?|\n/);
  const starts = lines.flatMap((line, i) => (/^\s*NM\s/i.test(line) ? [i] : []));
  if (!starts.length) return {glasses: parseAgf(text, filename), rejected: []}; // the inherited "not an AGF" error
  const glasses = [],
    rejected = [];
  starts.forEach((start, k) => {
    const block = lines.slice(start, starts[k + 1] ?? lines.length).join('\n');
    try {
      glasses.push(...parseAgf(block, filename));
    } catch (error) {
      rejected.push({name: String(block.trim().split(/\s+/)[1] ?? '?').toUpperCase(), reason: error.message});
    }
  });
  return {glasses, rejected};
}

/** Glass data as a ZMX loader would find it: glasses embedded in the file, then
 * supplied AGF catalogues in the order of the file's GCAT record, then any
 * other supplied catalogue. A name no supplied catalogue defines is left to
 * the engine's built-in data. Every choice is recorded.
 * catalogues: [{catalog, glasses, rejected}]. */
export function resolveGlassData({used, gcat, embedded = [], catalogues}) {
  const order = (gcat ?? []).map(c => String(c).toUpperCase());
  const rank = g => {
    const i = order.indexOf(String(g.catalog).toUpperCase());
    return i < 0 ? order.length : i;
  };
  const supplied = catalogues
    .flatMap(c => c.glasses)
    .map((g, k) => ({g, k}))
    .sort((x, y) => rank(x.g) - rank(y.g) || x.k - y.k)
    .map(x => x.g);
  const byName = new Map(),
    glassSources = [];
  for (const name of used) {
    const inFile = embedded.find(g => g.name.toUpperCase() === name),
      candidates = supplied.filter(g => g.name.toUpperCase() === name);
    const chosen = inFile ?? candidates[0];
    if (chosen) byName.set(name, chosen);
    const others = [...new Set(candidates.filter(g => g !== chosen).map(g => g.catalog))];
    const rejectedIn = catalogues.flatMap(c =>
      c.rejected.filter(r => r.name === name).map(r => ({catalog: c.catalog, reason: r.reason})),
    );
    glassSources.push({
      name,
      source: inFile ? 'embedded in the file' : chosen ? 'AGF' : 'built-in',
      ...(chosen && !inFile ? {catalog: chosen.catalog, inGcat: rank(chosen) < order.length} : {}),
      ...(others.length ? {alsoDefinedIn: others} : {}),
      ...(rejectedIn.length ? {rejectedIn} : {}),
    });
  }
  return {byName, glassSources};
}

function readText(input) {
  if (typeof input.text === 'string') return input.text;
  fail('Provide the component file content as text (the CLI and file-aware operations read files for you).');
}

const isAir = m => ['', 'AIR'].includes(String(m ?? '').toUpperCase());

/** Contiguous glass runs: [{from, to, glasses, mirror}] over the given surfaces. */
export function elementsOf(surfaces) {
  const out = [];
  for (let i = 0; i < surfaces.length; i++) {
    const s = surfaces[i];
    if (String(s.material).toUpperCase() === 'MIRROR') {
      out.push({from: s.id, to: s.id, glasses: [], mirror: true, surfaces: [s]});
      continue;
    }
    if (isAir(s.material) || s.type === 'COORDBRK') continue;
    const start = i,
      glasses = [];
    while (
      i < surfaces.length &&
      !isAir(surfaces[i].material) &&
      String(surfaces[i].material).toUpperCase() !== 'MIRROR'
    ) {
      glasses.push(String(surfaces[i].material).toUpperCase());
      i++;
    }
    const end = Math.min(i, surfaces.length - 1);
    out.push({
      from: surfaces[start].id,
      to: surfaces[end].id,
      glasses,
      mirror: false,
      surfaces: surfaces.slice(start, end + 1),
    });
  }
  return out;
}

/** Shape name from the outer radii (positive radius: centre of curvature after the surface). */
export function elementType(element) {
  if (element.mirror)
    return element.surfaces[0].radius === 0
      ? 'flat mirror'
      : element.surfaces[0].radius < 0
        ? 'concave mirror'
        : 'convex mirror';
  const first = element.surfaces[0],
    last = element.surfaces.at(-1);
  const aspheric = element.surfaces.some(s => ['TOROIDAL', 'BICONICX'].includes(s.type))
    ? 'anamorphic (toroidal/biconic) '
    : element.surfaces.some(s => ['EVENASPH', 'ODDASPHE'].includes(s.type))
      ? 'aspheric '
      : '';
  if (element.glasses.length >= 2)
    return `${aspheric}cemented ${element.glasses.length === 2 ? 'doublet' : element.glasses.length === 3 ? 'triplet' : `${element.glasses.length}-glass group`}`;
  const [r1, r2] = [first.radius, last.radius];
  const front = r1 === 0 ? 'plano' : r1 > 0 ? 'convex' : 'concave',
    back = r2 === 0 ? 'plano' : r2 < 0 ? 'convex' : 'concave';
  if (front === 'plano' && back === 'plano') return 'window/plate';
  if (front === 'plano' || back === 'plano') return `${aspheric}plano-${front === 'plano' ? back : front}`;
  if (front === back) return `${aspheric}bi${front}`;
  return `${aspheric}meniscus`;
}

/** Extract physical surfaces [from..to] of a vendor file as a component design. */
const SUPPORTED_TYPES = new Set([
  'STANDARD',
  'EVENASPH',
  'ODDASPHE',
  'COORDBRK',
  'TOROIDAL',
  'BICONICX',
  'PARAXIAL',
  'IRREGULA',
]);

export function extractComponent(input) {
  const filename = input.filename ?? 'component.zmx';
  const allow = new Set(allowedRecords(input.allowRecords));
  let text = readText(input);
  // Surface types the engine does not trace are refused by name (the
  // importer would otherwise fail on their parameter records).
  const types = [...new Set([...text.matchAll(/^\s*TYPE\s+(\S+)/gm)].map(m => m[1].toUpperCase()))].filter(
    t => !SUPPORTED_TYPES.has(t),
  );
  if (types.length)
    fail(
      `${filename} uses surface type ${types.join(', ')}, which the engine does not trace (supported: standard, even and odd aspheres, coordinate breaks, toroidal, biconic, paraxial).`,
      'UNSUPPORTED',
    );
  // An empty NAME record would fail validation: name the design after the file.
  text = text.replace(/^(\s*NAME)[ \t]*$/m, `$1 ${filename.replace(/[\r\n]/g, ' ')}`);
  // A floating-stop aperture without a value says nothing about the part: the
  // component's pupil is set from its front surface below.
  const floating =
    /^\s*FLOA\b/m.test(text) ||
    (/^\s*ENPD\s+(-?[0-9.]+(?:[eE][-+]?\d+)?)?\s*$/m.test(text) &&
      !(Number(/^\s*ENPD\s+(\S+)/m.exec(text)?.[1]) > 0));
  if (floating)
    text = /^\s*FLOA\b/m.test(text)
      ? text.replace(/^(\s*)FLOA\b.*$/m, '$1ENPD 1')
      : text.replace(/^(\s*)ENPD\b.*$/m, '$1ENPD 1');
  const vendor = importDesign(text, filename);
  if (designMode(vendor) !== 'SEQ')
    fail(
      'Only sequential vendor prescriptions can be extracted as components (NSC parts can be added as NSC objects).',
      'UNSUPPORTED',
    );
  const physical = vendor.surfaces.slice(1, -1);
  if (!physical.length) fail('The file has no physical surfaces.');
  const pick = id => {
    const i = vendor.surfaces.findIndex(s => s.id === id);
    if (i < 1 || i > vendor.surfaces.length - 2)
      fail(
        `Surface ${id} is not a physical surface of ${filename}. Available: ${physical.map(s => s.id).join(', ')}.`,
      );
    return i;
  };
  const a = input.from ? pick(input.from) : 1,
    b = input.to ? pick(input.to) : vendor.surfaces.length - 2;
  if (a > b) fail('from must not come after to.');
  const range = vendor.surfaces.slice(a, b + 1);
  if (range.some(s => s.type === 'COORDBRK'))
    fail('Components with coordinate breaks are not supported; extract a range without them.', 'UNSUPPORTED');
  const endMedium = String(vendor.surfaces[b].material ?? '').toUpperCase();
  if (!isAir(endMedium) && endMedium !== 'MIRROR' && endMedium !== 'VACUUM')
    fail(
      `The range ends inside glass (${vendor.surfaces[b].material}); extend 'to' to the surface where the part ends.`,
    );
  const dropped = [],
    blocking = [];
  // The importer can report an issue twice (parser and validator); audit each once.
  const seen = new Set();
  const lastIndex = vendor.surfaces.length - 2;
  for (const issue of vendor.issues ?? []) {
    const key = JSON.stringify([issue.severity, issue.surface ?? null, issue.record ?? null, issue.message]);
    if (issue.severity === 'info' || seen.has(key)) continue;
    seen.add(key);
    if (issue.surface === undefined || issue.surface === null) {
      dropped.push({
        scope: 'system',
        record: issue.record ?? null,
        reason: 'vendor demonstration-system setting; the target design defines its own',
        message: issue.message,
      });
      continue;
    }
    if (issue.surface < a || issue.surface > b) continue;
    const record = String(issue.record ?? '').toUpperCase(),
      surface = vendor.surfaces[issue.surface].id;
    // The gap after the part is the vendor's image distance, not part geometry.
    if (issue.surface === b && /infinite gap|virtual propagation/.test(issue.message)) {
      dropped.push({
        scope: surface,
        record: record || null,
        reason:
          "the vendor's image distance after the part is not part of the component (it is replaced below)",
        message: issue.message,
      });
      continue;
    }
    if (
      (DROPPED[record] && issue.severity !== 'error') ||
      ALWAYS_DROPPED.has(record) ||
      (record === 'MAZH' && zeroRecord(vendor.surfaces[issue.surface], 'MAZH'))
    )
      dropped.push({scope: surface, record, reason: DROPPED[record], message: issue.message});
    else if (allow.has(record))
      dropped.push({
        scope: surface,
        record,
        reason: 'allowed by the caller after review',
        message: issue.message,
      });
    else blocking.push({surface, record, severity: issue.severity, message: issue.message});
  }
  if (blocking.length)
    fail(
      `Component extraction blocked by records that may change the optics: ${blocking.map(b => `${b.surface} ${b.record}`).join(', ')}. Review them and pass allowRecords to accept, or extract another range.`,
      'PHYSICS_REJECTED',
      {details: {blocking}},
    );
  // Catalogues given explicitly (or found beside the part) come before the
  // pre-parsed ones (a Glasscat folder) when GCAT ranks them equally.
  const catalogues = [
    ...(input.agf ?? []).map((entry, i) => {
      const filename =
        typeof entry === 'string' ? `SUPPLIED${i + 1}.AGF` : (entry.filename ?? `SUPPLIED${i + 1}.AGF`);
      return {
        catalog: filename.replace(/\.[^.]+$/, '').toUpperCase(),
        ...parseCatalogue(typeof entry === 'string' ? entry : entry.text, filename),
      };
    }),
    ...(input.catalogues ?? []),
  ];
  const agf = catalogues.flatMap(c => c.glasses);
  const used = new Set(
    range.map(s => String(s.material).toUpperCase()).filter(m => !isAir(m) && m !== 'MIRROR'),
  );
  const {byName, glassSources} = resolveGlassData({
    used,
    gcat: vendor.catalogs,
    embedded: vendor.glasses,
    catalogues,
  });
  // A glass the engine will refuse blocks the part now, not at the first trace.
  const refused = refusedGlasses(byName.values());
  if (refused.length)
    fail(
      `Component extraction blocked by glass data the engine refuses: ${refused.map(r => r.reason).join(' ')} ${GLASS_REFUSAL_HINT}`,
      'PHYSICS_REJECTED',
      {details: {glasses: refused}},
    );
  // A clean design: the part, an object at infinity and an image surface.
  const template = createDesign({preset: 'singlet'});
  const prefix = input.prefix ?? 'c';
  // Flat zero-thickness air surfaces in front of the part (vendor dummies,
  // often the stop) carry no geometry and are left out.
  const notes = builtInFallbacks(glassSources).map(row => row.message);
  let lead = 0;
  while (
    lead < range.length - 1 &&
    range[lead].type === 'STANDARD' &&
    range[lead].radius === 0 &&
    isAir(range[lead].material) &&
    range[lead].thickness === 0
  )
    lead++;
  if (lead)
    notes.push(
      `Left out ${lead} flat zero-thickness air surface(s) in front of the part (${range
        .slice(0, lead)
        .map(x => x.id)
        .join(', ')}).`,
    );
  const surfaces = range.slice(lead).map((s, k) => ({
    ...structuredClone(s),
    id: `${prefix}${k + 1}`,
    comment: [s.comment, `from ${filename} ${s.id}`].filter(Boolean).join(' · ').slice(0, 200),
    stop: false,
    raw: [],
  }));
  surfaces[0].stop = true;
  // The gap after the part is the vendor's demonstration focus; a virtual
  // (negative) or infinite one is not part of the component: use 0 and record it.
  if (surfaces.at(-1).thickness === 'Infinity') {
    notes.push(
      "The vendor's image distance after the part is infinite; the stand-alone component uses 0. Set gapAfter when inserting.",
    );
    surfaces.at(-1).thickness = 0;
  }
  // After an odd number of mirrors light travels towards -z (negative thicknesses).
  const direction = surfaces.filter(s => String(s.material).toUpperCase() === 'MIRROR').length % 2 ? -1 : 1;
  if (typeof surfaces.at(-1).thickness === 'number' && surfaces.at(-1).thickness * direction < 0) {
    notes.push(
      `The vendor's image distance after the part (${surfaces.at(-1).thickness}) is virtual; the stand-alone component uses 0. Set gapAfter when inserting.`,
    );
    surfaces.at(-1).thickness = 0;
  }
  if (floating)
    notes.push(
      "The vendor file uses a floating-stop aperture; the component's entrance pupil is set from its front semi-diameter.",
    );
  const edges = floatingApertures(text, vendor).filter(row =>
    range.slice(lead).some(s => s.id === row.surface),
  );
  if (edges.length)
    notes.push(
      `Floating apertures (FLAP) on ${edges.map(row => row.surface).join(', ')} are carried over as circular apertures at the fixed semi-diameter: rays outside the lens edge are lost.`,
    );
  // The first surface is the stop of the stand-alone component: keep the
  // vendor's entrance pupil when it fits that surface, else fill 80% of it.
  // Parts without a front semi-diameter use their largest one (else 1 unit).
  const front =
    surfaces[0].semiDiameter > 0
      ? surfaces[0].semiDiameter
      : Math.max(0, ...surfaces.map(s => s.semiDiameter));
  const epd =
    front > 0
      ? !floating &&
        vendor.aperture.type === 'EPD' &&
        vendor.aperture.value > 0 &&
        vendor.aperture.value <= 2 * front
        ? vendor.aperture.value
        : 1.6 * front
      : !floating && vendor.aperture.value > 0
        ? vendor.aperture.value
        : 1;
  const name = input.name ?? (range[0].comment || vendor.name || filename).slice(0, 120);
  const design = validateDesignInput({
    ...template,
    name,
    units: vendor.units,
    catalogs: [...vendor.catalogs],
    glasses: [...byName.values()],
    issues: [],
    surfaces: [
      {...template.surfaces[0], thickness: 'Infinity'},
      ...surfaces,
      {...template.surfaces.at(-1), semiDiameter: Math.max(...surfaces.map(s => s.semiDiameter), 1)},
    ],
    aperture: {type: 'EPD', value: epd},
    fields: [{x: 0, y: 0, weight: 1}],
    fieldType: 0,
    aiming: 'paraxial',
    // The part's own design wavelengths unless the caller chooses others.
    wavelengths: input.wavelengths
      ? input.wavelengths.map(value => ({value, weight: 1}))
      : structuredClone(vendor.wavelengths),
    primary: input.wavelengths ? Math.min(input.primary ?? 0, input.wavelengths.length - 1) : vendor.primary,
  });
  return {
    component: design,
    provenance: {
      file: filename,
      vendorName: vendor.name,
      units: vendor.units,
      range: [vendor.surfaces[a].id, vendor.surfaces[b].id],
      vendorGapAfter: vendor.surfaces[b].thickness,
      vendorPrimaryWavelength: vendor.wavelengths[vendor.primary]?.value ?? null,
      catalogs: vendor.catalogs,
      suppliedAgf: [...new Set(agf.map(g => g.catalog))],
    },
    audit: {
      dropped,
      glassSources,
      ...(notes.length ? {notes} : {}),
      note: "Only surface type, radius, thickness, glass, conic, aspheric terms, semi-diameter and clear apertures are carried over. Glasses must resolve exactly: embedded data, then supplied AGF catalogues in the file's GCAT order, then the built-in catalogue.",
    },
    elements: elementsOf(surfaces).map(e => ({
      from: e.from,
      to: e.to,
      glasses: e.glasses,
      type: elementType(e),
    })),
  };
}

/** Lengths of a component in the target design's units (aspheric terms included). */
export function rescale(surfaces, k) {
  if (k === 1) return surfaces;
  return surfaces.map(s => {
    const out = {
      ...s,
      radius: s.radius * k,
      semiDiameter: s.semiDiameter * k,
      aperture: {
        ...s.aperture,
        min: s.aperture.min * k,
        max: s.aperture.max * k,
        x: s.aperture.x * k,
        y: s.aperture.y * k,
      },
    };
    if (typeof s.thickness === 'number') out.thickness = s.thickness * k;
    if (s.type === 'EVENASPH') out.params = s.params.map((c, j) => c * k ** (1 - 2 * (j + 1)));
    if (s.type === 'ODDASPHE') out.params = s.params.map((c, j) => c * k ** (1 - (j + 1)));
    // 0.17.0: x radius / radius of rotation / focal length are lengths; the
    // toroidal y^(2j) terms (parameter j+1) scale as k^(1-2j); conics and the OPD mode do not scale.
    if (s.type === 'TOROIDAL') out.params = s.params.map((c, j) => (j === 0 ? c * k : c * k ** (1 - 2 * j)));
    if (s.type === 'BICONICX' || s.type === 'PARAXIAL')
      out.params = s.params.map((c, j) => (j === 0 ? c * k : c));
    // 0.18.0: decentres and the Zs, Za, Zc terms are lengths; tilts and the angle are not.
    if (s.type === 'IRREGULA') out.params = s.params.map((c, j) => ([2, 3, 7].includes(j) ? c : c * k));
    return out;
  });
}

/** Parameters of a surface seen from the other side: sag terms change sign
 * (aspheric terms, the toroidal radius of rotation and y terms, the biconic x
 * radius); conics, the ideal lens focal length and its OPD mode do not. */
function flipParams(s) {
  const negate = c => (c === 0 ? 0 : -c);
  if (['EVENASPH', 'ODDASPHE', 'TOROIDAL'].includes(s.type)) return s.params.map(negate);
  if (s.type === 'BICONICX') return s.params.map((c, j) => (j === 0 ? negate(c) : c));
  // 0.18.0: the part is turned about its y axis (x -> -x, z -> -z): decentre x,
  // tilt about x, the three sag terms and the angle change sign.
  if (s.type === 'IRREGULA') return s.params.map((c, j) => ([1, 3].includes(j) ? c : negate(c)));
  return s.params;
}

/** Physical surfaces of a component design, optionally reversed (light enters
 * through the other face): order reversed, radii and aspheric terms negated,
 * and each medium moved to the gap it now follows. The gap after the reversed
 * part keeps the original gap after the part (a nominal value: refocus). */
export function componentSurfaces(component, {flip = false} = {}) {
  const part = structuredClone(component.surfaces.slice(1, -1));
  if (!flip) return part;
  const k = part.length;
  return part.map((_, i) => {
    const s = part[k - 1 - i];
    return {
      ...s,
      radius: s.radius === 0 ? 0 : -s.radius,
      params: flipParams(s),
      material: i < k - 1 ? part[k - 2 - i].material : 'AIR',
      thickness: i < k - 1 ? part[k - 2 - i].thickness : part[k - 1].thickness,
    };
  });
}

export function mergeMaterials(target, component) {
  const glasses = [...target.glasses];
  for (const g of component.glasses) {
    const existing = glasses.find(x => x.name.toUpperCase() === g.name.toUpperCase());
    if (!existing) glasses.push(structuredClone(g));
    else if (
      JSON.stringify([existing.formula, existing.coefficients, existing.min, existing.max]) !==
      JSON.stringify([g.formula, g.coefficients, g.min, g.max])
    )
      fail(
        `Glass ${g.name} is defined differently in the design and the component; rename one before combining.`,
      );
  }
  return {
    glasses,
    catalogs: [...new Set([...target.catalogs, ...component.catalogs].map(c => c.toUpperCase()))],
  };
}

/** Insert a component before surface `before`.
 * gapBefore (optional) sets the thickness of the surface preceding the
 * component; gapAfter sets the thickness after the component's last surface
 * (default: the component's own last thickness, for example the vendor's
 * back focal distance). Surface IDs become `${prefix}1..n`. */
export function insertComponent(design, component, {before, gapBefore, gapAfter, flip = false, prefix} = {}) {
  if (designMode(design) !== 'SEQ' || designMode(component) !== 'SEQ')
    fail('Components are inserted into sequential designs.', 'UNSUPPORTED');
  const target = structuredClone(design);
  const index = target.surfaces.findIndex(s => s.id === before);
  if (index < 1) fail(`before must be an existing surface after the object (got ${before}).`);
  for (const [key, value] of [
    ['gapBefore', gapBefore],
    ['gapAfter', gapAfter],
  ])
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0))
      fail(`${key} must be a nonnegative length in the design's units.`);
  const k = unitScale[component.units] / unitScale[target.units];
  let part = rescale(componentSurfaces(component, {flip}), k);
  const base =
    prefix ??
    `L${
      target.surfaces
        .filter(s => /^L\d+\./.test(s.id))
        .map(s => Number(s.id.split('.')[0].slice(1)))
        .reduce((m, v) => Math.max(m, v), 0) + 1
    }.`;
  part = part.map((s, i) => ({...s, id: `${base}${i + 1}`, stop: false}));
  if (part.some(s => target.surfaces.some(t => t.id === s.id)))
    fail(`Surface IDs with prefix ${base} already exist; choose another prefix.`);
  if (gapAfter !== undefined) part.at(-1).thickness = gapAfter;
  if (gapBefore !== undefined) {
    if (index - 1 === 0 && target.surfaces[0].thickness === 'Infinity')
      fail('The object is at infinity; gapBefore cannot be set on the object surface.');
    target.surfaces[index - 1].thickness = gapBefore;
  }
  if (!isAir(target.surfaces[index - 1].material))
    fail(
      `Surface ${target.surfaces[index - 1].id} is followed by glass; insert components only into air gaps.`,
    );
  target.surfaces.splice(index, 0, ...part);
  Object.assign(target, mergeMaterials(target, component));
  return {design: validateDesignInput(target), surfaces: part.map(s => s.id), scale: k};
}

/** Replace surfaces [from..to] by a component. The gap before is unchanged;
 * gapAfter defaults to the original gap after `to`, so downstream surfaces
 * keep their distance from the new part. */
export function replaceElement(design, component, {from, to, gapAfter, flip = false, prefix} = {}) {
  const target = structuredClone(design);
  const a = target.surfaces.findIndex(s => s.id === from),
    b = target.surfaces.findIndex(s => s.id === to);
  if (a < 1 || b < a || b > target.surfaces.length - 2)
    fail('from..to must be a range of intermediate surfaces.');
  if (!isAir(target.surfaces[b].material))
    fail(`${to} is followed by glass: extend the range to the end of the element.`);
  const stopInside = target.surfaces.slice(a, b + 1).some(s => s.stop);
  const after = target.surfaces[b + 1].id,
    originalGap = target.surfaces[b].thickness;
  target.surfaces.splice(a, b - a + 1);
  const inserted = insertComponent({...target, surfaces: target.surfaces.map(s => ({...s}))}, component, {
    before: after,
    gapAfter: gapAfter ?? originalGap,
    flip,
    prefix,
  });
  if (stopInside) {
    // Keep a valid aperture stop: move it to the new part's first surface.
    const d = inserted.design;
    d.surfaces.forEach(s => {
      s.stop = s.id === inserted.surfaces[0];
    });
    return {...inserted, design: validateDesignInput(d), stopMoved: inserted.surfaces[0]};
  }
  return inserted;
}

/** Read a component file (bytes) with the importer's encoding detection. */
export function decodeComponentFile(bytes) {
  return decodeOpticalFile(bytes).text;
}
