// Regression tests for the December 2026 bug hunt: command line, daemon, MCP
// server and request validation (I1-I6). Each test reproduces one reported
// defect. Daemons use their own temporary sockets and are stopped again.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import {createDesign, exportDesign} from '../headless/design.mjs';
import {getNativeAddon} from '../headless/native-addon.mjs';
import {Workbench} from '../headless/api.mjs';
import {McpSession, serveMcp} from '../headless/mcp.mjs';
import {operations} from '../headless/schema.mjs';
import {achromatPair} from './helpers/designs.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const singlet = createDesign({preset: 'singlet'});
const doublet = createDesign({preset: 'doublet'});
const nscSinglet = createDesign({preset: 'nsc-singlet'});
const rejection = promise =>
  promise.then(
    () => null,
    error => error,
  );
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
/** The promise's value, or null when it has not settled within ms. */
function within(promise, ms) {
  let timer;
  const late = new Promise(resolve => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** Run the CLI to its end. waitMs: kill it after that long (code null, killed true). */
function cli(args, input = '', env = {}, {waitMs} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['bin/owb.mjs', ...args], {
      cwd: root,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {...process.env, ...env},
    });
    let stdout = '',
      stderr = '',
      killed = false;
    const timer = waitMs
      ? setTimeout(() => {
          killed = true;
          child.kill('SIGKILL');
        }, waitMs)
      : undefined;
    child.stdout.on('data', s => (stdout += s));
    child.stderr.on('data', s => (stderr += s));
    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(timer);
      resolve({code, stdout, stderr, killed});
    });
    child.stdin.end(input);
  });
}
const lazyDaemon = socket => ['daemon', 'start', '--socket', socket, '--lazy', '--workers', '1'];
/** PIDs of the `daemon run` processes on a socket. */
function daemonsOn(socket) {
  const literal = socket.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    pattern = `daemon run --socket ${literal}( |$)`;
  try {
    return execFileSync('pgrep', ['-f', pattern], {encoding: 'utf8'}).trim().split('\n').map(Number);
  } catch {
    return [];
  }
}
/** Wait until at most `count` daemons run on the socket (up to 5 s); returns their PIDs. */
async function settled(socket, count) {
  for (let i = 0; i < 100 && daemonsOn(socket).length > count; i++) await sleep(50);
  return daemonsOn(socket);
}
/** A temporary folder with a socket path; afterwards every daemon on it is stopped. */
async function withSocket(run) {
  const dir = await mkdtemp(join(tmpdir(), 'owb-hi-')),
    socket = join(dir, 's.sock');
  try {
    await run(socket, dir);
  } finally {
    await cli(['daemon', 'stop', '--socket', socket]).catch(() => {});
    for (const pid of await settled(socket, 0)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* Already gone. */
      }
    }
    await rm(dir, {recursive: true, force: true});
  }
}
/** A socket file that nothing listens on, as a killed daemon leaves it. */
async function staleSocket(socket) {
  const holder = spawn(
    process.execPath,
    ['-e', "require('node:net').createServer().listen(process.argv[1], () => console.log('up'))", socket],
    {stdio: ['ignore', 'pipe', 'inherit']},
  );
  await new Promise(resolve => holder.stdout.once('data', resolve));
  const exited = new Promise(resolve => holder.once('exit', resolve));
  holder.kill('SIGKILL');
  await exited;
  assert.ok(existsSync(socket), 'the stale socket file is left behind');
}

// ---- I3: top-level arguments are checked against the schema

test('I3: a boolean given as a string is refused, not read as true', async () => {
  const wb = new Workbench({pythonWorkers: 1});
  try {
    const insert = flip =>
      wb.execute({operation: 'insert', design: singlet, component: doublet, before: 'image', flip});
    const radii = result => result.design.surfaces.filter(s => s.id.startsWith('L')).map(s => s.radius);
    assert.deepEqual(radii(await insert(false)), [30, -20, -80]);
    assert.deepEqual(radii(await insert(true)), [80, 20, -30]);
    assert.deepEqual(radii(await insert(undefined)), [30, -20, -80], 'an undefined value is "not given"');
    for (const flip of ['false', 'no', 0, 1, null]) {
      const error = await rejection(insert(flip));
      assert.equal(error?.code, 'INVALID_REQUEST', `flip ${JSON.stringify(flip)} must be refused`);
      assert.match(error.message, /flip must be a boolean/);
    }
    for (const request of [
      {operation: 'replace', design: singlet, component: doublet, from: 's1', to: 's2', flip: 'false'},
      {operation: 'report', design: singlet, focusCheck: 'false'},
      {operation: 'component', text: 'x', autoAgf: 'no'},
      {operation: 'library', directory: 'x', includeUnavailable: 'no'},
      {operation: 'library', directory: 'x', refresh: 'no'},
      {operation: 'layout', design: singlet, labels: 'no'},
      {operation: 'trace', design: singlet, full: 'false'},
      {operation: 'validate', design: singlet, physics: 'yes'},
    ]) {
      const error = await rejection(wb.execute(request));
      assert.equal(error?.code, 'INVALID_REQUEST', JSON.stringify(request).slice(-60));
      assert.match(error.message, /must be a boolean/);
    }
    assert.equal(wb.status().counters.requests, 0, 'refused before any engine work');
  } finally {
    await wb.close();
  }
});

