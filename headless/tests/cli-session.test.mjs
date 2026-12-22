import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createDesign, exportDesign} from '../headless/design.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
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

test('CLI exposes multi-field traces, geometry, materials and schemas as JSON', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'owb-cli2-'));
  try {
    const file = join(dir, 'doublet.optics.json');
    await writeFile(file, exportDesign(createDesign({preset: 'doublet'})));
    const trace = await cli(['trace', file, '--rings', '6', '--fields', 'all', '--compact']);
    assert.equal(trace.code, 0, trace.stderr);
    assert.equal(trace.stdout.trim().split('\n').length, 1);
    assert.deepEqual(
      JSON.parse(trace.stdout).fields.map(f => f.field),
      [0, 1],
    );
    const geometry = JSON.parse((await cli(['geometry', file])).stdout);
    assert.equal(geometry.elements.length, 2);
    const material = JSON.parse((await cli(['material', 'N-F2', '--wavelengths', '0.5875618'])).stdout);
    assert.ok(Math.abs(material.indices[0].n - 1.62004) < 1e-4);
    const schema = JSON.parse((await cli(['schema', 'optimize'])).stdout);
    assert.ok(schema.input.properties.algorithm);
    const bad = await cli(['trace', file, '--rays', '10']);
    assert.equal(bad.code, 1);
    const error = JSON.parse(bad.stderr).error;
    assert.equal(error.code, 'INVALID_OPTIONS');
    assert.equal(error.retryable, false);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('JSON-lines envelopes carry error codes and keep the session alive', async () => {
  const design = createDesign({preset: 'singlet'});
  const stream = await cli(
    ['serve', '--lazy', '--backend', 'reference'],
    [
      'not json',
      JSON.stringify({id: 'a', operation: 'trace', design, options: {rings: 4}}),
      JSON.stringify({id: 'b', operation: 'trace', design, options: {rays: 4}}),
      JSON.stringify({id: 'c', operation: 'status'}),
    ].join('\n') + '\n',
  );
  assert.equal(stream.code, 0, stream.stderr);
  const rows = stream.stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(
    rows.map(r => [r.id, r.ok]),
    [
      [null, false],
      ['a', true],
      ['b', false],
      ['c', true],
    ],
  );
  assert.equal(rows[0].error.code, 'INVALID_REQUEST');
  assert.equal(rows[2].error.code, 'INVALID_OPTIONS');
  assert.equal(rows[3].result.counters.pythonStarts, 1);
});

test('daemon keeps one warm session for repeated CLI calls', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'owb-d-'));
  const socket = join(dir, 's.sock');
  try {
    const file = join(dir, 'nsc.optics.json');
    await writeFile(file, exportDesign(createDesign()));
    const start = await cli(['daemon', 'start', '--socket', socket]);
    assert.equal(start.code, 0, start.stderr);
    assert.equal(JSON.parse(start.stdout).started, true);
    const again = JSON.parse((await cli(['daemon', 'start', '--socket', socket])).stdout);
    assert.equal(again.alreadyRunning, true);
    const first = await cli(['trace', file, '--rays', '5000', '--seed', '3', '--daemon', '--socket', socket]);
    assert.equal(first.code, 0, first.stderr);
    const second = await cli(['trace', file, '--rays', '5000', '--seed', '3', '--compact'], '', {
      OWB_DAEMON: socket,
    });
    assert.equal(second.code, 0, second.stderr);
    assert.equal(JSON.parse(second.stdout).preparation, 'reused');
    assert.deepEqual(JSON.parse(second.stdout).detectors[0].hits, JSON.parse(first.stdout).detectors[0].hits);
    const status = JSON.parse((await cli(['daemon', 'status', '--socket', socket])).stdout);
    assert.equal(status.requests, 2);
    assert.equal(status.workbench.counters.pythonStarts, 1);
    const failed = await cli(['trace', file, '--rings', '5', '--daemon', '--socket', socket]);
    assert.equal(JSON.parse(failed.stderr).error.code, 'INVALID_OPTIONS');
    assert.equal(JSON.parse((await cli(['daemon', 'stop', '--socket', socket])).stdout).stopped, true);
    const gone = await cli(['trace', file, '--rays', '100', '--daemon', '--socket', socket]);
    assert.equal(JSON.parse(gone.stderr).error.code, 'ENGINE_UNAVAILABLE');
  } finally {
    await cli(['daemon', 'stop', '--socket', socket]).catch(() => {});
    await rm(dir, {recursive: true, force: true});
  }
});

