// Regression tests for the December 2026 code review (0.13.2). Each test
// reproduces one reported defect with the smallest case that shows it.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {availableParallelism, tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  createDesign,
  patchDesign,
  describeDesign,
  validateDesignInput,
  exportDesign,
} from '../headless/design.mjs';
import {optimize, evaluateCandidates, verifyDesign} from '../headless/search.mjs';
import {tolerance} from '../headless/tolerance.mjs';
import {Workbench} from '../headless/api.mjs';
import {Engine} from '../headless/engine.mjs';
import {daemonRequest} from '../headless/daemon.mjs';
import {OwbError} from '../headless/errors.mjs';
import {achromatPair} from './helpers/designs.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const surface = (design, id) => design.surfaces.find(s => s.id === id);
const near = (actual, expected, relative, label) =>
  assert.ok(
    Math.abs(actual - expected) <= relative * Math.max(1, Math.abs(expected)),
    `${label}: ${actual} vs ${expected}`,
  );
const singlet = createDesign({preset: 'singlet'});
const wb = new Workbench({pythonWorkers: 1});
after(() => wb.close());

function cli(args, input = '', env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['bin/owb.mjs', ...args], {
      cwd: root,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {...process.env, ...env},
    });
    let stdout = '',
      stderr = '';
    child.stdout.on('data', s => (stdout += s));
    child.stderr.on('data', s => (stderr += s));
    child.on('error', reject);
    child.on('close', code => resolve({code, stdout, stderr}));
    child.stdin.end(input);
  });
}
/** Fake sequential engine: rms(design) for every field; optional ray loss and failures. */
function fake(rms, {lost = () => 0, before = () => {}} = {}) {
  const calls = [];
  return {
    calls,
    async request(request) {
      calls.push(request);
      before(request, calls.length);
      const n = lost(request.design);
      return {
        fields: request.options.fields.map(field => ({
          field,
          metrics: {rms: rms(request.design), launched: 100, lost: n},
          spots: [{wavelength: 0.55, weight: 1, launched: 100, lost: n}],
        })),
      };
    },
  };
}
// A call that takes a few seconds on one Python process (long against the 1 s idle limit and progress interval used below).
const slowTolerance = {
  objective: {fields: 'all'},
  options: {rings: 5, pupilSampling: 'gaussian', arms: 12},
  trials: 300,
  seed: 2,
  tolerances: [
    {target: 'surface', id: 's2', property: 'radius', relative: 0.003},
    {target: 'surface', id: 's3', property: 'thickness', delta: 0.1},
  ],
};

test('verification with solves compares against the solved baseline of the search', async () => {
  const defocused = patchDesign(singlet, [
    {target: 'surface', id: 's2', thickness: surface(singlet, 's2').thickness * 1.15},
  ]);
  const report = await wb.execute({
    operation: 'optimize',
    design: defocused,
    variables: [{target: 'surface', id: 's1', property: 'curvature', min: -0.05, max: 0.05}],
    solves: [{type: 'focus', surface: 's2'}],
    objective: {fields: 'all'},
    options: {rings: 8},
    algorithm: 'coordinate',
    maxEvaluations: 6,
    verify: {rings: [8, 16]},
  });
  near(
    report.verification.baseline.levels[0].value,
    report.baseline.value,
    1e-12,
    'verified baseline at the search sampling',
  );
  near(
    report.verification.best.levels[0].value,
    report.best.value,
    1e-12,
    'verified best at the search sampling',
  );
});