/** Values that do not match a top-level schema entry (scalars and their limits).
 * Arrays and objects are left to the operation, so they give no cases. */
function wrongValues(schema) {
  if (schema.anyOf) {
    const kinds = schema.anyOf.map(option => option.type);
    if (kinds.every(kind => kind === 'object' || kind === 'array')) return [];
    return kinds.includes('string') ? [5, true] : kinds.includes('boolean') ? ['x', 1.5] : ['x', true];
  }
  if (schema.enum) return ['__nope__', schema.enum.every(v => typeof v === 'string') ? 7 : 'x'];
  switch (schema.type) {
    case 'boolean':
      return ['false', 0];
    case 'string':
      return [5, true];
    case 'integer':
      return [
        '3',
        2.5,
        ...(schema.minimum !== undefined ? [schema.minimum - 1] : []),
        ...(schema.maximum !== undefined ? [schema.maximum + 1] : []),
      ];
    case 'number':
      return [
        '0.1',
        Infinity,
        ...(schema.minimum !== undefined ? [schema.minimum - 1] : []),
        ...(schema.maximum !== undefined ? [schema.maximum * 2 + 1] : []),
        ...(schema.exclusiveMinimum !== undefined ? [schema.exclusiveMinimum] : []),
        ...(schema.exclusiveMaximum !== undefined ? [schema.exclusiveMaximum] : []),
      ];
  }
  return [];
}

test('I3: every operation checks its top-level booleans, numbers, integers, enums and strings', async () => {
  const wb = new Workbench({pythonWorkers: 1});
  const accepted = [];
  let cases = 0;
  try {
    for (const [operation, {input}] of Object.entries(operations)) {
      // Required arguments of the right kind, so that only the argument under test is wrong.
      const base = Object.fromEntries(
        input.required.map(key => {
          const schema = input.properties[key];
          return [
            key,
            key === 'design' || key === 'component' ? singlet : schema.type === 'array' ? [] : 'x',
          ];
        }),
      );
      if (input.required.includes('options')) base.options = {};
      for (const [key, schema] of Object.entries(input.properties))
        for (const value of wrongValues(schema)) {
          cases++;
          const error = await rejection(wb.execute({operation, ...base, [key]: value}));
          const expected = operation === 'export' && key === 'format' ? 'INVALID_FORMAT' : 'INVALID_REQUEST';
          if (error?.code !== expected || !error.message.includes(key))
            accepted.push(
              `${operation}.${key}=${JSON.stringify(value)} -> ${error ? `${error.code}: ${error.message.slice(0, 60)}` : 'accepted'}`,
            );
        }
    }
    assert.ok(cases > 150, `${cases} cases`);
    assert.deepEqual(accepted, []);
    assert.equal(wb.status().counters.requests, 0, 'refused before any engine work');
  } finally {
    await wb.close();
  }
});

test('I3: values that match the schema still reach the operation', async () => {
  const wb = new Workbench({pythonWorkers: 1});
  try {
    // Refused by the operation itself (no variables), not by the top-level check.
    for (const extra of [
      {starts: 4},
      {starts: {count: 4, seed: 3}},
      {verify: true},
      {verify: {rings: [4, 8]}},
      {maxEvaluations: 2, tolerance: 0.5, improvementTolerance: 0, algorithm: 'pattern', maxTimeMs: 1},
      {algorithm: 'dls', damping: 1e6, fdStep: 0.01},
    ]) {
      const error = await rejection(
        wb.execute({operation: 'optimize', design: singlet, variables: [], ...extra}),
      );
      assert.equal(error?.code, 'INVALID_SEARCH', JSON.stringify(extra));
      assert.match(error.message, /variables/);
    }
    const created = await wb.execute({operation: 'create', preset: 'doublet', name: 'Part'});
    assert.equal(created.name, 'Part');
    const exported = await wb.execute({operation: 'export', design: singlet, format: 'zmx'});
    assert.equal(exported.format, 'zmx');
  } finally {
    await wb.close();
  }
});

