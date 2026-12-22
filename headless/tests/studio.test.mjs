// Studio server: static files, the session token and Host checks, design
// handles (designs stay on the server), component handles inside edits, and
// the operations the panels call.
import test from 'node:test';
delete process.env.OWB_CATALOG_DIR;
import assert from 'node:assert/strict';
import {request} from 'node:http';
import {Workbench} from '../headless/api.mjs';
import {startStudio} from '../headless/studio/server.mjs';
import {PARTS, vendorZmx} from './helpers/vendor-zmx.mjs';

function http(port, path, {method = 'GET', headers = {}, body} = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      {host: '127.0.0.1', port, path, method, headers: {host: `127.0.0.1:${port}`, ...headers}},
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('the studio serves its page with a session token and guards the API', async () => {
  const wb = new Workbench(),
    studio = await startStudio(wb);
  try {
    const page = await http(studio.port, '/');
    assert.equal(page.status, 200);
    const token = page.text.match(/name="studio-token" content="([0-9a-f]{48})"/)?.[1];
    assert.ok(token, 'token in the page');
    assert.match(page.headers['content-security-policy'], /default-src 'self'/);
    assert.equal((await http(studio.port, '/js/main.js')).status, 200);
    assert.equal(
      (await http(studio.port, '/js/panels/editor.js')).headers['content-type'],
      'text/javascript; charset=utf-8',
    );
    assert.equal((await http(studio.port, '/../../package.json')).status, 404);
    assert.equal((await http(studio.port, '/%2e%2e/%2e%2e/package.json')).status, 404);
    const call = (operation, args, extra = {}) =>
      http(studio.port, '/api/run', {
        method: 'POST',
        headers: {'content-type': 'application/json', 'x-studio-token': token, ...extra},
        body: JSON.stringify({operation, args}),
      }).then(r => ({...r, json: JSON.parse(r.text)}));
    assert.equal((await http(studio.port, '/api/run', {method: 'POST', body: '{}'})).status, 403); // no token
    assert.equal((await call('catalog', {}, {'x-studio-token': 'wrong'})).status, 403);
    assert.equal((await http(studio.port, '/', {headers: {host: 'evil.example:80'}})).status, 403); // DNS rebinding

    // Designs become handles; edits refer to them; results carry descriptions, not designs.
    const created = (await call('create', {preset: 'nsc-singlet'})).json;
    assert.equal(created.ok, true);
    assert.match(created.result.designId, /^d\d+$/);
    assert.equal(created.result.description.mode, 'NSC');
    const part = (
      await call('component', {text: vendorZmx(PARTS['SYN-PCX-50.zmx']), filename: 'SYN-PCX-50.zmx'})
    ).json.result;
    assert.match(part.component.designId, /^d\d+$/);
    const placed = (
      await call('edit', {
        designId: created.result.designId,
        edits: [
          {
            target: 'component',
            op: 'add',
            componentId: part.component.designId,
            position: [0, 0, 30, 0, 0, 0],
            mount: {outerDiameter: 30, bore: 22, length: 8, offset: -1},
          },
        ],
      })
    ).json.result;
    assert.deepEqual(
      placed.description.mounts.map(m => m.frame),
      [4],
    );
    const picture = (await call('layout', {designId: placed.designId, rays: false})).json.result;
    assert.match(picture.svg, /^<svg/);
    const csv = (await call('export', {designId: placed.designId, format: 'placements'})).json.result;
    assert.match(csv.text, /^kind,id,name/);
    const failed = (await call('trace', {designId: 'd999'})).json;
    assert.equal(failed.ok, false);
    assert.equal(failed.error.code, 'UNKNOWN_HANDLE');
    // The page gives back the handles it no longer refers to; unknown ones are skipped.
    const released = (await call('release', {designIds: [placed.designId, 'd999']})).json;
    assert.deepEqual(released.result, {released: 1});
    const gone = (await call('export', {designId: placed.designId, format: 'native'})).json;
    assert.equal(gone.error.code, 'UNKNOWN_HANDLE');
    assert.equal((await call('release', {})).json.error.code, 'INVALID_REQUEST');
    const invalid = (
      await call('edit', {
        designId: created.result.designId,
        edits: [{target: 'object', id: 99, position: [0, 0, 0, 0, 0, 0]}],
      })
    ).json;
    assert.equal(invalid.ok, false);
    assert.match(invalid.error.message, /No object has ID 99/);
  } finally {
    await studio.close();
    await wb.close();
  }
});
