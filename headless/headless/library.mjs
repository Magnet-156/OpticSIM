import {readdir, readFile, stat} from 'node:fs/promises';
import {join, relative, basename, extname, resolve} from 'node:path';
import {decodeOpticalFile, unitScale} from '../lib/optics/model.ts';
import {
  extractComponent,
  parseCatalogue,
  resolveGlassData,
  refusedGlasses,
  elementsOf,
  elementType,
  GLASS_REFUSAL_HINT,
} from './component.mjs';
import {sequentialGeometry} from './geometry.mjs';
import {gcatCatalogues} from './load.mjs';
import {readZmf, zmxFacts} from './zmf.mjs';
import {OwbError, errorObject} from './errors.mjs';

/** Local library of vendor parts: a folder of .zmx downloads (for example
 * from Thorlabs) and/or stock-lens catalogues (.zmf, for example a
 * Stockcat folder). Glass data: .agf files in the folder, plus the
 * catalogues named by each part's GCAT record in a Glasscat folder
 * (OWB_CATALOG_DIR/Glasscat), as the file names them. Entries are in mm.
 *
 * .zmx files are extracted and measured with the engine when indexed.
 * .zmf catalogues hold thousands of parts: indexing reads only the record
 * headers (name, catalogue EFL, element count); the parts a search can still
 * select after its EFL and text filters are decoded and classified then.
 * Their records are audited and their EFL checked against the catalogue when
 * a part is extracted with `component`. A part whose glass data the engine
 * refuses (AGF reference temperature other than 20 °C) is "blocked", with the
 * glasses under blockedGlasses, instead of "ok". */
const fail = message => {
  throw new OwbError('INVALID_REQUEST', message);
};
const DECODE_LIMIT = 30000;