// ---- I5: timeoutMs for every engine-backed operation

const ENGINE_OPERATIONS = [
  'export',
  'validate',
  'inspect',
  'trace',
  'raman',
  'diffraction',
  'wavefront',
  'mtf',
  'transmission',
  'layout',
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
];

test('I5: the schema offers timeoutMs for every engine-backed operation and for no other', () => {
  const offered = Object.keys(operations).filter(name =>
    Object.hasOwn(operations[name].input.properties, 'timeoutMs'),
  );
  assert.deepEqual(offered.sort(), [...ENGINE_OPERATIONS].sort());
  for (const name of offered) assert.equal(operations[name].input.properties.timeoutMs.type, 'integer', name);
});

test('I5: timeoutMs reaches the engine as the limit of each request an operation makes', async () => {
  const wb = new Workbench({pythonWorkers: 1});
  // Record the limit of every request, batch and pooled evaluation the engine is asked for.
  const seen = [];
  for (const method of ['request', 'requestBatch', 'merit']) {
    const original = wb.engine[method].bind(wb.engine);
    wb.engine[method] = (payload, options) => {
      seen.push({method, action: payload?.action ?? 'batch', timeoutMs: options?.timeoutMs});
      return original(payload, options);
    };
  }
  const pair = achromatPair(),
    gap = {target: 'surface', id: 's6', property: 'thickness', min: 40, max: 48},
    search = {design: pair, objective: {fields: 'all'}, options: {rings: 4, pupilSampling: 'gaussian'}},
    vendor = `${root}examples/vendor-library-synthetic`;
  const cases = {
    'export placements': {operation: 'export', design: nscSinglet, format: 'placements'},
    'validate physics': {operation: 'validate', design: singlet, physics: true},
    inspect: {operation: 'inspect', design: singlet},
    raman: {operation: 'raman', design: createDesign({preset: 'raman-probe'}), options: {rays: 128}},
    'trace summary': {operation: 'trace', design: singlet, options: {rings: 4}},
    'trace full': {operation: 'trace', design: singlet, full: true, options: {rings: 4}},
    'trace NSC': {operation: 'trace', design: nscSinglet, options: {rays: 200, seed: 1}},
    diffraction: {operation: 'diffraction', design: singlet, options: {sampling: 32}},
    wavefront: {operation: 'wavefront', design: singlet, options: {rings: 4, arms: 8}},
    mtf: {operation: 'mtf', design: singlet, options: {frequencies: [10], numRays: 32}},
    transmission: {operation: 'transmission', design: singlet, options: {rings: 3, arms: 6}},
    layout: {operation: 'layout', design: singlet, rays: {rings: 3}},
    material: {operation: 'material', name: 'N-BK7'},
    evaluate: {operation: 'evaluate', ...search, variables: [gap], points: [[42], [44]]},
    sweep: {operation: 'sweep', ...search, variable: gap, values: [42, 44]},
    'optimize with verification': {
      operation: 'optimize',
      ...search,
      variables: [gap],
      maxEvaluations: 5,
      verify: {rings: [4, 8]},
    },
    'optimize dls with a solve': {
      operation: 'optimize',
      ...search,
      variables: [{target: 'surface', id: 's3', property: 'thickness', min: 4, max: 7}],
      solves: [{type: 'focus', surface: 's6'}],
      algorithm: 'dls',
      maxEvaluations: 6,
    },
    'optimize multi-start': {
      operation: 'optimize',
      ...search,
      variables: [gap],
      starts: 2,
      maxEvaluations: 9,
    },
    verify: {operation: 'verify', ...search, verify: {rings: [4, 8]}},
    tolerance: {
      operation: 'tolerance',
      ...search,
      tolerances: [
        {target: 'surface', id: 's2', property: 'thickness', delta: 0.01},
        {target: 'glass', name: 'N-BK7', property: 'index', delta: 0.0005},
      ],
      compensators: [gap],
      compensation: {maxEvaluations: 4},
      trials: 2,
    },
    glass: {operation: 'glass', design: singlet, name: 'N-BK7', deltaIndex: 0.0005},
    'report sequential': {operation: 'report', design: singlet},
    'report NSC': {operation: 'report', design: nscSinglet},
    component: {operation: 'component', file: `${vendor}/SYN-ACH-50.zmx`},
    library: {operation: 'library', directory: vendor, refresh: true},
  };
  try {
    assert.deepEqual(
      [...new Set(Object.values(cases).map(request => request.operation))].sort(),
      [...ENGINE_OPERATIONS].sort(),
      'one case at least per engine-backed operation',
    );
    for (const [label, request] of Object.entries(cases)) {
      seen.length = 0;
      if (request.operation === 'raman' && !getNativeAddon()?.nscRaman)
        await assert.rejects(wb.execute({...request, timeoutMs: 600000}), {code: 'ENGINE_UNAVAILABLE'});
      else await wb.execute({...request, timeoutMs: 600000});
      assert.ok(seen.length > 0, `${label} uses the engine`);
      assert.deepEqual(
        seen.filter(call => call.timeoutMs !== 600000),
        [],
        `${label}: every engine request carries the limit`,
      );
    }
    assert.equal(wb.status().counters.timeouts, 0);
    // The limit is the request's own: the next request without it has none.
    seen.length = 0;
    await wb.execute({operation: 'inspect', design: singlet});
    assert.deepEqual(
      seen.map(call => call.timeoutMs),
      [undefined],
    );
    // And it is a real limit: 1 ms is not enough for 57,600 rays, so the
    // baseline of the evaluation is lost to the time limit.
    const dense = {...search, options: {rings: 100, pupilSampling: 'gaussian', arms: 64}};
    const error = await rejection(
      wb.execute({operation: 'evaluate', ...dense, variables: [gap], points: [[42]], timeoutMs: 1}),
    );
    assert.match(error?.message ?? 'no error', /exceeded 1 ms/);
    assert.ok(wb.status().counters.timeouts >= 1);
  } finally {
    await wb.close();
  }
});