test('a component placed in an NSC design is converted to the design units', () => {
  const nsc = createDesign();
  assert.equal(nsc.units, 'MM');
  const inches = validateDesignInput({...singlet, units: 'IN'});
  const placed = patchDesign(nsc, [
    {target: 'component', op: 'add', component: inches, position: [0, 0, 400, 0, 0, 0]},
  ]);
  const lens = describeDesign(placed).objects.at(-1),
    value = name => lens.parameters.find(p => p.name === name).value;
  assert.equal(lens.type, 'NSC_SLEN');
  near(value('Front radius'), 50 * 25.4, 1e-12, 'front radius in mm');
  near(value('Rear radius'), -50 * 25.4, 1e-12, 'rear radius in mm');
  near(value('Centre thickness'), 5 * 25.4, 1e-12, 'thickness in mm');
  near(value('Front clear radius'), 12.5 * 25.4, 1e-12, 'clear radius in mm');
  const same = describeDesign(
    patchDesign(nsc, [{target: 'component', op: 'add', component: singlet, position: [0, 0, 400, 0, 0, 0]}]),
  ).objects.at(-1);
  assert.equal(
    same.parameters.find(p => p.name === 'Front radius').value,
    50,
    'equal units are not rescaled',
  );
});

test('efl solves work in designs whose units are not mm', async () => {
  const cm = validateDesignInput({...singlet, units: 'CM'});
  const report = await wb.execute({
    operation: 'evaluate',
    design: cm,
    candidates: [{edits: []}],
    solves: [{type: 'efl', surface: 's2', value: 100}],
    objective: {fields: [0]},
  });
  assert.equal(report.baseline.valid, true, report.baseline.reason);
  near(report.baseline.firstOrder.efl, 1000, 1e-9, 'engine EFL in mm for a 100 cm solve');
});

test('Gaussian-sampling throughput is the transmitted pupil area, not the node count', async () => {
  const clipped = patchDesign(singlet, [
    {target: 'surface', id: 's2', aperture: {type: 'circular', min: 0, max: 4.55, x: 4.55, y: 4.55}},
  ]);
  const options = {rings: 6, pupilSampling: 'gaussian'};
  const trace = await wb.execute({operation: 'trace', design: clipped, options: {...options, fields: [0]}});
  const area =
    trace.fields[0].spots.reduce((sum, s) => sum + s.pupilTransmission, 0) / trace.fields[0].spots.length;
  assert.ok(area > 0.9 && area < 0.93, `area-weighted transmission ${area}`);
  assert.ok(
    trace.fields[0].metrics.lost / trace.fields[0].metrics.launched > 0.15,
    'the node count overstates the loss',
  );
  const report = await wb.execute({
    operation: 'evaluate',
    design: clipped,
    candidates: [{edits: []}],
    objective: {fields: [0], minThroughput: 0.9},
    options,
  });
  near(report.baseline.throughput, area, 1e-12, 'reported throughput');
  assert.equal(report.baseline.valid, true, report.baseline.reason);
  const wave = await wb.execute({
    operation: 'evaluate',
    design: clipped,
    candidates: [{edits: []}],
    objective: {fields: [0], metric: 'wavefront', minThroughput: 0.9},
    options: {rings: 6},
  });
  near(wave.baseline.throughput, area, 1e-9, 'wavefront-metric throughput');
  const full = await wb.execute({
    operation: 'evaluate',
    design: singlet,
    candidates: [{edits: []}],
    objective: {fields: [0]},
    options,
  });
  assert.equal(full.baseline.throughput, 1, 'an unclipped pupil reports exactly 1');
});

test('Gaussian-quadrature spot metrics keep their reference values', async () => {
  // Values recorded before the pupil and validation rays shared one trace call.
  const reference = [
    {
      rms: 0.13915919173840957,
      geo: 0.2703396941799425,
      cy: 4.7813315806610746e-17,
      e80: 0.21078408699992954,
      sumsq: 0.019365280645287423,
      r100: -0.003800440605396664,
    },
    {
      rms: 0.14743717739868162,
      geo: 0.3499975258026375,
      cy: 1.4038486371597039,
      e80: 0.19819356228797008,
      sumsq: 0.02173772127929034,
      r100: -0.00277972697684893,
    },
    {
      rms: 0.1710611039306177,
      geo: 0.45010494413073315,
      cy: 2.808280882319789,
      e80: 0.20637048856620824,
      sumsq: 0.0292619012779616,
      r100: -0.0019466401388141153,
    },
  ];
  const result = await wb.engine.request({
    action: 'merit',
    design: achromatPair(),
    options: {rings: 6, arms: 12, pupilSampling: 'gaussian', fields: [0, 1, 2], residuals: true},
  });
  result.fields.forEach((row, i) => {
    const m = row.metrics,
      want = reference[i];
    assert.equal(m.launched, 216);
    assert.equal(m.lost, 0);
    near(m.rms, want.rms, 1e-13, `field ${i} rms`);
    near(m.geometricRadius, want.geo, 1e-13, `field ${i} geometric radius`);
    near(m.centroid[1], want.cy, 1e-13, `field ${i} centroid`);
    near(m.encircled80, want.e80, 1e-13, `field ${i} encircled energy`);
    near(
      m.residuals.reduce((a, v) => a + v * v, 0),
      want.sumsq,
      1e-13,
      `field ${i} residual sum of squares`,
    );
    near(m.residuals[100], want.r100, 1e-13, `field ${i} residual 100`);
  });
});

