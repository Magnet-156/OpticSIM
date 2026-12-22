import {readFile, readdir} from 'node:fs/promises';
import {basename, extname, join} from 'node:path';
import {decodeOpticalFile, designMode, validateDesign} from '../lib/optics/model.ts';
import {importDesign, validateDesignInput, floatingApertures} from './design.mjs';
import {
  parseCatalogue,
  resolveGlassData,
  allowedRecords,
  refusedGlasses,
  builtInFallbacks,
  GLASS_REFUSAL_HINT,
} from './component.mjs';
import {OwbError} from './errors.mjs';

/** Load a whole design file (ZMX (.zmx) or native .optics.json) with an audit.
 *
 * The inherited importer blocks a design when it meets a record it does not
 * model, and its validator re-derives those errors from the original file
 * text kept in the design. load() keeps that rule: records stay blocking
 * unless the caller lists them in allowRecords after reviewing them. Only
 * when every blocking record has been allowed does the original text move
 * to originalSource (kept for provenance, no longer re-audited), so a
 * partial review never unblocks a design. Allowed records are listed in the
 * audit with what is not modelled. "non-optical" expands to records with no
 * effect on the nominal geometric ray paths. Records that cannot be
 * represented (model/pickup glasses, curvature solves) can never be allowed.
 * allowRecords may be one name instead of a list.
 *
 * Sequential glasses are resolved from the files that name them: from the AGF
 * catalogues named in the file's GCAT record, found in a Glasscat
 * folder (glassCatalogs, or OWB_CATALOG_DIR/Glasscat), plus any supplied AGF;
 * names no catalogue defines are left to the engine's built-in data. A glass
 * the engine refuses (AGF reference temperature other than 20 °C) is reported
 * as blocking here, with the engine's reason; a glass its catalogue defines
 * but the strict AGF parser rejected, and that is therefore left to built-in
 * data, raises a warning. */
const fail = (message, code = 'INVALID_REQUEST', extra) => {
  throw new OwbError(code, message, extra);
};
// FLAP (floating aperture) is optical: importDesign turns it into a circular aperture.
export const NON_OPTICAL = ['POPS', 'HIDE', 'MIRR', 'SLAB', 'MEMA', 'TOL', 'BLNK', 'SSID'];
const REASONS = {
  POPS: 'physical-optics propagation settings; no effect on geometric rays',
  HIDE: 'display setting',
  MIRR: 'display setting',
  SLAB: 'surface label',
  MEMA: 'mechanical semi-diameter (drawing)',
  TOL: 'tolerance data; no effect on the nominal design',
  SSID: 'surface identifier (integer label); no optical meaning',
  BLNK: 'tolerance data marker; no effect on the nominal design',
  COAT: 'coating kept on the surface (field coating) for the transmission analysis; geometric traces ignore it. Coatings are read from the coating files of OWB_CATALOG_DIR/Coatings or the design; an unreadable one (for example encrypted) counts as uncoated, with a warning',
  ROPD: 'OPD reference setting: the wavefront analysis here uses the chief-ray reference sphere',
  POLS: 'polarization not modelled: sequential tracing here is unpolarized',
  GFAC: 'pupil apodization is not modelled: rays are weighted uniformly',
  GLRS: 'global coordinate reference surface (layout)',
  ENVD: 'temperature/pressure ignored: indices at catalogue reference conditions',
  MNUM: 'multi-configuration data: only the nominal configuration is loaded',
  MOFF: 'multi-configuration operand: only the nominal configuration is loaded',
};
const isAir = m => ['', 'AIR'].includes(String(m ?? '').toUpperCase());

// The list, or one name; never-allowed records are refused by allowedRecords.
const expandAllowed = list =>
  new Set(allowedRecords(list).flatMap(r => (r === 'NON-OPTICAL' ? NON_OPTICAL : [r])));

/** The Glasscat folder: explicit, or OWB_CATALOG_DIR/Glasscat. */
export function glasscatFolder(explicit) {
  if (explicit !== undefined) return explicit;
  return process.env.OWB_CATALOG_DIR ? join(process.env.OWB_CATALOG_DIR, 'Glasscat') : null;
}

const parsedCatalogues = new Map();

/** COATING.DAT coating files for the coating names on a sequential design's surfaces
 * that its own coating files do not define: the files named in its COFN record,
 * then COATING.DAT, from OWB_CATALOG_DIR/Coatings. [{name, text}]. */