// ---- I1: a daemon never takes over a socket that another daemon answers on

test('I1: daemon run refuses a socket that a daemon answers on', async () => {
  await withSocket(async socket => {
    const first = JSON.parse((await cli(lazyDaemon(socket))).stdout);
    assert.equal(first.started, true);
    const second = await cli(
      ['daemon', 'run', '--socket', socket, '--lazy', '--workers', '1'],
      '',
      {},
      {waitMs: 5000},
    );
    assert.equal(second.killed, false, 'the second daemon exits instead of serving on the socket');
    assert.equal(second.code, 1);
    const error = JSON.parse(second.stderr).error;
    assert.equal(error.code, 'INVALID_REQUEST');
    assert.match(error.message, /already/);
    assert.equal(error.details.pid, first.pid);
    const status = JSON.parse((await cli(['daemon', 'status', '--socket', socket])).stdout);
    assert.equal(status.pid, first.pid, 'the first daemon still answers');
    assert.deepEqual(daemonsOn(socket), [first.pid]);
    assert.equal(JSON.parse((await cli(['daemon', 'stop', '--socket', socket])).stdout).stopped, true);
    assert.deepEqual(await settled(socket, 0), [], 'stop reaches the only daemon');
    assert.equal(existsSync(socket), false, 'the stopped daemon removed its socket file');
  });
});

for (const stale of [false, true])
  test(`I1: several daemon start at once start one daemon${stale ? ' (over a stale socket file)' : ''}`, async () => {
    await withSocket(async socket => {
      if (stale) await staleSocket(socket);
      const runs = await Promise.all([1, 2, 3].map(() => cli(lazyDaemon(socket))));
      for (const run of runs) assert.equal(run.code, 0, run.stderr);
      const replies = runs.map(run => JSON.parse(run.stdout));
      const running = await settled(socket, 1);
      assert.equal(running.length, 1, `daemon run processes on the socket: ${running.join(', ')}`);
      assert.deepEqual(
        replies.map(reply => reply.pid),
        replies.map(() => running[0]),
        'every start reports the daemon that runs',
      );
      assert.equal(replies.filter(reply => reply.started).length, 1, 'one start started it');
      assert.equal(
        replies.filter(reply => reply.alreadyRunning).length,
        2,
        'the others report it as running',
      );
      await cli(['daemon', 'stop', '--socket', socket]);
      assert.deepEqual(await settled(socket, 0), [], 'no daemon is left that stop cannot reach');
    });
  });