test('MCP tools retain best designs as handles and accept handles everywhere', async () => {
  const {Workbench} = await import('../headless/api.mjs');
  const {McpSession, tools} = await import('../headless/mcp.mjs');
  const wb = new Workbench(),
    session = new McpSession(wb);
  try {
    assert.ok(
      tools.every(t => t.inputSchema.type === 'object' && t.inputSchema.additionalProperties === false),
    );
    const {designId} = await session.call('owb_create', {preset: 'singlet'});
    const evaluated = await session.call('owb_evaluate', {
      designId,
      variables: [{target: 'surface', id: 's2', property: 'thickness', min: 40, max: 50}],
      points: [[44], [47], [49]],
      objective: {fields: 'all'},
      options: {rings: 5, pupilSampling: 'gaussian'},
    });
    assert.ok(evaluated.bestDesignId && !evaluated.bestDesign);
    const verified = await session.call('owb_verify', {
      designId: evaluated.bestDesignId,
      objective: {fields: 'all'},
      options: {rings: 4},
    });
    assert.equal(verified.valid, true);
    const geometry = await session.call('owb_geometry', {
      designId: evaluated.bestDesignId,
      constraints: {minEdgeThickness: 1},
    });
    assert.equal(geometry.feasible, true);
    const listed = await session.call('owb_list', {});
    assert.deepEqual(
      listed.designs.map(d => d.designId),
      [designId, evaluated.bestDesignId],
    );
    assert.match(listed.designs[1].origin, /best of evaluate of design_1/);
    await assert.rejects(
      session.call('owb_trace', {designId: 'design_99'}),
      e => e.code === 'UNKNOWN_HANDLE',
    );
    const material = await session.call('owb_material', {name: 'N-BK7'});
    assert.equal(material.indices.length, 3);
  } finally {
    await wb.close();
  }
});

test('CLI --workers gives the same evaluate result as one process', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'owb-workers-'));
  try {
    const spec = join(dir, 'candidates.json');
    await writeFile(
      spec,
      JSON.stringify({
        variables: [{target: 'surface', id: 's6', property: 'thickness', min: 40, max: 50}],
        points: [[42], [44], [46], [48]],
        objective: {fields: 'all'},
        options: {rings: 5, pupilSampling: 'gaussian'},
      }),
    );
    const physics = value =>
      Array.isArray(value)
        ? value.map(physics)
        : value && typeof value === 'object'
          ? Object.fromEntries(
              Object.entries(value)
                .filter(([key]) => !['timing', 'elapsedMs'].includes(key))
                .map(([key, v]) => [key, physics(v)]),
            )
          : value;
    const strip = text => physics(JSON.parse(text));
    const one = await cli(['evaluate', 'examples/achromat-pair.optics.json', '--spec', spec, '--compact']);
    const three = await cli([
      'evaluate',
      'examples/achromat-pair.optics.json',
      '--spec',
      spec,
      '--compact',
      '--workers',
      '3',
    ]);
    assert.equal(one.code, 0, one.stderr);
    assert.equal(three.code, 0, three.stderr);
    assert.deepEqual(strip(three.stdout), strip(one.stdout));
    const bad = await cli([
      'evaluate',
      'examples/achromat-pair.optics.json',
      '--spec',
      spec,
      '--workers',
      '0',
    ]);
    assert.equal(JSON.parse(bad.stderr).error.code, 'INVALID_REQUEST');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
