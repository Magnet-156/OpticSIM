#!/usr/bin/env node
import {readFile, writeFile, rename, unlink} from 'node:fs/promises';
import {resolve, dirname, basename, join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline';
import {Workbench, executeEnvelope, errorObject} from '../headless/api.mjs';
import {importDesign, exportDesign} from '../headless/design.mjs';
import {OwbError} from '../headless/errors.mjs';
import {decodeOpticalFile} from '../lib/optics/model.ts';

const help = `Optical Workbench — headless 0.18.0 (v48 engine)

Design files
  node bin/owb.mjs create --preset singlet --out system.optics.json
  node bin/owb.mjs import prescription.zmx --out system.optics.json
  node bin/owb.mjs describe system.optics.json
  node bin/owb.mjs edit system.optics.json --edits edits.json --out changed.optics.json
  node bin/owb.mjs export system.optics.json --format zmx --out prescription.zmx
  node bin/owb.mjs export nsc.optics.json --format placements --out parts.csv   # global positions for CAD

Start here (agents)
  node bin/owb.mjs guide [workflow|components|nsc|raman|objectives|pitfalls|errors]
  node bin/owb.mjs report system.optics.json          # one-call overview + suggestions

Vendor parts (Thorlabs .zmx etc.)
  node bin/owb.mjs library ./vendor-zmx [--spec filter.json]   # index + search ({efl:[45,55],type:"doublet"})
  node bin/owb.mjs component ./vendor-zmx/AC254-050-A.zmx --out part.json
  node bin/owb.mjs insert design.optics.json --component part.json --before image --gap-after 45 --out new.optics.json
  node bin/owb.mjs replace design.optics.json --component part.json --from s1 --to s3 [--flip] --out new.optics.json

Your own ZMX designs
  node bin/owb.mjs load design.zmx [--spec load.json] --out design.optics.json   # {"allowRecords":["non-optical"],"glassCatalogs":"/path/to/Glasscat"}

Image quality
  node bin/owb.mjs wavefront system.optics.json             # RMS wavefront error, Strehl per field/wavelength
  node bin/owb.mjs mtf system.optics.json --spec mtf.json    # {"frequencies":[10,20,50]} cycles/mm
  node bin/owb.mjs transmission system.optics.json          # Fresnel, coating and glass losses per field/wavelength

Analysis
  node bin/owb.mjs validate system.optics.json --physics
  node bin/owb.mjs raman system.optics.json --spec raman-settings.json --summary
  node bin/owb.mjs raman system.optics.json --rays 20000 --options settings.json
  node bin/owb.mjs trace system.optics.json --rings 8 --fields all     # sequential
  node bin/owb.mjs trace system.optics.json --rays 10000 --seed 42     # non-sequential
  node bin/owb.mjs geometry system.optics.json [--constraints c.json]  # edge/centre thickness, track
  node bin/owb.mjs material N-BK7 --wavelengths 0.5875618,1.064
  node bin/owb.mjs diffraction system.optics.json --sampling 64
  node bin/owb.mjs layout system.optics.json [--spec layout.json] --out layout.svg   # picture: parts and rays

Search (put objective/options/constraints in the --spec JSON)
  node bin/owb.mjs evaluate system.optics.json --spec candidates.json
  node bin/owb.mjs sweep    system.optics.json --spec sweep.json
  node bin/owb.mjs optimize system.optics.json --spec optimize.json --out result.json   # algorithm coordinate|pattern|dls
  node bin/owb.mjs verify   system.optics.json [--spec optimize.json]   # uses objective/options/constraints/verify
  node bin/owb.mjs tolerance system.optics.json --spec tolerances.json  # sensitivity + Monte Carlo
  node bin/owb.mjs glass system.optics.json --spec melt.json   # {name, deltaIndex, deltaAbbe, surfaces?}

Studio (graphical interface in your browser, local only)
  node bin/owb.mjs studio [--port 4317] [--no-open]

Sessions (keep the numerical runtime warm)
  node bin/owb.mjs serve                  # JSON-lines on stdin/stdout
  node bin/owb.mjs mcp                    # MCP stdio server
  node bin/owb.mjs daemon start|status|stop   # background session for repeated CLI calls
  node bin/owb.mjs request request.json   # one JSON request ('-' = stdin)
  node bin/owb.mjs schema [operation]     # JSON Schemas of all requests
  node bin/owb.mjs catalog
  node bin/owb.mjs status                 # engine and Raman availability

Common flags: --out PATH, --compact, --python PATH, --backend compiled|reference,
  --threads 1..10 (compiled NSC), --workers 1..16 (parallel Python processes for
  sequential evaluate/sweep/verify/coordinate/dls batches; default half the
  cores, at most 4), --timeout MS (per calculation, start-up not counted),
  --daemon (use a running daemon; or set OWB_DAEMON=1). With a daemon, --timeout
  goes with the request; --python, --backend, --threads and --workers are fixed
  when the daemon starts (give them to daemon start) and are refused here.
Trace: --options options.json, --rays N, --rings N, --field N, --fields all|0,1, --seed N, --full.
stdout is JSON (or the exported text). Errors are JSON on stderr with a nonzero exit:
  {"ok":false,"error":{"code","message","retryable","hint"?,"details"?}}
Lengths follow design.units; engine results use mm; wavelengths use micrometres.
`;

const argv = process.argv.slice(2),
  command = argv.shift() ?? 'help',
  flags = {},
  positionals = [];
const booleanFlags = new Set(['full', 'physics', 'summary', 'compact', 'daemon', 'lazy', 'flip', 'no-open']);
const allowedFlags = new Set([
  'port',
  'out',
  'python',
  'backend',
  'threads',
  'workers',
  'component',
  'before',
  'gap-before',
  'gap-after',
  'from',
  'to',
  'preset',
  'name',
  'edits',
  'spec',
  'options',
  'rays',
  'rings',
  'seed',
  'sampling',
  'format',
  'field',
  'fields',
  'timeout',
  'constraints',
  'wavelengths',
  'socket',
  ...booleanFlags,
]);
const physicsCommands = new Set([
  'status',
  'validate',
  'trace',
  'raman',
  'inspect',
  'layout',
  'diffraction',
  'material',
  'evaluate',
  'sweep',
  'optimize',
  'verify',
  'tolerance',
  'glass',
  'report',
  'component',
  'library',
  'wavefront',
  'mtf',
  'transmission',
]);
let wb;

async function bytesFile(path) {
  if (path !== '-') return readFile(resolve(path));
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks);
}
async function textFile(path) {
  return (await bytesFile(path)).toString('utf8');
}
async function jsonFile(path) {
  try {
    return JSON.parse(await textFile(path));
  } catch (e) {
    throw new OwbError('INVALID_REQUEST', `Cannot read JSON from ${path}: ${e.message}`);
  }
}
async function output(value, raw = false) {
  const text = raw
    ? String(value)
    : (flags.compact ? JSON.stringify(value) : JSON.stringify(value, null, 2)) + '\n';
  if (flags.out) {
    const destination = resolve(flags.out),
      temporary = join(dirname(destination), `.${basename(destination)}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, text, {flag: 'wx'});
      await rename(temporary, destination);
    } finally {
      await unlink(temporary).catch(() => {});
    }
  } else process.stdout.write(text);
}
function integer(name, min, max) {
  const n = Number(flags[name]);
  if (!Number.isSafeInteger(n) || n < min || n > max)
    throw new OwbError('INVALID_REQUEST', `--${name} must be an integer between ${min} and ${max}.`);
  return n;
}
function numberList(name) {
  const values = String(flags[name]).split(',').map(Number);
  if (!values.length || values.some(v => !Number.isFinite(v)))
    throw new OwbError('INVALID_REQUEST', `--${name} must be a comma-separated list of numbers.`);
  return values;
}
async function readDesign(filename) {
  const decoded = decodeOpticalFile(await bytesFile(filename)),
    design = importDesign(decoded.text, basename(filename));
  if (!/^\s*\{/.test(decoded.text) && design.source) {
    design.source.encoding = decoded.encoding;
    design.source.bom = decoded.bom;
  }
  return design;
}

async function main() {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (!allowedFlags.has(key)) throw new OwbError('INVALID_REQUEST', `Unknown flag ${arg}.`);
    if (Object.hasOwn(flags, key)) throw new OwbError('INVALID_REQUEST', `Duplicate flag ${arg}.`);
    if (booleanFlags.has(key)) {
      flags[key] = true;
      continue;
    }
    if (argv[i + 1] === undefined || argv[i + 1].startsWith('--'))
      throw new OwbError('INVALID_REQUEST', `Missing value for ${arg}.`);
    flags[key] = argv[++i];
  }
  if (command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(help);
    return;
  }
  const commandFlags = {
    catalog: [],
    status: [],
    schema: [],
    create: ['preset', 'name'],
    describe: [],
    edit: ['edits'],
    validate: ['options', 'physics'],
    raman: ['options', 'rays', 'seed', 'spec', 'summary'],
    trace: ['options', 'rays', 'rings', 'seed', 'full', 'field', 'fields'],
    inspect: ['options', 'rays'],
    diffraction: ['options', 'sampling', 'field'],
    geometry: ['constraints'],
    material: ['wavelengths'],
    evaluate: ['spec'],
    sweep: ['spec'],
    optimize: ['spec'],
    verify: ['spec'],
    tolerance: ['spec'],
    glass: ['spec'],
    report: [],
    layout: ['spec'],
    component: ['spec'],
    library: ['spec'],
    load: ['spec'],
    wavefront: ['spec'],
    mtf: ['spec'],
    transmission: ['spec'],
    insert: ['component', 'before', 'gap-before', 'gap-after', 'flip'],
    replace: ['component', 'from', 'to', 'gap-after', 'flip'],
    guide: [],
    import: [],
    export: ['format'],
    request: [],
    serve: ['lazy'],
    mcp: ['lazy'],
    studio: ['port', 'no-open'],
    daemon: ['socket', 'lazy'],
  }[command];
  if (!commandFlags)
    throw new OwbError('INVALID_REQUEST', `Unknown command ${command}. Run help for commands.`);
  const session = ['serve', 'mcp', 'daemon', 'studio'].includes(command);
  const permitted = new Set([
    ...commandFlags,
    'python',
    'backend',
    'threads',
    'workers',
    'timeout',
    ...(session ? [] : ['out', 'compact', 'daemon', 'socket']),
  ]);
  for (const flag of Object.keys(flags))
    if (!permitted.has(flag))
      throw new OwbError(
        'INVALID_REQUEST',
        `--${flag} is not supported by ${command}. For evaluate/sweep/optimize/verify, put trace options in the --spec JSON file.`,
      );
  if (['catalog', 'status', 'create', 'serve', 'mcp', 'studio'].includes(command) && positionals.length)
    throw new OwbError('INVALID_REQUEST', `${command} does not accept an input filename.`);
  if (flags.backend && !['compiled', 'reference'].includes(flags.backend))
    throw new OwbError('INVALID_REQUEST', '--backend must be compiled or reference.');
  const engineOptions = {
    python: flags.python,
    backend: flags.backend,
    threads: flags.threads ? integer('threads', 1, 10) : undefined,
    timeoutMs: flags.timeout ? integer('timeout', 1, 86400000) : undefined,
    pythonWorkers: flags.workers ? integer('workers', 1, 16) : undefined,
  };

  if (command === 'daemon') {
    const {daemonCommand} = await import('../headless/daemon.mjs');
    await daemonCommand(positionals, flags, engineOptions);
    return;
  }
  if (command === 'studio') {
    wb = new Workbench(engineOptions);
    wb.warmup().catch(() => {});
    const {startStudio} = await import('../headless/studio/server.mjs');
    const studio = await startStudio(wb, {port: flags.port ? integer('port', 1, 65535) : 0});
    process.stdout.write(
      JSON.stringify({studio: studio.url, note: 'Local only (127.0.0.1). Stop with Ctrl+C.'}) + '\n',
    );
    if (!flags['no-open']) {
      const {spawn} = await import('node:child_process');
      const [cmd, args] =
        process.platform === 'darwin'
          ? ['open', [studio.url]]
          : process.platform === 'win32'
            ? ['cmd', ['/c', 'start', '', studio.url]]
            : ['xdg-open', [studio.url]];
      try {
        spawn(cmd, args, {stdio: 'ignore', detached: true})
          .on('error', () => {})
          .unref();
      } catch {}
    }
    await new Promise(resolve => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
    });
    await studio.close();
    return;
  }
  if (command === 'mcp') {
    wb = new Workbench(engineOptions);
    if (!flags.lazy) wb.warmup().catch(() => {});
    const {serveMcp} = await import('../headless/mcp.mjs');
    await serveMcp(wb);
    return;
  }
  if (command === 'serve') {
    wb = new Workbench(engineOptions);
    if (!flags.lazy) wb.warmup().catch(() => {});
    const lines = createInterface({input: process.stdin, crlfDelay: Infinity});
    for await (const line of lines) {
      if (!line.trim()) continue;
      let request;
      try {
        request = JSON.parse(line);
      } catch (e) {
        process.stdout.write(
          JSON.stringify({
            id: null,
            ok: false,
            error: errorObject(new OwbError('INVALID_REQUEST', 'Invalid JSON: ' + e.message)),
          }) + '\n',
        );
        continue;
      }
      process.stdout.write(JSON.stringify(await executeEnvelope(wb, request)) + '\n');
    }
    return;
  }

  let request;
  if (command === 'request') {
    if (positionals.length !== 1) throw new OwbError('INVALID_REQUEST', 'request requires a JSON file or -.');
    request = await jsonFile(positionals[0]);
  } else if (command === 'catalog' || command === 'status') request = {operation: command};
  else if (command === 'schema') {
    if (positionals.length > 1)
      throw new OwbError('INVALID_REQUEST', 'schema takes at most one operation name.');
    request = {operation: 'schema', ...(positionals[0] ? {name: positionals[0]} : {})};
  } else if (command === 'create')
    request = {
      operation: 'create',
      preset: flags.preset ?? 'nsc-singlet',
      ...(flags.name ? {name: flags.name} : {}),
    };
  else if (command === 'guide')
    request = {operation: 'guide', ...(positionals[0] ? {topic: positionals[0]} : {})};
  else if (command === 'component') {
    if (positionals.length !== 1) throw new OwbError('INVALID_REQUEST', 'component requires one .zmx file.');
    request = {
      ...(flags.spec ? await jsonFile(flags.spec) : {}),
      operation: 'component',
      file: resolve(positionals[0]),
    };
  } else if (command === 'load') {
    if (positionals.length !== 1) throw new OwbError('INVALID_REQUEST', 'load requires one design file.');
    request = {
      ...(flags.spec ? await jsonFile(flags.spec) : {}),
      operation: 'load',
      file: resolve(positionals[0]),
    };
  } else if (command === 'library') {
    if (positionals.length !== 1) throw new OwbError('INVALID_REQUEST', 'library requires a folder.');
    request = {
      ...(flags.spec ? await jsonFile(flags.spec) : {}),
      operation: 'library',
      directory: resolve(positionals[0]),
    };
  } else if (command === 'material') {
    if (positionals.length !== 1)
      throw new OwbError('INVALID_REQUEST', 'material requires one material name.');
    request = {
      operation: 'material',
      name: positionals[0],
      ...(flags.wavelengths ? {wavelengths: numberList('wavelengths')} : {}),
    };
  } else {
    if (positionals.length !== 1)
      throw new OwbError('INVALID_REQUEST', `${command} requires one input filename.`);
    const design = await readDesign(positionals[0]);
    if (command === 'import') {
      await output(exportDesign(design), true);
      return;
    }
    request = {operation: command, design};
    if (command === 'edit') {
      if (!flags.edits) throw new OwbError('INVALID_REQUEST', 'edit requires --edits patches.json.');
      request.edits = await jsonFile(flags.edits);
    }
    if (['evaluate', 'sweep', 'optimize', 'tolerance', 'glass'].includes(command)) {
      if (!flags.spec) throw new OwbError('INVALID_REQUEST', `${command} requires --spec job.json.`);
      request = {...(await jsonFile(flags.spec)), operation: command, design};
    }
    // verify reuses the objective/options/constraints/verify of any search spec.
    if (command === 'verify' && flags.spec) {
      const spec = await jsonFile(flags.spec);
      request = {operation: command, design};
      for (const key of ['objective', 'options', 'constraints', 'verify'])
        if (spec[key] !== undefined && spec[key] !== false) request[key] = spec[key];
    }
    if (command === 'geometry' && flags.constraints) request.constraints = await jsonFile(flags.constraints);
    if (command === 'layout' && flags.spec)
      request = {...(await jsonFile(flags.spec)), operation: command, design};
    if (command === 'export') request.format = flags.format ?? 'native';
    if (command === 'wavefront' || command === 'mtf' || command === 'transmission') {
      request.options = flags.spec ? await jsonFile(flags.spec) : {};
      if (command === 'mtf' && !flags.spec)
        throw new OwbError(
          'INVALID_REQUEST',
          'mtf requires --spec options.json with {"frequencies":[...]} (cycles/mm).',
        );
    }
    if (command === 'insert' || command === 'replace') {
      if (!flags.component)
        throw new OwbError(
          'INVALID_REQUEST',
          `${command} requires --component part.optics.json (from the component command).`,
        );
      const extracted = JSON.parse(await textFile(flags.component));
      request.component = extracted.component ?? extracted;
      if (command === 'insert') {
        if (!flags.before) throw new OwbError('INVALID_REQUEST', 'insert requires --before SURFACE_ID.');
        request.before = flags.before;
      } else {
        if (!flags.from || !flags.to)
          throw new OwbError('INVALID_REQUEST', 'replace requires --from and --to surface IDs.');
        request.from = flags.from;
        request.to = flags.to;
      }
      for (const [flag, key] of [
        ['gap-before', 'gapBefore'],
        ['gap-after', 'gapAfter'],
      ])
        if (flags[flag] !== undefined) {
          const v = Number(flags[flag]);
          if (!Number.isFinite(v) || v < 0)
            throw new OwbError('INVALID_REQUEST', `--${flag} must be a nonnegative number.`);
          request[key] = v;
        }
      if (flags.flip) request.flip = true;
    }
    if (['trace', 'raman', 'inspect', 'diffraction', 'validate'].includes(command)) {
      if (command === 'raman' && flags.spec) {
        if (flags.options)
          throw new OwbError('INVALID_REQUEST', 'Use --spec or --options for Raman, not both.');
        const spec = await jsonFile(flags.spec);
        if (
          !spec ||
          typeof spec !== 'object' ||
          Array.isArray(spec) ||
          'design' in spec ||
          'operation' in spec
        )
          throw new OwbError(
            'INVALID_REQUEST',
            'Raman --spec takes a settings object without a design or operation.',
          );
        request = {...spec, ...request};
      }
      if (flags.summary) request.summary = true;
      if (flags.options) request.options = await jsonFile(flags.options);
      if (request.options === undefined) request.options = {};
      if (
        command === 'raman' &&
        (!request.options || typeof request.options !== 'object' || Array.isArray(request.options))
      )
        throw new OwbError('INVALID_OPTIONS', 'Raman options must be a JSON object.');
      for (const [key, min, max] of [
        ['rays', 1, 1000000],
        ['rings', 2, 100],
        ['seed', 0, 4294967295],
        ['sampling', 16, 1024],
        ['field', 0, 1000],
      ])
        if (flags[key] !== undefined) request.options[key] = integer(key, min, max);
      if (flags.sampling !== undefined && ![32, 64, 128].includes(request.options.sampling))
        throw new OwbError('INVALID_REQUEST', '--sampling must be 32, 64 or 128.');
      if (flags.fields !== undefined)
        request.options.fields = flags.fields === 'all' ? 'all' : numberList('fields');
      if (flags.full) request.full = true;
      if (flags.physics) request.physics = true;
    }
  }
  let result;
  const daemon = flags.daemon || (process.env.OWB_DAEMON && process.env.OWB_DAEMON !== '0');
  if (daemon && (physicsCommands.has(command) || command === 'request')) {
    const {daemonRequest} = await import('../headless/daemon.mjs');
    // The command's engine options: the time limit goes with the request, the
    // others are fixed when a daemon starts (refused there; used by the local
    // fallback of OWB_DAEMON=auto).
    result = await daemonRequest(request, {socket: flags.socket}, engineOptions);
  } else {
    wb = new Workbench(engineOptions);
    result = await wb.execute(request);
  }
  if (['create', 'edit'].includes(command)) await output(exportDesign(result), true);
  else if (['insert', 'replace'].includes(command)) await output(exportDesign(result.design), true);
  else if (command === 'load' && flags.out) {
    await output(exportDesign(result.design), true);
    process.stdout.write(JSON.stringify(result.audit, null, flags.compact ? 0 : 2) + '\n');
  } else if (command === 'guide' && !flags.compact) await output(result.text, true);
  else if (command === 'export') await output(result.text, true);
  else if (command === 'layout') await output(result.svg, true);
  else await output(result);
}
try {
  await main();
} catch (error) {
  process.stderr.write(JSON.stringify({ok: false, error: errorObject(error)}) + '\n');
  process.exitCode = 1;
} finally {
  await wb?.close();
}
