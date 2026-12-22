import {
  createDesign,
  importDesign,
  exportDesign,
  describeDesign,
  patchDesign,
  validateDesignInput,
  catalog,
} from './design.mjs';
import {Engine, normalizeOptions} from './engine.mjs';
import {compareRamanInsertion, configureRaman, summarizeRaman} from './raman.mjs';
import {optimize, sweep, evaluateCandidates, verifyDesign, summarizeResult} from './search.mjs';
import {tolerance} from './tolerance.mjs';
import {perturbGlass} from './glass.mjs';
import {extractComponent, insertComponent, replaceElement} from './component.mjs';
import {
  componentFromFile,
  componentFromText,
  folderCatalogues,
  indexLibrary,
  searchLibrary,
  prepareStock,
  zmfPart,
} from './library.mjs';
import {designReport} from './report.mjs';
import {nscEnvelope, placementTable} from './envelope.mjs';
import {layoutPicture} from './layout.mjs';
import {loadDesign, glasscatFolder, gcatCatalogues, catalogCoatingFiles} from './load.mjs';
import {prepareSolves} from './solves.mjs';
import {readFile} from 'node:fs/promises';
import {dirname, basename, extname, join} from 'node:path';
import {decodeOpticalFile as decodeFile} from '../lib/optics/model.ts';
import {sequentialGeometry, normalizeConstraints, constraintViolations} from './geometry.mjs';
import {operations, schemaDocument} from './schema.mjs';
import {OwbError, ERROR_CODES, errorObject, fail, withCode} from './errors.mjs';
import {designMode} from '../lib/optics/model.ts';

export {errorObject};
export const provenance = Object.freeze({
  sourceSiteVersion: 48,
  sourceCommit: '8e236e543e74ee8413d910b81cec6dbf9654b87e',
  headlessVersion: '0.18.0',
  liveSiteUpdated: false,
});

const OPERATIONS = Object.keys(operations);

// ---- Top-level arguments against the schema of their operation.
// Booleans, numbers, integers, strings and enumerations are checked here, so
// that "false" is never read as true and a number outside its declared range
// never reaches an operation. Arrays and objects are matched by kind only where
// a scalar is the alternative; their content is checked by the operation.
const isScalarSchema = schema =>
  schema.anyOf
    ? schema.anyOf.some(isScalarSchema)
    : Object.hasOwn(schema, 'const') ||
      Boolean(schema.enum) ||
      ['boolean', 'string', 'integer', 'number'].includes(schema.type);