test('I1: daemon run leaves a file that is not a socket alone', async () => {
  await withSocket(async (socket, dir) => {
    const file = join(dir, 'design.optics.json');
    await writeFile(file, 'keep me');
    const run = await cli(
      ['daemon', 'run', '--socket', file, '--lazy', '--workers', '1'],
      '',
      {},
      {waitMs: 5000},
    );
    try {
      assert.equal(run.killed, false, 'the daemon does not start on the path of a file');
      assert.equal(run.code, 1);
      assert.equal(JSON.parse(run.stderr).error.code, 'INVALID_REQUEST');
      assert.equal(await readFile(file, 'utf8'), 'keep me');
    } finally {
      for (const pid of daemonsOn(file)) process.kill(pid, 'SIGKILL');
    }
  });
});

// ---- I2: the command's engine flags when the daemon is used

/** Design files for CLI runs: a quick singlet and a three-field pair for slow traces. */
async function designFiles(dir) {
  const files = {singlet: join(dir, 'singlet.optics.json'), pair: join(dir, 'pair.optics.json')};
  await writeFile(files.singlet, exportDesign(singlet));
  await writeFile(files.pair, exportDesign(achromatPair()));
  return files;
}
const failure = run => {
  assert.equal(run.code, 1, `expected a failure, got: ${run.stdout.slice(0, 200)}`);
  return JSON.parse(run.stderr).error;
};
const status = async socket => JSON.parse((await cli(['daemon', 'status', '--socket', socket])).stdout);
// A sequential trace of three fields that takes far longer than 1 ms.
const slowTrace = file => ['trace', file, '--rings', '100', '--fields', 'all'];

test('I2: OWB_DAEMON=auto without a daemon runs locally with the engine options of the command', async () => {
  await withSocket(async (socket, dir) => {
    const files = await designFiles(dir),
      auto = {OWB_DAEMON: 'auto'};
    const python = await cli(
      [
        'validate',
        files.singlet,
        '--physics',
        '--socket',
        socket,
        '--python',
        '/nonexistent/python',
        '--workers',
        '1',
      ],
      '',
      auto,
    );
    assert.equal(failure(python).code, 'ENGINE_UNAVAILABLE', '--python reaches the local engine');
    const limit = await cli([...slowTrace(files.pair), '--socket', socket, '--timeout', '1'], '', auto);
    assert.equal(failure(limit).code, 'TIMEOUT', '--timeout reaches the local engine');
    const plain = await cli(
      ['trace', files.singlet, '--rings', '4', '--socket', socket, '--compact'],
      '',
      auto,
    );
    assert.equal(plain.code, 0, plain.stderr);
  });
});

test('I2: with a daemon, --timeout goes with the request and flags fixed at its start are refused', async () => {
  await withSocket(async (socket, dir) => {
    const files = await designFiles(dir),
      daemon = ['--daemon', '--socket', socket];
    assert.equal((await cli(lazyDaemon(socket))).code, 0);
    const limit = await cli([...slowTrace(files.pair), ...daemon, '--timeout', '1']);
    assert.equal(failure(limit).code, 'TIMEOUT', 'the time limit applies on the daemon');
    let state = await status(socket);
    assert.equal(state.requests, 1);
    assert.equal(state.workbench.counters.timeouts, 1);
    const quick = ['trace', files.singlet, '--rings', '4'];
    for (const [flag, value] of [
      ['--python', '/nonexistent/python'],
      ['--backend', 'reference'],
      ['--threads', '2'],
      ['--workers', '1'],
    ])
      for (const env of [{}, {OWB_DAEMON: 'auto'}]) {
        const error = failure(await cli([...quick, ...daemon, flag, value], '', env));
        assert.equal(error.code, 'INVALID_REQUEST', `${flag} with the daemon`);
        assert.ok(error.message.includes(flag), error.message);
        assert.match(error.message, /fixed when the daemon starts/);
        assert.match(error.hint, /daemon start/);
      }
    const viaEnvironment = failure(await cli([...quick, '--workers', '1'], '', {OWB_DAEMON: socket}));
    assert.equal(viaEnvironment.code, 'INVALID_REQUEST', 'the daemon selected by OWB_DAEMON counts as well');
    assert.equal((await status(socket)).requests, 1, 'a refused command does not run on the daemon');
    // Without those flags the daemon is used, and a sufficient time limit passes.
    const fine = await cli([...quick, ...daemon, '--timeout', '600000', '--compact']);
    assert.equal(fine.code, 0, fine.stderr);
    state = await status(socket);
    assert.equal(state.requests, 2);
    assert.equal(state.workbench.counters.timeouts, 1);
    // An operation without a time limit of its own is not handed one.
    const described = await cli(
      ['request', '-', ...daemon, '--timeout', '5'],
      JSON.stringify({operation: 'catalog'}),
    );
    assert.equal(described.code, 0, described.stderr);
  });
});

