import test from 'node:test';
import assert from 'node:assert/strict';
import {Workbench, executeEnvelope} from '../headless/api.mjs';
import {createDesign, patchDesign} from '../headless/design.mjs';
import {ERROR_CODES} from '../headless/errors.mjs';
import {mkdtemp, readdir, rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const code = async promise => {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    assert.ok(Object.hasOwn(ERROR_CODES, error.code), `unregistered code ${error.code}`);
    return error.code;
  }
};

test('requests fail with stable, documented error codes and details', async () => {
  const wb = new Workbench();
  try {
    const seq = createDesign({preset: 'singlet'}),
      nsc = createDesign();
    assert.equal(await code(wb.execute({operation: 'bogus'})), 'INVALID_REQUEST');
    assert.equal(await code(wb.execute({operation: 'trace', design: seq, unknown: 1})), 'INVALID_REQUEST');
    assert.equal(await code(wb.execute({operation: 'trace'})), 'INVALID_REQUEST');
    assert.equal(await code(wb.execute({operation: 'trace', design: {format: 'nope'}})), 'INVALID_DESIGN');
    assert.equal(
      await code(
        wb.execute({
          operation: 'edit',
          design: seq,
          edits: [{target: 'surface', id: 'missing', thickness: 1}],
        }),
      ),
      'INVALID_EDIT',
    );
    assert.equal(
      await code(wb.execute({operation: 'export', design: seq, format: 'step'})),
      'INVALID_FORMAT',
    );
    const options = await executeEnvelope(wb, {id: 7, operation: 'trace', design: seq, options: {rays: 5}});
    assert.equal(options.id, 7);
    assert.equal(options.ok, false);
    assert.equal(options.error.code, 'INVALID_OPTIONS');
    assert.deepEqual(options.error.details.supported, ['rings', 'field', 'seed']);
    assert.equal(options.error.retryable, false);
    const audit = await code(
      wb.execute({
        operation: 'trace',
        design: patchDesign(nsc, [{target: 'object', id: 2, material: 'NO_SUCH_GLASS'}]),
        options: {rays: 100},
      }),
    );
    assert.equal(audit, 'PHYSICS_AUDIT_FAILED');
    await assert.rejects(
      wb.execute({
        operation: 'trace',
        design: patchDesign(nsc, [{target: 'object', id: 2, material: 'NO_SUCH_GLASS'}]),
        options: {rays: 100},
      }),
      e => e.details.issues[0].object === 2 && /NO_SUCH_GLASS/.test(e.details.issues[0].message),
    );
    assert.equal(
      await code(
        wb.execute({
          operation: 'trace',
          design: patchDesign(seq, [{target: 'surface', id: 's1', material: 'NO_SUCH_GLASS'}]),
        }),
      ),
      'PHYSICS_REJECTED',
    );
    assert.equal(
      await code(
        wb.execute({
          operation: 'optimize',
          design: seq,
          variables: [{target: 'surface', id: 's2', property: 'thickness', min: 0, max: 1}],
        }),
      ),
      'INVALID_SEARCH',
    );
    assert.equal(
      await code(
        wb.execute({
          operation: 'geometry',
          design: createDesign({preset: 'mirror'}),
          constraints: {minEdgeThickness: 1},
        }),
      ),
      'CONSTRAINT_UNSUPPORTED',
    );
    // A rejected request never poisons the session.
    assert.ok(
      (await wb.execute({operation: 'trace', design: nsc, options: {rays: 1000}})).detectors[0].hits > 0,
    );
  } finally {
    await wb.close();
  }
});

test('a crashed Python runtime is reported as retryable and restarted on the next request', async () => {
  const wb = new Workbench({backend: 'reference'});
  try {
    const design = createDesign({preset: 'singlet'});
    const before = await wb.execute({operation: 'trace', design, options: {rings: 6}});
    wb.engine.process.kill('SIGKILL');
    await new Promise(resolve => setTimeout(resolve, 200));
    const after = await wb.execute({operation: 'trace', design, options: {rings: 6}});
    assert.deepEqual(after.metrics, before.metrics);
    // Crash while a request is running: that request fails, the next succeeds.
    const pending = wb.execute({operation: 'trace', design, options: {rings: 100}});
    // Kill the process as soon as the request is in it: a fixed delay races
    // a trace that takes about as long as the delay.
    const killer = setInterval(() => {
      if (wb.engine.runtimes[0].pending.size) {
        clearInterval(killer);
        wb.engine.process?.kill('SIGKILL');
      }
    }, 1);
    try {
      await assert.rejects(pending, e => e.code === 'ENGINE_CRASHED' && e.retryable === true);
    } finally {
      clearInterval(killer);
    }
    assert.deepEqual(
      (await wb.execute({operation: 'trace', design, options: {rings: 6}})).metrics,
      before.metrics,
    );
    const status = wb.status();
    assert.equal(status.counters.pythonStarts, 3);
    assert.ok(status.counters.restarts >= 2);
  } finally {
    await wb.close();
  }
});

