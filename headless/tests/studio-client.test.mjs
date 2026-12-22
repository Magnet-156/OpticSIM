// Browser-side ordering is independent of the server WebSocket queue.
// Control exactly when a frame is acknowledged, without starting an engine.
import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';

let socket;
class Socket extends EventTarget {
  static OPEN = 1;
  readyState = Socket.OPEN;
  requests = [];
  constructor() {
    super();
    socket = this;
  }
  send(data) {
    this.requests.push(JSON.parse(data));
  }
  reply(result = {}) {
    const {seq} = this.requests.at(-1);
    const data = JSON.stringify({type: 'frame', seq, ok: true, frame: {mode: 'SEQ'}, ...result});
    this.dispatchEvent(new MessageEvent('message', {data}));
  }
}
globalThis.window = globalThis;
globalThis.document = {querySelector: () => null};
globalThis.location = {protocol: 'http:', host: '127.0.0.1'};
globalThis.WebSocket = Socket;

const {setDesign, state, change, undo, edit} = await import('../headless/studio/public/js/store.js');
const {requestLiveFrame, setLiveOptions, getLastLiveFrame, onLiveFrame, onLiveError} =
  await import('../headless/studio/public/js/live-client.js');
const handle = (designId, x = 0) => ({designId, description: {mode: 'SEQ', x}});
const commit = edits => requestLiveFrame({edits, commit: true});

test('slider changes are applied in order before a queued save or undo', async () => {
  setDesign(handle('a'), {opened: true});
  const first = commit([{x: 1}]);
  const second = commit(before => [{x: before.x + 1}]);
  const saved = change(() => state.designId);
  const back = change(undo);
  await tick();
  assert.equal(socket.requests.at(-1).designId, 'a');
  socket.reply({committed: handle('b', 1)});
  await first;
  await tick();
  assert.equal(socket.requests.at(-1).designId, 'b');
  assert.deepEqual(socket.requests.at(-1).edits, [{x: 2}]);
  socket.reply({committed: handle('c', 2)});
  await second;
  assert.equal(await saved, 'c');
  await back;
  assert.equal(state.designId, 'b');
});

test('old sampling and failed previews cannot be reused under new controls', async () => {
  const received = [],
    errors = [];
  const offFrame = onLiveFrame((frame, meta) => received.push(meta.options.seqRings));
  const offError = onLiveError(error => errors.push(error.message));
  setDesign(handle('d'), {opened: true});
  const older = requestLiveFrame();
  setLiveOptions({seqRings: 9});
  assert.equal(getLastLiveFrame(), null);
  const newer = requestLiveFrame();
  socket.reply();
  await older;
  assert.deepEqual(received, []);
  socket.reply();
  await newer;
  assert.deepEqual(received, [9]);
  assert.ok(getLastLiveFrame());
  const failed = requestLiveFrame();
  socket.reply({ok: false, error: {message: 'failed preview'}});
  await failed;
  assert.equal(getLastLiveFrame(), null);
  const obsolete = requestLiveFrame();
  setDesign(handle('e'), {opened: true});
  socket.reply({ok: false, error: {message: 'obsolete'}});
  await obsolete;
  assert.deepEqual(errors, ['failed preview']);
  offFrame();
  offError();
});

test('a disconnect during a live commit retries once before the next cell edit', async t => {
  setDesign(handle('f'), {opened: true});
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    const {args} = JSON.parse(init.body);
    calls.push(args);
    const result = handle(calls.length === 1 ? 'g' : 'h');
    return {json: async () => ({ok: true, ms: 1, result})};
  });
  const drag = commit([{x: 3}]);
  const cell = edit([{y: 4}]);
  await tick();
  socket.readyState = 3;
  socket.dispatchEvent(new Event('close'));
  assert.ok((await drag).ok);
  await cell;
  assert.deepEqual(calls, [
    {designId: 'f', edits: [{x: 3}]},
    {designId: 'g', edits: [{y: 4}]},
  ]);
  assert.equal(state.designId, 'h');
});