// ---- I6: smaller interface defects

test('I6: an invalid OWB_DAEMON_IDLE_MS falls back to the default with a note on stderr', async () => {
  await withSocket(async socket => {
    for (const value of ['abc', '0']) {
      const start = await cli(lazyDaemon(socket), '', {OWB_DAEMON_IDLE_MS: value});
      assert.equal(start.code, 0, start.stderr);
      assert.equal(JSON.parse(start.stdout).idleExitMs, 30 * 60 * 1000, `OWB_DAEMON_IDLE_MS=${value}`);
      assert.match(start.stderr, /OWB_DAEMON_IDLE_MS/);
      assert.match(start.stderr, /default/);
      await cli(['daemon', 'stop', '--socket', socket]);
      await settled(socket, 0);
    }
    const valid = await cli(lazyDaemon(socket), '', {OWB_DAEMON_IDLE_MS: '90000'});
    assert.equal(JSON.parse(valid.stdout).idleExitMs, 90000);
    assert.equal(valid.stderr, '');
  });
});

test('I6: a request cut off by daemon stop says that the daemon was stopped', async () => {
  await withSocket(async (socket, dir) => {
    const files = await designFiles(dir),
      spec = join(dir, 'tolerance.json');
    // A few seconds of work on one Python process.
    await writeFile(
      spec,
      JSON.stringify({
        objective: {fields: 'all'},
        options: {rings: 5, pupilSampling: 'gaussian', arms: 12},
        trials: 600,
        seed: 2,
        tolerances: [
          {target: 'surface', id: 's2', property: 'radius', relative: 0.003},
          {target: 'surface', id: 's3', property: 'thickness', delta: 0.1},
        ],
      }),
    );
    assert.equal((await cli([...lazyDaemon(socket), '--backend', 'reference'])).code, 0);
    const running = cli([
      'tolerance',
      files.pair,
      '--spec',
      spec,
      '--daemon',
      '--socket',
      socket,
      '--compact',
    ]);
    for (let i = 0; i < 100; i++) {
      const state = await status(socket);
      if (state.activeRequests === 1 && state.workbench.counters.requests > 3) break;
      await sleep(100);
    }
    assert.equal(JSON.parse((await cli(['daemon', 'stop', '--socket', socket])).stdout).stopped, true);
    const error = failure(await running);
    assert.equal(error.code, 'ENGINE_CLOSED');
    assert.match(error.message, /daemon was stopped/);
    assert.match(error.hint, /daemon start/);
  });
});

test('I6: the help shows load --spec with a file, as the command takes it', async () => {
  const help = (await cli(['help'])).stdout;
  const load = help.split('\n').find(line => /owb\.mjs load /.test(line));
  assert.match(load, /--spec \S+\.json/);
  assert.doesNotMatch(help, /--spec \{/, '--spec never takes inline JSON');
});

test('I6: the MCP server ends quietly when its output closes', async () => {
  const child = spawn(process.execPath, ['bin/owb.mjs', 'mcp', '--lazy', '--workers', '1'], {
    cwd: root,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', s => (stderr += s));
  child.stdin.on('error', () => {
    /* The server has gone. */
  });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({code, signal})));
  const send = message => child.stdin.write(JSON.stringify({jsonrpc: '2.0', ...message}) + '\n');
  send({id: 1, method: 'initialize', params: {}});
  await new Promise(resolve => child.stdout.once('data', resolve));
  child.stdout.destroy(); // the client stops reading; its input side stays open
  for (let id = 2; id < 8; id++) {
    send({id, method: 'ping'});
    await sleep(50);
  }
  const result = await within(exited, 5000);
  if (!result) child.kill('SIGKILL');
  assert.deepEqual(result, {code: 0, signal: null}, 'the server ends once it can no longer answer');
  assert.equal(stderr, '', 'no error trace');
});

// ---- I4: MCP, concurrent calls

/** A workbench for the MCP session alone: an engine-backed call takes `delay`
 * ms and the engine's request counter advances every 5 ms while it runs.
 * sweep values [0] give a report without a best design, [-1] fail. */
function fakeWorkbench({delay = 120} = {}) {
  const executed = [],
    engine = {counters: {requests: 0}};
  return {
    executed,
    engine,
    async execute(request) {
      executed.push(request.operation);
      if (request.operation === 'create') return createDesign({preset: 'singlet'});
      for (const end = Date.now() + delay; Date.now() < end;) {
        await sleep(5);
        engine.counters.requests++;
      }
      if (request.values?.[0] === -1) throw new Error('the calculation failed');
      return {evaluations: 1, ...(request.values?.[0] === 0 ? {} : {bestDesign: singlet})};
    },
  };
}
const gapVariable = {target: 'surface', id: 's2', property: 'thickness', min: 40, max: 50};
const sweepOf = (...values) => ({design: singlet, variable: gapVariable, values});
const toolCall = (id, name, args, progressToken) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: {name, arguments: args, ...(progressToken === undefined ? {} : {_meta: {progressToken}})},
});
const initialize = {jsonrpc: '2.0', id: 0, method: 'initialize', params: {}};