test('timeoutMs stops a long calculation, reports TIMEOUT and the next request runs normally', async () => {
  const wb = new Workbench();
  try {
    const design = createDesign();
    await wb.warmup();
    await assert.rejects(
      wb.execute({operation: 'trace', design, options: {rays: 1000000, maxDepth: 1000}, timeoutMs: 5}),
      e => e.code === 'TIMEOUT' && e.retryable,
    );
    const result = await wb.execute({operation: 'trace', design, options: {rays: 2000, seed: 1}});
    assert.equal(result.metrics.launched, 2000);
    assert.equal(wb.status().counters.timeouts, 1);
  } finally {
    await wb.close();
  }
});

test('a missing interpreter is ENGINE_UNAVAILABLE with a hint; structural operations still work', async () => {
  const wb = new Workbench({python: '/nonexistent/owb-python', backend: 'reference'});
  try {
    const design = createDesign({preset: 'singlet'});
    await assert.rejects(
      wb.execute({operation: 'trace', design}),
      e => e.code === 'ENGINE_UNAVAILABLE' && /OWB_PYTHON/.test(e.hint) && e.retryable === false,
    );
    assert.equal((await wb.execute({operation: 'describe', design})).mode, 'SEQ');
    assert.equal((await wb.execute({operation: 'geometry', design})).supported, true);
  } finally {
    await wb.close();
  }
});

test('a runtime folder emptied by a temp-folder cleaner is replaced on the next start', async () => {
  // macOS removes files it considers old from the temp folder and leaves the directories behind.
  const cache = await mkdtemp(join(tmpdir(), 'owb-cache-')),
    saved = process.env.OWB_CACHE_DIR;
  process.env.OWB_CACHE_DIR = cache;
  const design = createDesign({preset: 'singlet'});
  try {
    let wb = new Workbench({backend: 'reference'});
    try {
      await wb.execute({operation: 'trace', design});
    } finally {
      await wb.close();
    }
    const runtime = (await readdir(cache)).find(name => name.startsWith('runtime-'));
    assert.ok(runtime, 'runtime folder extracted');
    const files = (await readdir(join(cache, runtime), {recursive: true, withFileTypes: true})).filter(e =>
      e.isFile(),
    );
    assert.ok(files.length > 10);
    for (const f of files) await rm(join(f.parentPath, f.name));
    wb = new Workbench({backend: 'reference'});
    try {
      assert.ok((await wb.execute({operation: 'trace', design})).metrics);
    } finally {
      await wb.close();
    }
    assert.ok(existsSync(join(cache, runtime, '.complete')), 'runtime extracted again');
    assert.deepEqual(
      (await readdir(cache)).filter(name => !['matplotlib', runtime].includes(name)),
      [],
      'no staging or stale folders left',
    );
  } finally {
    if (saved === undefined) delete process.env.OWB_CACHE_DIR;
    else process.env.OWB_CACHE_DIR = saved;
    await rm(cache, {recursive: true, force: true});
  }
});

test('schema and catalog describe every operation and error code', async () => {
  const wb = new Workbench();
  try {
    const schema = await wb.execute({operation: 'schema'});
    for (const name of ['trace', 'evaluate', 'optimize', 'verify', 'geometry', 'material'])
      assert.ok(schema.operations[name].input.properties, name);
    assert.deepEqual((await wb.execute({operation: 'schema', name: 'trace'})).input.required, ['design']);
    const catalog = await wb.execute({operation: 'catalog'});
    assert.deepEqual(Object.keys(catalog.errorCodes).sort(), Object.keys(ERROR_CODES).sort());
    assert.equal(catalog.provenance.sourceSiteVersion, 48);
    assert.equal(catalog.provenance.liveSiteUpdated, false);
  } finally {
    await wb.close();
  }
});