async function files(directory, depth = 0, maxDepth = 4) {
  const out = [];
  for (const entry of await readdir(directory, {withFileTypes: true})) {
    const path = join(directory, entry.name);
    if (entry.isDirectory() && depth < maxDepth && !entry.name.startsWith('.'))
      out.push(...(await files(path, depth + 1, maxDepth)));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

/** AGF catalogues of a folder (and, by default, its subfolders up to four
 * levels): [{filename, text, glasses: [names]}]. */
export async function folderCatalogues(directory, {recursive = true} = {}) {
  const out = [];
  for (const path of (await files(directory, 0, recursive ? 4 : 0)).filter(
    p => extname(p).toLowerCase() === '.agf',
  )) {
    const text = decodeOpticalFile(await readFile(path)).text;
    try {
      const {glasses, rejected} = parseCatalogue(text, basename(path));
      out.push({
        filename: basename(path),
        text,
        glasses: glasses.map(g => g.name),
        ...(rejected.length ? {rejected} : {}),
      });
    } catch (error) {
      out.push({filename: basename(path), text: null, error: error.message, glasses: []});
    }
  }
  return out;
}

const gcatOf = text => (/^\s*GCAT\s+(.*)$/m.exec(text)?.[1] ?? '').trim().split(/\s+/).filter(Boolean);

/** Extract one part from text: folder AGFs, then GCAT catalogues from a Glasscat folder. */
export async function componentFromText(text, filename, options = {}, catalogues = [], glasscat = null) {
  const agf = [
    ...catalogues.filter(c => c.text).map(c => ({text: c.text, filename: c.filename})),
    ...(options.agf ?? []),
  ];
  const {catalogues: gcat} = await gcatCatalogues(glasscat, gcatOf(text));
  return extractComponent({
    ...options,
    text,
    filename,
    agf,
    catalogues: [...(options.catalogues ?? []), ...gcat],
  });
}

/** Read and extract one component file (.zmx), using the folder's AGF catalogues. */
export async function componentFromFile(path, options = {}, catalogues, glasscat = null) {
  return componentFromText(
    decodeOpticalFile(await readFile(path)).text,
    basename(path),
    options,
    catalogues ?? [],
    glasscat,
  );
}

/** One part of a .zmf catalogue (name match ignores case). */
export async function zmfPart(path, part) {
  const catalogue = await readZmf(path);
  const matches = catalogue.entries.filter(e => e.name.toUpperCase() === String(part).toUpperCase());
  if (!matches.length) fail(`${basename(path)} has no part named ${part}.`);
  return {entry: matches[0], text: catalogue.text(matches[0]), duplicates: matches.length - 1};
}

/** Index a folder. `measure(component)` returns {efl, bfl} from the engine (.zmx files only). */
export async function indexLibrary(directory, measure, {glasscat = null} = {}) {
  const root = resolve(directory);
  if (!(await stat(root).catch(() => null))?.isDirectory()) fail(`Not a directory: ${directory}`);
  const catalogues = await folderCatalogues(root);
  const all = await files(root);
  const zmx = all.filter(p => extname(p).toLowerCase() === '.zmx').sort();
  const entries = await Promise.all(
    zmx.map(async path => {
      const entry = {
        file: relative(root, path),
        source: 'zmx',
        partNumber: basename(path, extname(path))
          .replace(/-[a-z]+\(ZMX\)$/i, '')
          .toUpperCase(),
      };
      try {
        const extracted = await componentFromFile(path, {}, catalogues, glasscat);
        const c = extracted.component,
          k = unitScale[c.units];
        const part = c.surfaces.slice(1, -1);
        const geometry = sequentialGeometry(c);
        Object.assign(entry, {
          name: extracted.provenance.vendorName,
          units: c.units,
          surfaces: part.length,
          elements: extracted.elements,
          type:
            extracted.elements.length === 1
              ? extracted.elements[0].type
              : `assembly of ${extracted.elements.length} elements`,
          glasses: [...new Set(extracted.elements.flatMap(e => e.glasses))],
          diameterMm: 2 * Math.max(...part.map(s => s.semiDiameter)) * k,
          lengthMm: part.slice(0, -1).reduce((sum, s) => sum + s.thickness, 0) * k,
          minEdgeThicknessMm:
            geometry.supported && geometry.elements.length
              ? Math.min(
                  ...geometry.elements.filter(e => !e.toImage && Number.isFinite(e.edge)).map(e => e.edge),
                ) * k
              : null,
          droppedRecords: [...new Set(extracted.audit.dropped.map(d => d.record).filter(Boolean))],
          glassData: Object.fromEntries(
            extracted.audit.glassSources.map(g => [
              g.name,
              g.source === 'AGF' ? `AGF ${g.catalog}` : g.source,
            ]),
          ),
        });
        try {
          Object.assign(entry, await measure(c), {status: 'ok'});
        } catch (error) {
          const missing = [...error.message.matchAll(/Material (\S+) could not be resolved/g)].map(m => m[1]);
          Object.assign(entry, {
            status:
              missing.length || /resolved|catalogue|Material/i.test(error.message)
                ? 'glass-missing'
                : 'trace-failed',
            ...(missing.length ? {missingGlasses: missing} : {}),
            problem: errorObject(error),
          });
        }
      } catch (error) {
        Object.assign(entry, {
          status: error.code === 'PHYSICS_REJECTED' ? 'blocked' : 'unreadable',
          ...(error.details?.glasses ? {blockedGlasses: error.details.glasses} : {}),
          problem: errorObject(error),
        });
      }
      return entry;
    }),
  );
  // Stock-lens catalogues: record headers only.
  const stock = [],
    decoders = new Map();
  for (const path of all.filter(p => extname(p).toLowerCase() === '.zmf').sort()) {
    const file = relative(root, path);
    try {
      const catalogue = await readZmf(path);
      decoders.set(file, catalogue);
      stock.push({file, parts: catalogue.entries.length});
      catalogue.entries.forEach((e, position) =>
        entries.push({
          file,
          part: e.name,
          position,
          source: 'zmf',
          partNumber: e.name.toUpperCase(),
          catalogueEfl: e.efl,
          efl: e.efl,
          elementCount: e.elements,
          aspheric: e.aspheric,
          status: 'unverified',
        }),
      );
    } catch (error) {
      stock.push({file, problem: errorObject(error)});
    }
  }
  const index = {
    directory: root,
    indexed: new Date().toISOString(),
    catalogues: catalogues.map(({text, glasses, ...c}) => ({...c, glasses: glasses.length})),
    stockCatalogues: stock,
    entries,
    note: 'Lengths in mm. .zmx entries: efl/bfl are paraxial at the d line (0.5876 um), measured by the engine. .zmf entries (component file "<catalogue>#<part>"): efl is the catalogue value at the part\'s own primary wavelength, rounded by the catalogue; status "ok" means its glasses resolve, and its records are audited and its efl checked when extracted with component. status: ok, glass-missing, blocked, trace-failed, unreadable, unverified (.zmf part not yet decoded).',
  };
  Object.defineProperty(index, 'decoders', {value: decoders, enumerable: false});
  // Glass data for prepareStock: the folder's catalogues and the Glasscat folder.
  Object.defineProperty(index, 'glassData', {
    value: {
      glasscat,
      folder: catalogues
        .filter(c => c.text)
        .map(c => ({
          catalog: c.filename.replace(/\.[^.]+$/, '').toUpperCase(),
          ...parseCatalogue(c.text, c.filename),
        })),
    },
    enumerable: false,
  });
  return index;
}

const inRange = (value, range) =>
  !range || (Number.isFinite(value) && value >= range[0] && value <= range[1]);
const unknownOrInRange = (value, range) =>
  !range || !Number.isFinite(value) || (value >= range[0] && value <= range[1]);
const matchesText = (row, text) =>
  !text ||
  [row.file, row.part, row.partNumber, row.name].some(v =>
    String(v ?? '')
      .toLowerCase()
      .includes(String(text).toLowerCase()),
  );

/** Decode and classify the .zmf parts a search can still select (EFL and
 * text filters first). available(glass, gcat) tells whether a glass resolves.
 * A part whose glasses resolve to catalogue data the engine refuses is
 * "blocked" (the data is looked up as for extraction: the folder's catalogues
 * and those named by the part's GCAT record in the Glasscat folder). */
export async function prepareStock(index, {efl, text} = {}, available) {
  const todo = index.entries.filter(
    row => row.source === 'zmf' && !row.decoded && inRange(row.efl, efl) && matchesText(row, text),
  );
  if (todo.length > DECODE_LIMIT)
    fail(
      `${todo.length} catalogue parts match; narrow the search with efl or text (at most ${DECODE_LIMIT} parts are decoded at once).`,
    );
  const {glasscat = null, folder = []} = index.glassData ?? {};
  const named = new Map();
  const cataloguesFor = async gcat => {
    const key = gcat.join(' ');
    if (!named.has(key)) named.set(key, (await gcatCatalogues(glasscat, gcat)).catalogues);
    return named.get(key);
  };
  for (const row of todo) {
    let facts;
    try {
      const catalogue = index.decoders.get(row.file);
      facts = zmxFacts(catalogue.text(catalogue.entries[row.position]));
    } catch (error) {
      Object.assign(row, {decoded: true, status: 'unreadable', problem: errorObject(error)});
      continue;
    }
    const elements = elementsOf(facts.profile);
    const missing = [];
    for (const glass of facts.glasses) if (!(await available(glass, facts.gcat))) missing.push(glass);
    const refused = refusedGlasses(
      resolveGlassData({
        used: new Set(facts.glasses),
        gcat: facts.gcat,
        catalogues: [...folder, ...(await cataloguesFor(facts.gcat))],
      }).byName.values(),
    );
    Object.assign(row, {
      decoded: true,
      name: facts.name,
      units: facts.units,
      surfaces: facts.surfaces,
      glasses: facts.glasses,
      type:
        elements.length === 1
          ? elementType(elements[0])
          : elements.length
            ? `assembly of ${elements.length} elements`
            : 'no glass element',
      diameterMm: facts.diameterMm,
      lengthMm: facts.lengthMm,
      catalogueWavelength: facts.primaryWavelength,
      status: missing.length ? 'glass-missing' : refused.length ? 'blocked' : 'ok',
      ...(missing.length ? {missingGlasses: missing} : {}),
      ...(refused.length
        ? {
            blockedGlasses: refused,
            problem: errorObject(
              new OwbError(
                'PHYSICS_REJECTED',
                `${refused.map(r => r.reason).join(' ')} ${GLASS_REFUSAL_HINT}`,
                {details: {glasses: refused}},
              ),
            ),
          }
        : {}),
    });
  }
  return todo.length;
}

/** Filter and rank index entries. */
export function searchLibrary(
  index,
  {efl, diameter, type, glass, text, includeUnavailable = false, limit = 20} = {},
) {
  const range = (value, name) => {
    if (value === undefined) return null;
    if (
      !Array.isArray(value) ||
      value.length !== 2 ||
      value.some(v => typeof v !== 'number' || !Number.isFinite(v)) ||
      value[0] > value[1]
    )
      fail(`${name} must be [min, max] in mm.`);
    return value;
  };
  const e = range(efl, 'efl'),
    d = range(diameter, 'diameter');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) fail('limit must be 1-500.');
  const typeOk = row =>
    !type ||
    String(row.type ?? '')
      .toLowerCase()
      .includes(String(type).toLowerCase());
  const glassOk = row => !glass || (row.glasses ?? []).includes(String(glass).toUpperCase());
  let rows = index.entries.filter(
    row =>
      row.status === 'ok' &&
      inRange(row.efl, e) &&
      inRange(row.diameterMm, d) &&
      typeOk(row) &&
      glassOk(row) &&
      matchesText(row, text),
  );
  // Parts left out because they cannot be traced are counted, so a missing
  // AGF catalogue never makes the best match silently disappear. A filtered
  // quantity that is unknown for such a part does not exclude it.
  const skipped = index.entries.filter(
    row =>
      row.status !== 'ok' &&
      row.status !== 'unverified' &&
      matchesText(row, text) &&
      unknownOrInRange(row.efl, e) &&
      unknownOrInRange(row.diameterMm, d) &&
      (!row.type || typeOk(row)) &&
      (!row.glasses || glassOk(row)),
  );
  if (includeUnavailable) rows = [...rows, ...skipped];
  const label = row => (row.source === 'zmf' ? `${row.file}#${row.part}` : row.file);
  const unavailable =
    !includeUnavailable && skipped.length
      ? {
          count: skipped.length,
          byStatus: Object.fromEntries(
            [...new Set(skipped.map(r => r.status))].map(st => {
              const list = skipped.filter(r => r.status === st);
              return [
                st,
                list.length > 25
                  ? [...list.slice(0, 25).map(label), `... and ${list.length - 25} more`]
                  : list.map(label),
              ];
            }),
          ),
          missingGlasses: [...new Set(skipped.flatMap(r => r.missingGlasses ?? []))],
          note: 'These parts were not considered: their glasses are missing (add the AGF catalogues, then refresh), their records block extraction (review with component allowRecords), a glass has an AGF reference temperature other than 20 °C (blockedGlasses; not modelled), or they could not be read. includeUnavailable lists them.',
        }
      : undefined;
  if (e) {
    const target = (e[0] + e[1]) / 2;
    rows = [...rows].sort(
      (x, y) =>
        (Number.isFinite(x.efl) ? Math.abs(x.efl - target) : Infinity) -
        (Number.isFinite(y.efl) ? Math.abs(y.efl - target) : Infinity),
    );
  }
  return {matches: rows.length, entries: rows.slice(0, limit), ...(unavailable ? {unavailable} : {})};
}