export async function catalogCoatingFiles(design, folder = process.env.OWB_CATALOG_DIR) {
  const names = new Set(
    (design.surfaces ?? []).map(s => String(s.coating ?? '').toUpperCase()).filter(n => n && n !== 'NONE'),
  );
  const own = (design.dependencies ?? [])
    .filter(d => d.kind === 'coatings')
    .map(d => d.text)
    .join('\n');
  const defined = n =>
    new RegExp(
      `^\\s*(COAT|TABLE|IDEAL2?|ENCRYPTED)\\s+${n.replace(/[.+]/g, '\\$&')}(\\.ZEC)?(\\s|$)`,
      'im',
    ).test(own);
  if (!folder || ![...names].some(n => !defined(n))) return [];
  const dir = join(folder, 'Coatings');
  let files;
  try {
    files = await readdir(dir);
  } catch {
    return [];
  }
  const text = [
    ...(design.header ?? []),
    ...String(design.originalSource?.text ?? design.source?.text ?? '').split(/\r?\n/),
  ];
  const wanted = text
    .filter(l => /^\s*COFN\b/i.test(l))
    .flatMap(l => l.trim().split(/\s+/).slice(1))
    .map(t => t.replace(/^"|"$/g, '').toUpperCase())
    .filter(t => t.endsWith('.DAT'));
  const out = [];
  for (const name of [...new Set([...wanted, 'COATING.DAT'])]) {
    const file = files.find(f => f.toUpperCase() === name);
    if (file) out.push({name: file, text: decodeOpticalFile(await readFile(join(dir, file))).text});
  }
  return out;
}

/** AGF catalogues named by GCAT, read from a Glasscat folder (case-insensitive).
 * Parsed catalogues are cached for the life of the process. */
export async function gcatCatalogues(folder, gcat) {
  if (!folder || !gcat?.length) return {catalogues: [], searched: []};
  let files;
  try {
    files = (await readdir(folder)).filter(f => extname(f).toLowerCase() === '.agf');
  } catch (error) {
    fail(`Cannot read the glass catalogue folder ${folder}: ${error.message}`);
  }
  const catalogues = [],
    searched = [];
  for (const name of gcat.map(c => String(c).toUpperCase())) {
    const file = files.find(f => basename(f, extname(f)).toUpperCase() === name);
    searched.push({catalog: name, file: file ? join(folder, file) : null});
    if (!file) continue;
    const path = join(folder, file);
    if (!parsedCatalogues.has(path))
      parsedCatalogues.set(path, parseCatalogue(decodeOpticalFile(await readFile(path)).text, `${name}.AGF`));
    catalogues.push({catalog: name, filename: file, ...parsedCatalogues.get(path)});
  }
  return {catalogues, searched};
}