test('I4: progress says when its count covers other calls of the session', async () => {
  const session = new McpSession(fakeWorkbench({delay: 150}), {progressMs: 20});
  const notes = [],
    notify = message => notes.push({at: Date.now(), ...message.params});
  const of = token => notes.filter(note => note.progressToken === token);
  await session.handle(initialize);
  // One call: the count is its own.
  await session.handle(toolCall(1, 'owb_sweep', sweepOf(40), 'alone'), {notify});
  assert.ok(of('alone').length >= 2, 'progress was reported');
  for (const note of of('alone')) assert.match(note.message, /^\d+ engine requests?$/);
  // A call that does not use the engine changes nothing.
  const beside = session.handle(toolCall(2, 'owb_sweep', sweepOf(40), 'beside'), {notify});
  await sleep(40);
  await session.handle(toolCall(3, 'owb_list', {}));
  await beside;
  for (const note of of('beside')) assert.match(note.message, /^\d+ engine requests?$/);
  // Two engine calls at once: both counts cover the two, and the messages say so,
  // for the first call from the moment the second begins.
  const first = session.handle(toolCall(4, 'owb_sweep', sweepOf(40), 'first'), {notify});
  await sleep(70);
  const overlapFrom = Date.now();
  const second = session.handle(toolCall(5, 'owb_sweep', sweepOf(41), 'second'), {notify});
  await Promise.all([first, second]);
  const before = of('first').filter(note => note.at < overlapFrom),
    during = [...of('first').filter(note => note.at > overlapFrom), ...of('second')];
  assert.ok(before.length >= 1 && of('second').length >= 2 && during.length >= 4, 'progress was reported');
  for (const note of before) assert.match(note.message, /^\d+ engine requests?$/);
  for (const note of during) {
    assert.match(note.message, /^\d+ engine requests/);
    assert.match(note.message, /session/, `"${note.message}" must say that the count is the session's`);
    assert.match(note.message, /other calls/);
  }
});

test('I4: a cancelled call sends no more progress and keeps no design', async () => {
  const workbench = fakeWorkbench({delay: 400}),
    input = new PassThrough(),
    output = new PassThrough(),
    lines = [];
  createInterface({input: output}).on('line', line => lines.push({at: Date.now(), ...JSON.parse(line)}));
  const served = serveMcp(workbench, {input, output, progressMs: 20});
  const send = message => input.write(JSON.stringify(message) + '\n');
  send(initialize);
  send(toolCall(1, 'owb_sweep', sweepOf(40), 'kept'));
  send(toolCall(2, 'owb_sweep', sweepOf(41), 'cancelled'));
  await sleep(100);
  send({jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 2, reason: 'test'}});
  await sleep(60); // the server reads the line
  const cancelledAt = Date.now();
  await sleep(400); // both calculations run to their ends
  send(toolCall(3, 'owb_list', {}));
  input.end();
  await served;
  await sleep(10);
  assert.deepEqual(workbench.executed, ['sweep', 'sweep'], 'the cancelled calculation still ran to its end');
  const progress = token =>
    lines.filter(line => line.method === 'notifications/progress' && line.params.progressToken === token);
  assert.ok(
    progress('cancelled').some(note => note.at < cancelledAt),
    'progress before the cancellation',
  );
  assert.deepEqual(
    progress('cancelled').filter(note => note.at > cancelledAt),
    [],
    'no progress after the cancellation',
  );
  assert.ok(
    progress('kept').some(note => note.at > cancelledAt),
    'the other call goes on reporting',
  );
  assert.equal(
    lines.some(line => line.id === 2),
    false,
    'a cancelled request gets no response',
  );
  const kept = JSON.parse(lines.find(line => line.id === 1).result.content[0].text);
  const list = JSON.parse(lines.find(line => line.id === 3).result.content[0].text);
  assert.deepEqual(
    list.designs.map(design => design.designId),
    [kept.bestDesignId],
    'the cancelled call left no handle that the client was never told about',
  );
});

