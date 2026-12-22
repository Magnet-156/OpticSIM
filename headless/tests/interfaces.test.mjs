import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Workbench} from '../headless/api.mjs';
import {McpSession} from '../headless/mcp.mjs';
import {createDesign, exportDesign} from '../headless/design.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
function cli(args, input = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['bin/owb.mjs', ...args], {
      cwd: root,
      stdio: ['pipe', 'pipe', 'pipe'],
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

test('CLI exports reusable native files and imports/describes them without Python', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'owb-cli-'));
  try {
    const file = join(dir, 'design.optics.json');
    const create = await cli(['create', '--preset', 'nsc-singlet', '--out', file]);
    assert.equal(create.code, 0, create.stderr);
    assert.equal(create.stdout, '');
    assert.equal(JSON.parse(await readFile(file, 'utf8')).format, 'optical-workbench');
    const describe = await cli(['describe', file]);
    assert.equal(describe.code, 0, describe.stderr);
    assert.equal(JSON.parse(describe.stdout).mode, 'NSC');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('CLI request accepts stdin; JSONL isolates a failed request and preserves ids', async () => {
  const one = await cli(
    ['request', '-'],
    JSON.stringify({id: 'one', operation: 'create', preset: 'singlet'}),
  );
  assert.equal(one.code, 0, one.stderr);
  assert.equal(JSON.parse(one.stdout).name, 'Biconvex singlet');
  const stream = await cli(
    ['serve'],
    [
      JSON.stringify({id: 1, operation: 'create', preset: 'mirror'}),
      JSON.stringify({id: 2, operation: 'bogus'}),
      JSON.stringify({id: 3, operation: 'catalog'}),
    ].join('\n') + '\n',
  );
  const messages = stream.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(stream.code, 0, stream.stderr);
  assert.deepEqual(
    messages.map(m => [m.id, m.ok]),
    [
      [1, true],
      [2, false],
      [3, true],
    ],
  );
});

test('CLI invalid input reports a JSON error and nonzero status', async () => {
  const result = await cli(['create', '--preset', 'unknown']);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.equal(JSON.parse(result.stderr).ok, false);
  const flag = await cli(['catalog', '--typo', '1']);
  assert.equal(flag.code, 1);
  assert.match(JSON.parse(flag.stderr).error.message, /Unknown flag/);
  const ignored = await cli(['optimize', 'unused.json', '--spec', 'unused.json', '--rays', '20']);
  assert.equal(ignored.code, 1);
  assert.match(JSON.parse(ignored.stderr).error.message, /not supported/);
});

test('CLI decodes Unicode ZMX prescriptions and preserves source encoding', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'owb-unicode-'));
  try {
    const file = join(dir, 'unicode.zmx'),
      zmx = exportDesign(createDesign({preset: 'singlet'}), 'zmx');
    await writeFile(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(zmx, 'utf16le')]));
    const result = await cli(['import', file]);
    assert.equal(result.code, 0, result.stderr);
    const imported = JSON.parse(result.stdout);
    assert.equal(imported.source.encoding, 'utf-16le');
    assert.equal(imported.source.bom, true);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('MCP negotiation, compact handles, immutable edits, export and release', async () => {
  const wb = new Workbench(),
    session = new McpSession(wb);
  const rpc = (id, method, params) => session.handle({jsonrpc: '2.0', id, method, params});
  try {
    assert.equal((await rpc(0, 'tools/list')).error.code, -32002);
    const init = await rpc(1, 'initialize', {protocolVersion: '2025-06-18'});
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(await session.handle({jsonrpc: '2.0', method: 'notifications/initialized'}), null);
    assert.deepEqual((await rpc(2, 'tools/list')).result.tools.map(t => t.name).sort(), [
      'owb_catalog',
      'owb_component',
      'owb_create',
      'owb_describe',
      'owb_diffraction',
      'owb_edit',
      'owb_evaluate',
      'owb_export',
      'owb_geometry',
      'owb_glass',
      'owb_guide',
      'owb_import',
      'owb_insert',
      'owb_inspect',
      'owb_layout',
      'owb_library',
      'owb_list',
      'owb_load',
      'owb_material',
      'owb_mtf',
      'owb_optimize',
      'owb_raman',
      'owb_release',
      'owb_replace',
      'owb_report',
      'owb_status',
      'owb_sweep',
      'owb_tolerance',
      'owb_trace',
      'owb_transmission',
      'owb_validate',
      'owb_verify',
      'owb_wavefront',
    ]);
    const created = await session.call('owb_create', {preset: 'singlet'});
    assert.equal(created.designId, 'design_1');
    assert.ok(!created.design);
    const changed = await session.call('owb_edit', {
      designId: created.designId,
      edits: [{target: 'surface', id: 's2', thickness: 40}],
    });
    assert.notEqual(changed.designId, created.designId);
    const original = JSON.parse((await session.call('owb_export', {designId: created.designId})).text);
    const edited = JSON.parse((await session.call('owb_export', {designId: changed.designId})).text);
    assert.equal(original.surfaces[2].thickness, 46.6333);
    assert.equal(edited.surfaces[2].thickness, 40);
    const error = await rpc(3, 'tools/call', {name: 'owb_trace', arguments: {designId: 'missing'}});
    assert.equal(error.result.isError, true);
    await assert.rejects(
      () => session.call('owb_trace', {designId: created.designId, full: 'false'}),
      /boolean/,
    );
    await session.call('owb_release', {designId: created.designId});
    await assert.rejects(
      () => session.call('owb_describe', {designId: created.designId}),
      /Unknown designId/,
    );
  } finally {
    await wb.close();
  }
});

test('MCP stdout is exclusively JSON-RPC including parse errors', async () => {
  const stream = await cli(
    ['mcp'],
    [
      JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18'}}),
      JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'}),
      'invalid JSON',
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {name: 'owb_create', arguments: {preset: 'empty'}},
      }),
    ].join('\n') + '\n',
  );
  assert.equal(stream.code, 0, stream.stderr);
  const rows = stream.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 3);
  assert.equal(rows[1].error.code, -32700);
  assert.equal(rows[2].result.isError, false);
});