export async function loadDesign({file, text, filename, allowRecords, glassCatalogs, agf, agfFiles}) {
  if ((file === undefined) === (text === undefined)) fail('Give the design as file (a path) or text.');
  const allow = expandAllowed(allowRecords);
  const source = file === undefined ? text : decodeOpticalFile(await readFile(file)).text;
  const name = file === undefined ? (filename ?? 'design.zmx') : basename(file);
  const design = importDesign(source, name);
  // Audit the importer's issues once each; allowed records become info issues.
  const seen = new Set(),
    kept = [],
    dropped = [];
  for (const issue of design.issues ?? []) {
    const key = JSON.stringify([issue.severity, issue.surface ?? null, issue.record ?? null, issue.message]);
    if (seen.has(key)) continue;
    seen.add(key);
    const record = String(issue.record ?? '').toUpperCase();
    if (issue.severity !== 'info' && record && allow.has(record))
      dropped.push({
        record,
        scope:
          issue.surface === undefined
            ? 'system'
            : (design.surfaces[issue.surface]?.id ?? `surface ${issue.surface}`),
        severity: issue.severity,
        message: issue.message,
        reason: REASONS[record] ?? 'allowed by the caller after review',
      });
    else kept.push(issue);
  }
  const configurations = Number(/^\s*MNUM\s+(\d+)/m.exec(source)?.[1] ?? 1);
  if (configurations > 1 && allow.has('MNUM'))
    fail(
      `The file has ${configurations} configurations; only single-configuration files can be loaded (MNUM cannot be allowed here).`,
    );
  design.issues = kept;
  // Allowed records are removed from the retained header and surface records
  // (which the validator re-exports and re-audits).
  const recordOf = line => String(line).trim().split(/\s+/)[0]?.toUpperCase();
  // 0.16.0: an allowed COAT record is kept as the surface's coating name (the
  // transmission analysis uses it; geometric traces ignore it).
  if (allow.has('COAT'))
    for (const surface of design.surfaces ?? []) {
      const coat = (surface.raw ?? [])
        .map(l => String(l).trim().split(/\s+/))
        .find(t => t[0]?.toUpperCase() === 'COAT');
      if (coat?.[1] && !['NONE', '_NONE_'].includes(coat[1].toUpperCase())) surface.coating = coat[1];
    }
  design.header = design.header.filter(line => !allow.has(recordOf(line)));
  for (const surface of design.surfaces ?? [])
    if (Array.isArray(surface.raw)) surface.raw = surface.raw.filter(line => !allow.has(recordOf(line)));
  // A design is unblocked only when every blocking record was reviewed.
  const unblocked = dropped.length > 0 && !kept.some(i => i.severity === 'error');
  if (unblocked && design.source) {
    design.originalSource = design.source;
    delete design.source;
  }
  const audit = {source: name, mode: designMode(design), dropped, configurations};
  const refused = [],
    fallbacks = [];
  const floating = floatingApertures(source, design);
  if (floating.length)
    Object.assign(audit, {
      floatingApertures: floating,
      floatingAperturesNote:
        'Floating apertures (FLAP) on a fixed semi-diameter were read as circular apertures at that semi-diameter: rays outside a lens edge are lost, as in standard sequential tracing. They do not follow later semi-diameter edits. On an automatic semi-diameter a floating aperture never clips and is not listed.',
    });
  if (designMode(design) === 'SEQ') {
    const folder = glasscatFolder(glassCatalogs);
    const {catalogues, searched} = await gcatCatalogues(folder, design.catalogs);
    for (const [i, entry] of [
      ...(agf ?? []).map((t, i) => ({text: t, filename: `SUPPLIED${i + 1}.AGF`})),
      ...(await Promise.all(
        (agfFiles ?? []).map(async path => ({
          text: decodeOpticalFile(await readFile(path)).text,
          filename: basename(path),
        })),
      )),
    ].entries())
      catalogues.push({
        catalog: basename(entry.filename, extname(entry.filename)).toUpperCase() || `SUPPLIED${i + 1}`,
        filename: entry.filename,
        ...parseCatalogue(entry.text, entry.filename),
      });
    const used = new Set(
      design.surfaces
        .map(s => String(s.material ?? '').toUpperCase())
        .filter(m => !isAir(m) && m !== 'MIRROR'),
    );
    const {byName, glassSources} = resolveGlassData({
      used,
      gcat: design.catalogs,
      embedded: design.glasses,
      catalogues,
    });
    const present = new Set(design.glasses.map(g => g.name.toUpperCase()));
    for (const [glassName, glass] of byName)
      if (!present.has(glassName)) design.glasses.push(structuredClone(glass));
    // What the engine will build: the design's own entry for each glass in use.
    refused.push(...refusedGlasses(design.glasses.filter(g => used.has(g.name.toUpperCase()))));
    fallbacks.push(...builtInFallbacks(glassSources));
    Object.assign(audit, {
      glassSources,
      glassCatalogFolder: folder,
      catalogues: catalogues.map(c => ({
        catalog: c.catalog,
        filename: c.filename,
        glasses: c.glasses.length,
        ...(c.rejected.length ? {rejected: c.rejected} : {}),
      })),
      ...(searched.some(s => !s.file)
        ? {missingCatalogues: searched.filter(s => !s.file).map(s => s.catalog)}
        : {}),
    });
  }
  const checked = validateDesignInput(design);
  const issues = validateDesign(checked);
  // Still to review: the errors other than records already allowed (the
  // design itself stays blocked by its re-audited original text meanwhile).
  const blocking = issues.filter(
      i => i.severity === 'error' && !(i.record && allow.has(String(i.record).toUpperCase())),
    ),
    warnings = issues.filter(i => i.severity === 'warning');
  if (!blocking.length && issues.some(i => i.severity === 'error'))
    blocking.push(...issues.filter(i => i.severity === 'error'));
  blocking.push(
    ...refused.map(r => ({severity: 'error', ...r, message: r.reason, hint: GLASS_REFUSAL_HINT})),
  );
  // Warnings of the file itself (for example a short field list) are no longer
  // re-derived once the original text has moved to originalSource: keep them.
  const issueKey = i => JSON.stringify([i.surface ?? null, i.record ?? null, i.message]);
  const derived = new Set(warnings.map(issueKey));
  warnings.push(...kept.filter(i => i.severity === 'warning' && !derived.has(issueKey(i))));
  warnings.push(...fallbacks.map(row => ({severity: 'warning', ...row})));
  Object.assign(audit, {
    ready: !blocking.length,
    blocking,
    warnings,
    note: blocking.length
      ? `The design is blocked by the issues listed. Review each record; pass the ones that do not change your optics in allowRecords (they are listed as dropped and kept as info issues), or fix the file.${refused.length ? ` A glass the engine refuses cannot be allowed. ${GLASS_REFUSAL_HINT}` : ''}`
      : 'Ready to trace. Records listed as dropped are not modelled.',
  });
  return {design: checked, audit};
}