test('I4: at the handle limit a second concurrent call is refused before it runs', async () => {
  const workbench = fakeWorkbench({delay: 30}),
    session = new McpSession(workbench);
  for (let i = 0; i < 127; i++) await session.call('owb_create', {preset: 'singlet'});
  workbench.executed.length = 0;
  const [first, second] = await Promise.allSettled([
    session.call('owb_sweep', sweepOf(40)),
    session.call('owb_sweep', sweepOf(41)),
  ]);
  assert.equal(first.status, 'fulfilled');
  assert.ok(first.value.bestDesignId, 'the first call keeps its result');
  assert.equal(second.reason?.code, 'RESOURCE_LIMIT');
  assert.deepEqual(workbench.executed, ['sweep'], 'the refused call did not run and lose its result');
  // A reserved slot is given back when the call fails or has no design to keep.
  await session.call('owb_release', {designId: first.value.bestDesignId});
  await assert.rejects(session.call('owb_sweep', sweepOf(-1)), /calculation failed/);
  assert.equal((await session.call('owb_sweep', sweepOf(0))).bestDesignId, undefined);
  assert.ok((await session.call('owb_sweep', sweepOf(40))).bestDesignId, 'the slot is free again');
  assert.equal((await session.call('owb_list', {})).designs.length, 128);
  await assert.rejects(session.call('owb_create', {preset: 'singlet'}), e => e.code === 'RESOURCE_LIMIT');
  // A cancelled call will keep nothing, so its slot is free from the cancellation on.
  await session.call('owb_release', {designId: 'design_1'});
  await session.handle(initialize);
  const cancelled = session.handle(toolCall(9, 'owb_sweep', sweepOf(40)));
  await assert.rejects(session.call('owb_create', {preset: 'singlet'}), e => e.code === 'RESOURCE_LIMIT');
  assert.equal(session.cancel(9), true);
  assert.ok(
    (await session.call('owb_create', {preset: 'singlet'})).designId,
    'the slot of the cancelled call',
  );
  assert.equal((await cancelled).result.isError, true);
  assert.equal((await session.call('owb_list', {})).designs.length, 128);
});

// ---- Schema texts from the other batches (search, solves, import)

test('schema: allowRecords takes a list or one name, and the search texts say what the code does', async () => {
  for (const name of ['load', 'component']) {
    const entry = operations[name].input.properties.allowRecords;
    assert.deepEqual(entry.anyOf.map(option => option.type).sort(), ['array', 'string'], name);
    assert.match(entry.description, /one name as a string/);
  }
  const wb = new Workbench({pythonWorkers: 1});
  try {
    const text = exportDesign(singlet, 'zmx');
    for (const allowRecords of ['non-optical', ['non-optical'], 'POPS']) {
      const loaded = await wb.execute({operation: 'load', text, filename: 'singlet.zmx', allowRecords});
      assert.equal(loaded.design.surfaces.length, singlet.surfaces.length, JSON.stringify(allowRecords));
    }
    const error = await rejection(
      wb.execute({operation: 'load', text, filename: 'singlet.zmx', allowRecords: 5}),
    );
    assert.equal(error?.code, 'INVALID_REQUEST');
    assert.match(error.message, /allowRecords must be an array or a string/);
  } finally {
    await wb.close();
  }
  const optimize = operations.optimize.input.properties;
  assert.match(optimize.solves.description, /in surface order whatever their order in this list/);
  assert.equal(operations.sweep.input.properties.solves, optimize.solves);
  assert.match(
    optimize.objective.properties.minThroughput.description,
    /detectorPower and fiberPower with goal "min" default to a floor of 0/,
  );
  for (const key of ['starts', 'maxEvaluations']) {
    const text = optimize[key].description;
    assert.match(text, /shared baseline is one evaluation/, key);
    assert.match(text, /floor\(\(total - 1\) \/ count\)/, key);
    assert.match(text, /2 x count \+ 1/, key);
  }
});