test('the tolerance report gives a wavefront objective in waves', async () => {
  const report = await wb.execute({
    operation: 'tolerance',
    design: singlet,
    objective: {metric: 'wavefront'},
    tolerances: [{target: 'surface', id: 's1', property: 'thickness', delta: 0.01}],
    trials: 0,
  });
  assert.equal(report.objective.unit, 'waves');
});

test('an engine crash on a candidate is retried once; a timeout is reported as not evaluated', async () => {
  const variables = [{target: 'surface', id: 's2', property: 'thickness', min: 40, max: 50}];
  const rms = d => 1 + Math.abs(surface(d, 's2').thickness - 45);
  let crashed = false;
  const crashing = fake(rms, {
    before: request => {
      if (!crashed && surface(request.design, 's2').thickness === 44) {
        crashed = true;
        throw new OwbError('ENGINE_CRASHED', 'Optical Python runtime exited (SIGKILL)', {retryable: true});
      }
    },
  });
  const retried = await evaluateCandidates(crashing, {
    design: singlet,
    variables,
    points: [[43], [44], [45]],
  });
  assert.equal(crashed, true);
  assert.deepEqual(
    retried.results.map(r => r.valid),
    [true, true, true],
  );
  assert.equal(retried.engineFailures, undefined);
  const timing = fake(rms, {
    before: request => {
      if (surface(request.design, 's2').thickness === 44)
        throw new OwbError('TIMEOUT', 'Request exceeded 5 ms', {retryable: true});
    },
  });
  const report = await evaluateCandidates(timing, {design: singlet, variables, points: [[43], [44], [45]]});
  assert.deepEqual(
    report.results.map(r => r.valid),
    [true, false, true],
  );
  assert.equal(report.results[1].engineFailure, true);
  assert.equal(report.results[1].code, 'TIMEOUT');
  assert.equal(report.engineFailures.count, 1);
  assert.deepEqual(report.engineFailures.codes, {TIMEOUT: 1});
  assert.equal(report.results[0].engineFailure, undefined);
});

test('Monte Carlo trials that the engine could not evaluate are counted apart from failed designs', async () => {
  const engine = fake(d => 1 + Math.abs(surface(d, 's1').thickness - 5), {
    before: (request, n) => {
      if (n === 7 || n === 9) throw new OwbError('TIMEOUT', 'Request exceeded 5 ms', {retryable: true});
    },
  });
  const report = await tolerance(engine, {
    design: singlet,
    tolerances: [{target: 'surface', id: 's1', property: 'thickness', delta: 0.1}],
    trials: 12,
    seed: 4,
    spec: 2,
  });
  assert.equal(report.monteCarlo.notEvaluated, 2);
  assert.equal(report.monteCarlo.failures['engine failure (not evaluated)'], 2);
  assert.equal(report.monteCarlo.failed, 2);
  assert.ok(
    report.warnings.some(w => /not evaluated/.test(w)),
    JSON.stringify(report.warnings),
  );
});