function matchesSchema(schema, value) {
  if (schema.anyOf) return schema.anyOf.some(option => matchesSchema(option, value));
  if (Object.hasOwn(schema, 'const')) return value === schema.const;
  if (schema.enum) return schema.enum.includes(value);
  switch (schema.type) {
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'integer':
    case 'number':
      return (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        (schema.type === 'number' || Number.isInteger(value)) &&
        (schema.minimum === undefined || value >= schema.minimum) &&
        (schema.maximum === undefined || value <= schema.maximum) &&
        (schema.exclusiveMinimum === undefined || value > schema.exclusiveMinimum) &&
        (schema.exclusiveMaximum === undefined || value < schema.exclusiveMaximum)
      );
  }
  return true;
}
const oneOf = items => (items.length > 1 ? `${items.slice(0, -1).join(', ')} or ${items.at(-1)}` : items[0]);
/** What a schema entry accepts, in words. */
function expectedBySchema(schema) {
  if (schema.anyOf) return oneOf(schema.anyOf.map(expectedBySchema));
  if (Object.hasOwn(schema, 'const')) return JSON.stringify(schema.const);
  if (schema.enum) return oneOf(schema.enum.map(value => JSON.stringify(value)));
  if (schema.type === 'boolean') return 'a boolean (true or false)';
  if (schema.type === 'integer' || schema.type === 'number') {
    const kind = schema.type === 'integer' ? 'an integer' : 'a number';
    if (schema.minimum !== undefined && schema.maximum !== undefined)
      return `${kind} from ${schema.minimum} to ${schema.maximum}`;
    const limits = [
      schema.minimum !== undefined ? `at least ${schema.minimum}` : '',
      schema.exclusiveMinimum !== undefined ? `above ${schema.exclusiveMinimum}` : '',
      schema.maximum !== undefined ? `at most ${schema.maximum}` : '',
      schema.exclusiveMaximum !== undefined ? `below ${schema.exclusiveMaximum}` : '',
    ].filter(Boolean);
    return limits.length ? `${kind}, ${limits.join(' and ')}` : kind;
  }
  return schema.type === 'object' ? 'an object' : schema.type === 'array' ? 'an array' : `a ${schema.type}`;
}
const shown = value =>
  typeof value === 'string'
    ? `the string ${JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}...` : value)}`
    : Array.isArray(value)
      ? 'an array'
      : value !== null && typeof value === 'object'
        ? 'an object'
        : String(value);
// The operation's own, more specific code where one exists.
const ARGUMENT_CODES = {export: {format: 'INVALID_FORMAT'}};

/** The engine as an operation with timeoutMs sees it: every request, batch and
 * pooled evaluation made for that operation carries the limit. A search makes
 * one engine request per candidate, so the limit applies to each of them. */
function limitedEngine(engine, timeoutMs) {
  if (timeoutMs === undefined) return engine;
  const limit = method =>
    typeof engine[method] === 'function'
      ? (payload, options = {}) => engine[method](payload, {timeoutMs, ...options})
      : undefined;
  return {request: limit('request'), requestBatch: limit('requestBatch'), merit: limit('merit')};
}

/** A reusable session. Numerical dependencies load only on the first engine
 * request (or warmup()). Keep one instance for a design loop and close() it. */
export class Workbench {
  constructor(options = {}) {
    this.engine = new Engine(options);
    this.libraries = new Map();
    this.builtInGlass = new Map();
  }

  async execute(request) {
    if (!request || typeof request !== 'object' || Array.isArray(request))
      fail('INVALID_REQUEST', 'A JSON request object is required.');
    const {operation, id, ...args} = request;
    if (!Object.hasOwn(operations, operation))
      fail(
        'INVALID_REQUEST',
        `Unknown operation ${JSON.stringify(operation)}. Use ${OPERATIONS.join(', ')}.`,
        {details: {operations: OPERATIONS}},
      );
    const input = operations[operation].input;
    for (const key of Object.keys(args))
      if (!Object.hasOwn(input.properties, key))
        fail('INVALID_REQUEST', `Unknown ${operation} argument: ${key}.`, {
          details: {allowed: Object.keys(input.properties)},
        });
    for (const key of input.required)
      if (args[key] === undefined) fail('INVALID_REQUEST', `${operation} requires ${key}.`);
    // An undefined value is an argument that was not given.
    for (const [key, value] of Object.entries(args)) {
      const schema = input.properties[key];
      if (value === undefined || !isScalarSchema(schema) || matchesSchema(schema, value)) continue;
      fail(
        ARGUMENT_CODES[operation]?.[key] ?? 'INVALID_REQUEST',
        `${key} must be ${expectedBySchema(schema)}, not ${shown(value)}.`,
        {details: {argument: key, ...(schema.enum ? {allowed: schema.enum} : {})}},
      );
    }
    const design = () => validateDesignInput(args.design);
    // timeoutMs limits each engine request made for this operation.
    const {timeoutMs, ...spec} = args;
    const engine = limitedEngine(this.engine, timeoutMs);
    switch (operation) {
      case 'catalog':
        return {...catalog(), errorCodes: ERROR_CODES, provenance};
      case 'schema': {
        const document = schemaDocument(args.name);
        if (!document)
          fail('INVALID_REQUEST', `Unknown operation ${JSON.stringify(args.name)}.`, {
            details: {operations: OPERATIONS},
          });
        return document;
      }
      case 'status':
        return {...this.engine.status(), provenance};
      case 'create':
        return createDesign(args);
      case 'import':
        return importDesign(args.text, args.filename ?? 'system.optics.json');
      case 'describe':
        return describeDesign(design());
      case 'edit':
        return patchDesign(design(), args.edits);
      case 'export': {
        if (args.format !== 'placements')
          return {format: args.format ?? 'native', text: exportDesign(design(), args.format ?? 'native')};
        const d = design();
        if (designMode(d) !== 'NSC')
          fail('INVALID_FORMAT', 'The placements table is for non-sequential designs.');
        const audit = await engine.request({action: 'inspect', design: d, options: {}});
        return {
          format: 'placements',
          text: placementTable(d, audit.geometry ?? [], describeDesign(d)),
          note: "CSV, mm, global coordinates. Lens objects: origin at the front vertex; mounts: front face centre. z_axis/x_axis: the part's local axes as unit vectors.",
        };
      }
      case 'validate': {
        const normalized = design();
        const description = describeDesign(normalized);
        if (args.physics)
          return {
            description,
            inspection: await engine.request({
              action: 'inspect',
              design: normalized,
              options: args.options ?? {},
            }),
          };
        return {
          valid: true,
          description,
          scope: 'Structure and preserved compatibility issues only. Use physics:true for the engine audit.',
        };
      }
      case 'inspect': {
        const d = design(),
          result = await engine.request({action: 'inspect', design: d, options: args.options ?? {}});
        return designMode(d) === 'NSC' && Array.isArray(result?.geometry)
          ? {...result, ...nscEnvelope(result.geometry, d)}
          : result;
      }
      case 'transmission': {
        const d = design();
        if (designMode(d) !== 'SEQ')
          fail(
            'UNSUPPORTED',
            'transmission applies to sequential designs; NSC traces carry their own radiometry.',
          );
        return engine.request({
          action: 'transmission',
          design: d,
          options: args.options ?? {},
          coatingFiles: await catalogCoatingFiles(d),
        });
      }
      case 'raman': {
        const d = design();
        const options = configureRaman(d, args);
        const report = result => (args.summary ? summarizeRaman(result) : result);
        if (options.compareWithout === undefined)
          return report(await engine.request({action: operation, design: d, options}));
        const {compareWithout: id, ...settings} = options;
        const obj = d.objects?.find(o => o.index === id);
        if (!obj || !['NSC_CBLK', 'NSC_RBLK', 'NSC_SLEN', 'NSC_EVAS', 'NSC_CYLENS'].includes(obj.type))
          fail('INVALID_OPTIONS', 'Choose a standalone plate or lens for the Raman insertion comparison.');
        // Keep numbering, the reference frame and every other optic fixed.
        const removed = patchDesign(d, [{target: 'object', id, type: 'NSC_NULL'}]);
        const run = (design, options) =>
          engine.request({
            action: operation,
            design,
            options,
            paired: true,
            comparisonObject: design === d ? id : 0,
          });
        const result = await run(d, settings);
        const control = {...settings, paths: false, maps: false};
        if (Array.isArray(control.glass)) {
          control.glass = control.glass.filter(item => item.object !== id);
          if (!control.glass.length) control.glass = false;
        }
        return report(compareRamanInsertion(result, await run(removed, control), obj));
      }
      case 'diffraction':
      case 'wavefront':
      case 'mtf':
        return engine.request({action: operation, design: design(), options: args.options ?? {}});
      case 'trace':
        return this.trace(design(), args.options ?? {}, Boolean(args.full), engine);
      case 'layout': {
        const {design: _, ...input} = spec;
        return layoutPicture(design(), input, {
          inspect: d => engine.request({action: 'inspect', design: d, options: {}}),
          trace: (d, options) => this.trace(d, options, true, engine),
        });
      }
      case 'material': {
        let d;
        if (args.design !== undefined) d = design();
        else {
          d = createDesign({preset: 'singlet'});
          d.catalogs = [];
        }
        if (designMode(d) !== 'SEQ') {
          d = {...createDesign({preset: 'singlet'}), glasses: d.glasses ?? [], catalogs: d.catalogs ?? []};
        }
        if (
          args.wavelengths !== undefined &&
          (!Array.isArray(args.wavelengths) ||
            !args.wavelengths.length ||
            args.wavelengths.length > 24 ||
            args.wavelengths.some(w => typeof w !== 'number' || !Number.isFinite(w) || w <= 0))
        )
          fail('INVALID_REQUEST', 'wavelengths must list 1-24 positive values in micrometres.');
        return engine.request({
          action: 'material',
          design: d,
          name: args.name,
          ...(args.wavelengths ? {wavelengths: args.wavelengths} : {}),
        });
      }
      case 'geometry': {
        const d = design(),
          geometry = sequentialGeometry(d);
        if (args.constraints === undefined) return geometry;
        const constraints = normalizeConstraints(d, args.constraints),
          violations = constraintViolations(d, constraints);
        return {...geometry, constraints, feasible: !violations.length, violations};
      }
      case 'evaluate':
        return evaluateCandidates(engine, {...spec, design: design()});
      case 'sweep':
        return sweep(engine, {...spec, design: design()});
      case 'optimize':
        return optimize(engine, {...spec, design: design()});
      case 'verify':
        return verifyDesign(engine, {...spec, design: design()});
      case 'tolerance':
        return tolerance(engine, {...spec, design: design()});
      case 'glass': {
        const {design: _, ...change} = spec;
        return perturbGlass(engine, design(), change);
      }
      case 'load':
        return loadDesign(args);
      case 'component':
        return this.component(spec, engine);
      case 'insert': {
        const {design: _, component, ...options} = args;
        return insertComponent(design(), validateDesignInput(component), options);
      }
      case 'replace': {
        const {design: _, component, ...options} = args;
        return replaceElement(design(), validateDesignInput(component), options);
      }
      case 'library':
        return this.library(spec, engine, timeoutMs);
      case 'report':
        return designReport(engine, design(), {focusCheck: args.focusCheck ?? true});
      case 'guide':
        return guide(args.topic);
    }
  }

  /** Extract a vendor part (file path or text) and measure it with the engine. */
  async component(args, engine = this.engine) {
    if ((args.file === undefined) === (args.text === undefined))
      fail('INVALID_REQUEST', 'Give the component as file (a path) or text.');
    const {file, agfFiles, part, glassCatalogs, autoAgf, ...options} = args;
    const agf = [...(options.agf ?? [])];
    for (const path of agfFiles ?? [])
      agf.push({text: decodeFile(await readFile(path)).text, filename: path.split(/[\\/]/).pop()});
    const glasscat = glasscatFolder(glassCatalogs);
    const zmf = file !== undefined && extname(file).toLowerCase() === '.zmf';
    if (zmf !== (part !== undefined))
      fail(
        'INVALID_REQUEST',
        zmf ? 'A .zmf catalogue needs part (the part name).' : 'part applies to .zmf catalogues only.',
      );
    let extracted,
      catalogue = null;
    if (zmf) {
      const found = await zmfPart(file, part);
      catalogue = {
        file: basename(file),
        part: found.entry.name,
        efl: found.entry.efl,
        ...(found.duplicates ? {duplicates: found.duplicates} : {}),
      };
      extracted = await componentFromText(
        found.text,
        `${basename(file)}#${found.entry.name}`,
        {...options, agf},
        [],
        glasscat,
      );
    } else if (file !== undefined) {
      // AGF catalogues beside the file (not in subfolders) are offered for glass resolution.
      extracted = await componentFromFile(
        file,
        {...options, agf},
        autoAgf === false ? [] : await folderCatalogues(dirname(file), {recursive: false}),
        glasscat,
      );
    } else
      extracted = await componentFromText(
        options.text,
        options.filename ?? 'component.zmx',
        {...options, agf},
        [],
        glasscat,
      );
    const audit = await engine.request({action: 'inspect', design: extracted.component, options: {}});
    const missing = (audit.materials ?? []).filter(m => m.error);
    if (!audit.valid || missing.length) {
      const reasons = (
        missing.length
          ? missing.map(m => `${m.name}: ${m.error}`)
          : (audit.issues ?? []).filter(i => i.severity === 'error').map(i => i.message)
      )
        .map(r => r.replace(/[.\s]+$/, ''))
        .join('; ');
      const glass = missing.length > 0 || /material|glass|resolved/i.test(reasons);
      const advice = !glass
        ? ''
        : /AGF/.test(reasons)
          ? ' Pass it as agf or agfFiles, put the .agf file next to the .zmx file, or point glassCatalogs (OWB_CATALOG_DIR) at a Glasscat folder.'
          : ' Supply the vendor AGF catalogue (agf, agfFiles, an .agf file next to the .zmx file, or a Glasscat folder); no substitute glass is used.';
      fail('PHYSICS_REJECTED', `The engine could not build the component: ${reasons}.${advice}`, {
        details: {materials: audit.materials, issues: audit.issues, catalogues: extracted.component.catalogs},
      });
    }
    // Paraxial EFL and BFL depend on neither the aperture nor the image plane,
    // but the trace needs valid rays: measure with a narrow beam (10% of the
    // entrance pupil) and a positive image distance (the vendor's, else the
    // paraxial focus, else 1 design unit).
    const measured = async wavelength => {
      const base = {
        ...extracted.component,
        aperture: {type: 'EPD', value: 0.1 * extracted.component.aperture.value},
        wavelengths: [{value: wavelength, weight: 1}],
        primary: 0,
      };
      const last = base.surfaces.at(-2);
      // Positive along the direction of travel (negative after an odd number of mirrors).
      const direction =
        base.surfaces.filter(s => String(s.material).toUpperCase() === 'MIRROR').length % 2 ? -1 : 1;
      if (typeof last.thickness === 'number' && last.thickness * direction > 0) return base;
      let focus = null;
      try {
        focus = (await prepareSolves(engine, base, [{type: 'focus', surface: last.id}]))
          .apply(base)
          .surfaces.at(-2).thickness;
      } catch {}
      return {
        ...base,
        surfaces: base.surfaces.map(s =>
          s.id === last.id ? {...s, thickness: focus * direction > 0 ? focus : direction} : s,
        ),
      };
    };
    const paraxialAt = async wavelength =>
      (
        await engine.request({
          action: 'merit',
          design: await measured(wavelength),
          options: {rings: 4, fields: [0], pupilSampling: 'gaussian'},
        })
      ).fields[0].metrics;
    let properties;
    try {
      const m = await paraxialAt(0.5875618);
      properties = {
        efl: m.efl,
        bfl: m.bfl,
        unit: 'mm',
        wavelength: 0.5875618,
        note: 'Paraxial, for the extracted range alone.',
      };
    } catch {
      properties = {
        efl: null,
        bfl: null,
        note: 'Paraxial properties at 0.5876 um are unavailable (glass range?).',
      };
    }
    // A stock catalogue stores the part's EFL (at its own primary wavelength,
    // rounded to 0.01 mm): an independent check of the decoded prescription.
    if (catalogue) {
      const wavelength = extracted.provenance.vendorPrimaryWavelength;
      try {
        const efl = (await paraxialAt(wavelength)).efl;
        // The engine reports the focal length of a system with an odd number of
        // mirrors with the opposite sign to the catalogue (a focusing mirror is negative).
        const mirrors = extracted.component.surfaces.filter(
          x => String(x.material).toUpperCase() === 'MIRROR',
        ).length;
        const catalogSign = mirrors % 2 ? -efl : efl,
          difference = catalogSign - catalogue.efl;
        // Catalogue EFLs are rounded to four significant figures (and at least 0.01 mm).
        const precision = Math.max(
          0.005,
          0.5 * 10 ** (Math.floor(Math.log10(Math.abs(catalogue.efl) || 1)) - 3),
        );
        // Afocal parts (windows, plates) are stored with an "infinite" EFL of 1e10.
        const afocal = Math.abs(catalogue.efl) >= 1e9;
        properties.catalogueCheck = {
          catalogueEfl: catalogue.efl,
          engineEfl: efl,
          ...(mirrors % 2 ? {engineEflCatalogSign: catalogSign} : {}),
          wavelength,
          ...(afocal ? {afocal: true} : {difference, catalogueRounding: precision}),
          agrees: afocal
            ? !Number.isFinite(efl) || Math.abs(efl) > 1e6
            : Math.abs(difference) <= 1.02 * precision,
          note: `The catalogue stores the EFL at the part's primary wavelength, rounded to four significant figures (0.01 mm at least).${mirrors % 2 ? " With an odd number of mirrors the engine's EFL has the opposite sign to the catalogue's; the comparison uses the catalogue sign." : ''}`,
        };
      } catch (error) {
        properties.catalogueCheck = {catalogueEfl: catalogue.efl, error: errorObject(error)};
      }
    }
    return {...extracted, ...(catalogue ? {catalogue} : {}), properties, materials: audit.materials};
  }

  /** Index a folder of vendor files / stock catalogues (cached per folder) and search it. */
  async library({directory, refresh = false, glassCatalogs, ...filters}, engine = this.engine, timeoutMs) {
    const folder =
      directory ?? (process.env.OWB_CATALOG_DIR ? join(process.env.OWB_CATALOG_DIR, 'Stockcat') : undefined);
    if (!folder)
      fail(
        'INVALID_REQUEST',
        'Give directory (a folder of .zmx files and/or .zmf catalogues), or set OWB_CATALOG_DIR to use its Stockcat folder.',
      );
    const glasscat = glasscatFolder(glassCatalogs);
    let index = this.libraries.get(folder);
    if (!index || refresh) {
      index = await indexLibrary(
        folder,
        async component => {
          const single = {...component, wavelengths: [{value: 0.5875618, weight: 1}], primary: 0};
          const m = (
            await engine.merit({
              action: 'merit',
              design: single,
              options: {rings: 4, fields: [0], pupilSampling: 'gaussian'},
            })
          ).fields[0].metrics;
          return {efl: m.efl, bfl: m.bfl};
        },
        {glasscat},
      );
      this.libraries.set(folder, index);
    }
    // Stock parts the filters can still select are decoded and their glasses checked.
    const folderGlasses = new Set((await folderCatalogues(index.directory)).flatMap(c => c.glasses));
    const available = async (glass, gcat) => {
      if (folderGlasses.has(glass)) return true;
      const {catalogues} = await gcatCatalogues(glasscat, gcat);
      if (catalogues.some(c => c.glasses.some(g => g.name.toUpperCase() === glass))) return true;
      if (!this.builtInGlass.has(glass))
        this.builtInGlass.set(
          glass,
          await this.execute({
            operation: 'material',
            name: glass,
            wavelengths: [0.5875618],
            ...(timeoutMs === undefined ? {} : {timeoutMs}),
          }).then(
            () => true,
            () => false,
          ),
        );
      return this.builtInGlass.get(glass);
    };
    const decoded = await prepareStock(index, filters, available);
    const {entries, ...meta} = index;
    return {...meta, size: entries.length, decodedNow: decoded, ...searchLibrary(index, filters)};
  }

  /** Summary sequential traces use the metrics-only evaluator (identical
   * metrics and validation, no display arrays); full traces are unchanged. */
  async trace(design, options, full, engine = this.engine) {
    if (designMode(design) !== 'SEQ' || full) {
      for (const key of ['fields', 'pupilSampling', 'arms'])
        if (options && typeof options === 'object' && Object.hasOwn(options, key))
          fail(
            'INVALID_OPTIONS',
            `options.${key} is available for sequential summary traces only; full traces use the display hexapolar sampling, one field per request.`,
          );
      const result = await engine.request(
        {action: 'trace', design, options},
        {detail: full ? 'full' : 'summary'},
      );
      if (design.raman)
        result.warnings = [
          ...(result.warnings ?? []),
          'The ordinary trace excludes the Raman sample. Run raman for tissue transport and elastic return.',
        ];
      return full ? result : summarizeResult(result);
    }
    if (!options || typeof options !== 'object' || Array.isArray(options))
      fail('INVALID_OPTIONS', 'options must be an object');
    const {fields, pupilSampling, arms, ...single} = options;
    normalizeOptions(design, 'trace', single);
    const pupil = {
      ...(pupilSampling !== undefined ? {pupilSampling} : {}),
      ...(arms !== undefined ? {arms} : {}),
    };
    normalizeOptions(design, 'merit', pupil);
    if (arms !== undefined && pupilSampling !== 'gaussian')
      fail('INVALID_OPTIONS', 'arms applies to pupilSampling "gaussian" only.');
    const {field, seed, ...rest} = single;
    if (fields !== undefined && field !== undefined)
      fail('INVALID_OPTIONS', 'Use field or fields, not both.');
    if (fields !== undefined && fields !== 'all' && !Array.isArray(fields))
      fail('INVALID_OPTIONS', 'fields must be "all" or an array of field indices.');
    const list = fields === 'all' ? design.fields.map((_, i) => i) : (fields ?? [field ?? 0]);
    const result = await engine.request({
      action: 'merit',
      design,
      options: {...rest, ...pupil, fields: list},
    });
    const sampling = {
      method: result.pupil?.sampling ?? 'hexapolar',
      deterministic: true,
      rings: result.rings,
      ...(result.pupil?.arms ? {arms: result.pupil.arms} : {}),
      raysPerWavelength: result.pupil?.raysPerWavelength,
      seedApplied: false,
      ...(seed !== undefined ? {requestedSeed: seed} : {}),
    };
    const common = {
      engine: 'native-python-reference',
      warnings: result.warnings ?? [],
      elapsedMs: result.elapsedMs,
      lengthUnit: 'mm',
      powerUnit: 'W',
      sampling,
      timing: result.timing,
    };
    if (fields === undefined) {
      const row = result.fields[0];
      return {
        engine: common.engine,
        metrics: row.metrics,
        detectors: [],
        warnings: common.warnings,
        elapsedMs: common.elapsedMs,
        lengthUnit: 'mm',
        powerUnit: 'W',
        field: row.field,
        sampling,
        spots: row.spots,
        timing: common.timing,
      };
    }
    return {
      ...common,
      fields: result.fields.map(row => ({
        field: row.field,
        x: design.fields[row.field].x,
        y: design.fields[row.field].y,
        weight: design.fields[row.field].weight,
        metrics: row.metrics,
        spots: row.spots,
      })),
    };
  }

  /** Real-time live-frame ray trace for interactive SEQ & NSC dragging/scrubbing. */
  async liveFrame(design, options = {}) {
    return this.engine.liveFrame(validateDesignInput(design), options);
  }

  /** Start Python (and the compiled NSC worker) ahead of the first trace. */
  warmup(options) {
    return this.engine.warmup(options);
  }
  status() {
    return {...this.engine.status(), provenance};
  }
  async close() {
    await this.engine.close();
  }
}

/** Run one request and return a JSON-lines style envelope. Never throws. */
export async function executeEnvelope(workbench, request) {
  const id = request && typeof request === 'object' && !Array.isArray(request) ? (request.id ?? null) : null;
  try {
    return {id, ok: true, result: await workbench.execute(request)};
  } catch (error) {
    return {
      id,
      ok: false,
      error: errorObject(error instanceof OwbError ? error : withCode(error, 'REQUEST_FAILED')),
    };
  }
}

const GUIDE = new URL('../AGENT_GUIDE.md', import.meta.url);
/** The agent guide, whole or one section selected by topic. */
export async function guide(topic) {
  const text = await readFile(GUIDE, 'utf8');
  const sections = Object.fromEntries(
    [...text.matchAll(/<!-- section: (\w+) -->\n([\s\S]*?)(?=<!-- section:|$)/g)].map(m => [
      m[1],
      m[2].trim(),
    ]),
  );
  if (topic === undefined) return {topics: Object.keys(sections), text};
  if (!Object.hasOwn(sections, topic))
    fail('INVALID_REQUEST', `Unknown guide topic ${topic}. Topics: ${Object.keys(sections).join(', ')}.`);
  return {topic, text: sections[topic]};
}