test('multi-start pulls a start that begins infeasible towards the given design instead of dropping it', async () => {
  // Rays are lost whenever the gap is shorter than 50: most of the bounds start infeasible.
  const x = d => (surface(d, 's2').thickness - 45) / 5;
  const merit = d => 0.5 + 0.3 * (x(d) + 1) ** 2 * (x(d) - 1.5) ** 2 + 0.05 * x(d);
  const lossy = () => fake(merit, {lost: d => (surface(d, 's2').thickness < 50 ? 5 : 0)});
  const design = patchDesign(singlet, [{target: 'surface', id: 's2', thickness: 53}]);
  const input = {
    design,
    variables: [{target: 'surface', id: 's2', property: 'thickness', min: 35, max: 60, step: 1}],
    algorithm: 'pattern',
    maxEvaluations: 120,
    starts: {count: 4, seed: 11},
  };
  const multi = await optimize(lossy(), input);
  assert.equal(multi.starts.length, 4);
  assert.deepEqual(
    multi.starts.filter(s => s.error || s.skipped),
    [],
    'no start is dropped',
  );
  const moved = multi.starts.filter(s => s.attempts > 0);
  assert.ok(moved.length >= 1, JSON.stringify(multi.starts.map(s => s.source)));
  for (const s of moved) {
    assert.match(s.source, /towards the given design/);
    assert.ok(s.startValues[0] >= 50, `start moved into the feasible region: ${s.startValues[0]}`);
  }
  assert.ok(
    multi.starts.every(s => s.evaluations + (s.attempts ?? 0) <= 29),
    "attempts come out of the start's share of the budget",
  );
  assert.ok(multi.evaluations <= 120);
  const repeat = await optimize(lossy(), input);
  assert.deepEqual(
    repeat.starts.map(s => [s.startValues, s.value, s.attempts]),
    multi.starts.map(s => [s.startValues, s.value, s.attempts]),
  );
});

test('verification at a single sampling level does not claim convergence', async () => {
  const report = await verifyDesign(
    fake(() => 1),
    {design: singlet, verify: {rings: [8]}},
  );
  assert.equal(report.levels.length, 1);
  assert.equal(report.relativeChange, null);
  assert.equal(report.converged, null);
  assert.match(report.convergenceNote, /two/);
  const two = await verifyDesign(
    fake(() => 1),
    {design: singlet, verify: {rings: [8, 16]}},
  );
  assert.equal(two.converged, true);
});

test('the sequential worker pool is on by default and can still be set to one process', () => {
  const expected = Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)));
  assert.equal(new Engine().pythonWorkers, expected);
  assert.equal(new Engine({pythonWorkers: 1}).pythonWorkers, 1);
});

test('a request time limit does not count the Python start-up', async () => {
  const engine = new Engine({pythonWorkers: 1});
  try {
    const result = await engine.request(
      {action: 'merit', design: singlet, options: {rings: 4}},
      {timeoutMs: 800},
    );
    assert.equal(result.fields.length, 1);
    assert.equal(engine.status().counters.timeouts, 0);
  } finally {
    await engine.close();
  }
});

test('a pooled evaluation that times out does not reject a queued request on the same process', async () => {
  const engine = new Engine({pythonWorkers: 1});
  try {
    await engine.warmup({compiled: false});
    const heavy = engine.merit(
      {action: 'merit', design: achromatPair(), options: {rings: 100, fields: [0, 1, 2]}},
      {timeoutMs: 20},
    );
    await new Promise(resolve => setTimeout(resolve, 5)); // the pooled evaluation is in the process first
    const queued = engine.request({action: 'merit', design: singlet, options: {rings: 4}});
    await assert.rejects(heavy, e => e.code === 'TIMEOUT');
    assert.equal((await queued).fields.length, 1, 'the queued request runs once the process is free');
  } finally {
    await engine.close();
  }
});

test('a queued request that times out does not reject evaluations running on other workers', async () => {
  const engine = new Engine({pythonWorkers: 2});
  try {
    await engine.warmup({workers: true, compiled: false});
    const heavyMerit = {action: 'merit', design: achromatPair(), options: {rings: 100, fields: [0, 1, 2]}};
    const quick = engine.merit({action: 'merit', design: singlet, options: {rings: 4}});
    const other = engine.merit(heavyMerit);
    const queued = engine.request(heavyMerit, {timeoutMs: 30});
    await assert.rejects(queued, e => e.code === 'TIMEOUT');
    assert.equal((await quick).fields.length, 1);
    assert.equal((await other).fields.length, 3, 'the evaluation on the second worker finishes');
  } finally {
    await engine.close();
  }
});

test('the daemon does not shut down while a request is still running', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'owb-idle-')),
    socket = join(dir, 'd.sock'),
    file = join(dir, 'pair.optics.json'),
    spec = join(dir, 'tolerance.json');
  await writeFile(file, exportDesign(achromatPair()));
  await writeFile(spec, JSON.stringify(slowTolerance));
  const env = {OWB_DAEMON_IDLE_MS: '1000'};
  try {
    const start = await cli(['daemon', 'start', '--socket', socket, '--lazy', '--workers', '1'], '', env);
    assert.equal(start.code, 0, start.stderr);
    const run = await cli(
      ['tolerance', file, '--spec', spec, '--daemon', '--socket', socket, '--compact'],
      '',
      env,
    );
    assert.equal(run.code, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout).monteCarlo.trials, slowTolerance.trials);
  } finally {
    await cli(['daemon', 'stop', '--socket', socket]).catch(() => {});
    await rm(dir, {recursive: true, force: true});
  }
});

test('the daemon client keeps characters that arrive split across socket chunks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'owb-utf8-')),
    socket = join(dir, 's.sock');
  const text = 'Optiland 0.6.2 · NumPy float64 · µm ′',
    line = Buffer.from(JSON.stringify({ok: true, result: {text}}) + '\n');
  const split = line.indexOf(Buffer.from('·')) + 1; // inside the two-byte character
  const server = net.createServer(connection =>
    connection.once('data', () => {
      connection.write(line.subarray(0, split));
      setTimeout(() => connection.write(line.subarray(split)), 20);
    }),
  );
  await new Promise(resolve => server.listen(socket, resolve));
  try {
    assert.deepEqual(await daemonRequest({operation: 'status'}, {socket}), {text});
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, {recursive: true, force: true});
  }
});

test('the MCP server answers ping, reports progress and honours cancellation during a long call', async () => {
  const call = (id, extra = {}) => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: {name: 'owb_tolerance', arguments: {design: achromatPair(), ...slowTolerance}, ...extra},
  });
  const input =
    [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'test', version: '0'}},
      },
      {jsonrpc: '2.0', method: 'notifications/initialized'},
      call(2, {_meta: {progressToken: 'tol-2'}}),
      {jsonrpc: '2.0', id: 3, method: 'ping'},
      call(4),
      {jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 4, reason: 'test'}},
    ]
      .map(m => JSON.stringify(m))
      .join('\n') + '\n';
  const run = await cli(['mcp', '--workers', '1', '--backend', 'reference'], input);
  assert.equal(run.code, 0, run.stderr);
  const lines = run.stdout
    .trim()
    .split('\n')
    .map(l => JSON.parse(l));
  const at = id => lines.findIndex(l => l.id === id);
  assert.ok(at(3) > 0 && at(2) > 0, 'ping and the long call are both answered');
  assert.ok(at(3) < at(2), 'ping is answered while the long call runs');
  assert.equal(lines[at(2)].result.isError, false, lines[at(2)].result.content[0].text.slice(0, 300));
  const progress = lines.filter(l => l.method === 'notifications/progress');
  assert.ok(progress.length >= 1, 'progress notifications were sent');
  assert.ok(progress.every(p => p.params.progressToken === 'tol-2'));
  assert.ok(
    progress.every((p, i) => i === 0 || p.params.progress > progress[i - 1].params.progress),
    'progress increases',
  );
  assert.ok(lines.indexOf(progress[0]) < at(2), 'progress arrives before the result');
  assert.equal(at(4), -1, 'a cancelled request gets no response');
});
