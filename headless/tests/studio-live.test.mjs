// Live WebSocket transport, RFC 6455 framing, auth/Host guards, binary frame
// packing, latest-wins coalescing, ephemeral drag preview vs commit, and
// real-time SEQ/NSC WebSocket round-trip throughput tests.
import test from 'node:test';
delete process.env.OWB_CATALOG_DIR;
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {request as httpRequest} from 'node:http';
import {connect as tcpConnect} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';
import {Workbench} from '../headless/api.mjs';
import {createDesign, describeDesign, patchDesign} from '../headless/design.mjs';
import {
  OPCODE,
  decodeLiveFrame,
  encodeLiveFrame,
  wsAcceptKey,
} from '../headless/studio/live-protocol.mjs';
import {startStudio} from '../headless/studio/server.mjs';

function httpGet(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {host: '127.0.0.1', port, path, method: 'GET', headers: {host: `127.0.0.1:${port}`, ...headers}},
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
    req.end();
  });
}

async function fetchStudioToken(port) {
  const page = await httpGet(port, '/');
  assert.equal(page.status, 200);
  const token = page.text.match(/name="studio-token" content="([0-9a-f]{48})"/)?.[1];
  assert.ok(token, 'studio token embedded in index.html');
  return {token, headers: page.headers};
}

/** Build a masked RFC 6455 client-to-server frame (optionally unmasked or with forced 126/127 length). */
function buildClientFrame(
  opcode,
  payload = Buffer.alloc(0),
  {fin = true, masked = true, forceLenCode = null} = {},
) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = data.byteLength;
  const maskBit = masked ? 0x80 : 0x00;
  let hdr;
  if (forceLenCode === 127 || (!forceLenCode && len >= 65536)) {
    hdr = Buffer.allocUnsafe(10);
    hdr[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    hdr[1] = maskBit | 127;
    hdr.writeBigUInt64BE(BigInt(len), 2);
  } else if (forceLenCode === 126 || (!forceLenCode && len >= 126)) {
    hdr = Buffer.allocUnsafe(4);
    hdr[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    hdr[1] = maskBit | 126;
    hdr.writeUInt16BE(len, 2);
  } else {
    hdr = Buffer.allocUnsafe(2);
    hdr[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    hdr[1] = maskBit | len;
  }
  if (!masked) return Buffer.concat([hdr, data]);
  const mask = randomBytes(4);
  const out = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) out[i] = data[i] ^ mask[i & 3];
  return Buffer.concat([hdr, mask, out]);
}

/** Raw TCP HTTP Upgrade probe for testing exact HTTP status codes and RFC 6455 frames. */
function rawUpgrade(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString('base64');
    const hdrs = {
      Host: `127.0.0.1:${port}`,
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Key': key,
      'Sec-WebSocket-Version': '13',
      ...headers,
    };
    const socket = tcpConnect({host: '127.0.0.1', port}, () => {
      socket.setNoDelay(true);
      const lines = [`GET ${path} HTTP/1.1`];
      for (const [k, v] of Object.entries(hdrs)) {
        if (v !== undefined) lines.push(`${k}: ${v}`);
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    let raw = Buffer.alloc(0);
    const onData = chunk => {
      raw = Buffer.concat([raw, chunk]);
      const idx = raw.indexOf('\r\n\r\n');
      if (idx === -1) return;
      socket.off('data', onData);
      const headText = raw.subarray(0, idx).toString('ascii');
      const rest = raw.subarray(idx + 4);
      const [statusLine, ...headerLines] = headText.split('\r\n');
      const status = Number(statusLine.split(' ')[1]);
      const respHeaders = {};
      for (const line of headerLines) {
        const colon = line.indexOf(':');
        if (colon > 0) {
          respHeaders[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
        }
      }
      resolve({status, headers: respHeaders, socket, rest, key});
    };
    socket.on('data', onData);
    socket.on('error', reject);
  });
}

/** Minimal server-to-client frame reader over a raw TCP socket for protocol verification. */
function createRawFrameReader(socket, initial = Buffer.alloc(0)) {
  let buf = initial;
  const frames = [];
  const waiters = [];

  const pump = () => {
    while (buf.byteLength >= 2) {
      const b0 = buf[0],
        b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let pos = 2;
      if (len === 126) {
        if (buf.byteLength < pos + 2) break;
        len = buf.readUInt16BE(pos);
        pos += 2;
      } else if (len === 127) {
        if (buf.byteLength < pos + 8) break;
        len = Number(buf.readBigUInt64BE(pos));
        pos += 8;
      }
      if (buf.byteLength < pos + len) break;
      const payload = Buffer.from(buf.subarray(pos, pos + len));
      buf = buf.subarray(pos + len);
      const frame = {fin, opcode, masked, payload};
      if (waiters.length > 0) waiters.shift()(frame);
      else frames.push(frame);
    }
  };

  socket.on('data', chunk => {
    buf = buf.byteLength ? Buffer.concat([buf, chunk]) : chunk;
    pump();
  });
  pump();

  return {
    next(timeoutMs = 3000) {
      if (frames.length > 0) return Promise.resolve(frames.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const i = waiters.indexOf(onFrame);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error('Timed out waiting for WebSocket frame'));
        }, timeoutMs);
        timer.unref();
        const onFrame = frame => {
          clearTimeout(timer);
          resolve(frame);
        };
        waiters.push(onFrame);
      });
    },
  };
}

/** Connect using Node's native WebSocket client with a clean message queue. */
async function connectWs(port, token) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/live?token=${encodeURIComponent(token)}`);
  ws.binaryType = 'arraybuffer';
  const messages = [];
  const waiters = [];

  ws.addEventListener('message', event => {
    const item =
      typeof event.data === 'string'
        ? {binary: false, json: JSON.parse(event.data), raw: event.data}
        : {binary: true, decoded: decodeLiveFrame(event.data), raw: event.data};
    if (waiters.length > 0) waiters.shift()(item);
    else messages.push(item);
  });

  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, {once: true});
    ws.addEventListener('error', () => reject(new Error('WebSocket connection error')), {once: true});
  });

  return {
    ws,
    send(obj) {
      ws.send(JSON.stringify(obj));
    },
    next(timeoutMs = 5000) {
      if (messages.length > 0) return Promise.resolve(messages.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const i = waiters.indexOf(onMsg);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error('Timed out waiting for WebSocket message'));
        }, timeoutMs);
        timer.unref();
        const onMsg = msg => {
          clearTimeout(timer);
          resolve(msg);
        };
        waiters.push(onMsg);
      });
    },
    close() {
      return new Promise(resolve => {
        if (ws.readyState === WebSocket.CLOSED) return resolve();
        ws.addEventListener('close', () => resolve(), {once: true});
        ws.close();
      });
    },
  };
}

/** Lightweight mock Workbench for deterministic protocol, coalescing, and session tests. */
function makeMockWorkbench({delayMs = 0, onLiveFrame} = {}) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    async execute(req) {
      if (req.operation === 'create') return createDesign({preset: req.preset ?? 'nsc-singlet'});
      if (req.operation === 'edit') return patchDesign(req.design, req.edits);
      throw new Error(`Unsupported mock op: ${req.operation}`);
    },
    async liveFrame(design, options = {}) {
      calls++;
      if (delayMs > 0) await sleep(delayMs);
      if (onLiveFrame) return await onLiveFrame(design, options, calls);
      const lensZ = design.objects
        ? describeDesign(design).objects[1].position[2]
        : (design.surfaces?.[2]?.thickness ?? 0);
      const coords = new Float32Array([0, 0, 0, 0, 1, lensZ, 0, 0, lensZ + 20]);
      const offsets = new Uint32Array([0, 3]);
      const wavelengths = new Float32Array([0.55]);
      const grid = new Float32Array([0.1, 0.2, 0.3, 0.4]);
      return {
        mode: design.objects ? 'NSC' : 'SEQ',
        ms: 0.42,
        preparation: 'translation-patch',
        bounds: [0, 100, -15, 15],
        elements: [{id: 'lens', kind: 'lens', label: 'Lens', draggable: true, position: [0, 0, lensZ], polylines: []}],
        rays: {count: 1, coords, offsets, wavelengths},
        metrics: {lensZ, launched: 100, detectorPower: 0.95},
        spots: {
          count: 2,
          rms: 0.012,
          geometricRadius: 0.025,
          centroid: [0, 0],
          coords: new Float32Array([0.01, -0.01, -0.01, 0.01]),
          offsets: new Uint32Array([0, 2]),
          wavelengths: new Float32Array([0.55]),
        },
        detectors: [
          {
            object: 3,
            name: 'Detector',
            nx: 2,
            ny: 2,
            width: 10,
            height: 10,
            hits: 95,
            power: 0.95,
            rmsRadius: 0.2,
            centroid: [0, 0],
            peakIrradiance: 0.4,
            grid,
          },
        ],
        warnings: [],
      };
    },
  };
}

test('encodeLiveFrame / decodeLiveFrame packs 4-byte aligned zero-copy binary frames', () => {
  const input = {
    seq: 17,
    serverMs: 1.35,
    engineMs: 0.85,
    committed: {designId: 'd2', description: {mode: 'NSC', name: 'Test'}},
    frame: {
      mode: 'NSC',
      ms: 0.85,
      preparation: 'translation-patch',
      bounds: [-5, 120, -20, 20],
      elements: [{id: 'obj-2', kind: 'lens', label: 'Lens', draggable: true, position: [0, 0, 25], polylines: []}],
      rays: {
        count: 2,
        coords: new Float32Array([0, 0, 0, 0, 2, 25, 0, 0, 50, 0, -2, 25]),
        offsets: new Uint32Array([0, 2, 4]),
        wavelengths: new Float32Array([0.486, 0.656]),
      },
      spots: {
        count: 2,
        rms: 0.004,
        geometricRadius: 0.008,
        centroid: [0.001, -0.001],
        coords: new Float32Array([0.002, 0.003, -0.002, -0.003]),
        offsets: new Uint32Array([0, 2]),
        wavelengths: new Float32Array([0.587]),
      },
      detectors: [
        {
          object: 3,
          name: 'Det',
          nx: 2,
          ny: 2,
          width: 10,
          height: 10,
          hits: 100,
          power: 1.0,
          rmsRadius: 0.5,
          centroid: [0, 0],
          peakIrradiance: 1.2,
          grid: new Float32Array([0.25, 0.5, 0.75, 1.0]),
        },
      ],
      metrics: {launched: 100},
      warnings: [],
    },
  };

  const buf = encodeLiveFrame(input);
  assert.ok(Buffer.isBuffer(buf));

  // Verify wire layout directly: uint32 LE headerLen, UTF-8 JSON header, 4-byte aligned payload.
  const headerLen = buf.readUInt32LE(0);
  const rawHeader = JSON.parse(buf.subarray(4, 4 + headerLen).toString('utf8'));
  const payloadStart = (4 + headerLen + 3) & ~3;
  assert.equal(payloadStart % 4, 0, 'payloadStart is 4-byte aligned');
  assert.equal(rawHeader.type, 'frame');
  assert.equal(rawHeader.seq, 17);
  assert.equal(rawHeader.ok, true);
  assert.deepEqual(rawHeader.frame.rays.coordsBuf, [0, 48]);
  assert.deepEqual(rawHeader.frame.rays.offsetsBuf, [48, 12]);
  assert.deepEqual(rawHeader.frame.rays.wlBuf, [60, 8]);
  assert.ok(Array.isArray(rawHeader.frame.spots.coordsBuf));
  assert.ok(Array.isArray(rawHeader.frame.detectors[0].gridBuf));

  // Decode from an exact ArrayBuffer (browser zero-copy path) AND an unaligned Uint8Array view.
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const decoded = decodeLiveFrame(ab);
  assert.equal(decoded.seq, 17);
  assert.equal(decoded.ok, true);
  assert.equal(decoded.serverMs, 1.35);
  assert.equal(decoded.engineMs, 0.85);
  assert.deepEqual(decoded.committed, input.committed);
  assert.ok(decoded.frame.rays.coords instanceof Float32Array);
  assert.ok(decoded.frame.rays.offsets instanceof Uint32Array);
  assert.ok(decoded.frame.rays.wavelengths instanceof Float32Array);
  assert.deepEqual([...decoded.frame.rays.coords], [...input.frame.rays.coords]);
  assert.deepEqual([...decoded.frame.rays.offsets], [...input.frame.rays.offsets]);
  assert.deepEqual([...decoded.frame.rays.wavelengths], [...input.frame.rays.wavelengths]);
  assert.deepEqual([...decoded.frame.spots.coords], [...input.frame.spots.coords]);
  assert.deepEqual([...decoded.frame.detectors[0].grid], [...input.frame.detectors[0].grid]);
  assert.equal(decoded.frame.rays.coords.buffer, ab, 'zero-copy ArrayBuffer view in browser');

  // Unaligned slice (byteOffset = 1) must still decode without throwing RangeError.
  const shifted = Buffer.allocUnsafe(buf.byteLength + 1);
  buf.copy(shifted, 1);
  const decodedShifted = decodeLiveFrame(shifted.subarray(1));
  assert.deepEqual([...decodedShifted.frame.detectors[0].grid], [...input.frame.detectors[0].grid]);

  // Empty arrays and missing optional sections encode/decode cleanly.
  const minimal = encodeLiveFrame({
    seq: 1,
    frame: {
      mode: 'SEQ',
      rays: {count: 0, coords: new Float32Array(0), offsets: new Uint32Array(0), wavelengths: new Float32Array(0)},
      elements: [],
      metrics: {},
      warnings: [],
    },
  });
  const decMinimal = decodeLiveFrame(minimal);
  assert.equal(decMinimal.frame.rays.coords.length, 0);
  assert.equal(decMinimal.frame.spots, undefined);
  assert.equal(decMinimal.frame.detectors, undefined);
});

test('WebSocket upgrade enforces Host, Origin, path, studio token, CSP, and clean close()', async () => {
  const studio = await startStudio(makeMockWorkbench());
  try {
    const {token, headers} = await fetchStudioToken(studio.port);
    assert.match(headers['content-security-policy'], /connect-src 'self' ws:/);
    assert.equal((await httpGet(studio.port, '/favicon.ico')).status, 204);

    // Missing token -> 403
    const noToken = await rawUpgrade(studio.port, '/api/live');
    assert.equal(noToken.status, 403);
    noToken.socket.destroy();

    // Wrong token -> 403
    const badToken = await rawUpgrade(studio.port, '/api/live?token=deadbeef');
    assert.equal(badToken.status, 403);
    badToken.socket.destroy();

    // DNS rebinding Host -> 403
    const badHost = await rawUpgrade(studio.port, `/api/live?token=${token}`, {Host: 'evil.example:80'});
    assert.equal(badHost.status, 403);
    badHost.socket.destroy();

    // Cross-origin Origin -> 403
    const badOrigin = await rawUpgrade(studio.port, `/api/live?token=${token}`, {
      Origin: 'https://evil.example',
    });
    assert.equal(badOrigin.status, 403);
    badOrigin.socket.destroy();

    // Wrong path -> 404
    const badPath = await rawUpgrade(studio.port, `/api/unknown?token=${token}`);
    assert.equal(badPath.status, 404);
    badPath.socket.destroy();

    // Bad Sec-WebSocket-Version -> 400
    const badVer = await rawUpgrade(studio.port, `/api/live?token=${token}`, {'Sec-WebSocket-Version': '8'});
    assert.equal(badVer.status, 400);
    badVer.socket.destroy();

    // Valid loopback upgrade with localhost Host + Origin -> 101 + RFC 6455 Sec-WebSocket-Accept
    const ok = await rawUpgrade(studio.port, `/api/live?token=${token}`, {
      Host: `localhost:${studio.port}`,
      Origin: `http://localhost:${studio.port}`,
    });
    assert.equal(ok.status, 101);
    assert.equal(ok.headers.upgrade.toLowerCase(), 'websocket');
    assert.equal(ok.headers['sec-websocket-accept'], wsAcceptKey(ok.key));

    // Keep the socket open while closing the studio server: close() must not hang!
    const t0 = performance.now();
    await studio.close();
    const closeMs = performance.now() - t0;
    assert.ok(closeMs < 1000, `studio.close() should finish promptly with open WS, took ${closeMs.toFixed(1)} ms`);
    ok.socket.destroy();
  } finally {
    await studio.close();
  }
});

test('RFC 6455 parser handles fragmentation, interleaved ping/pong, extended lengths 126/127, and unmasked rejection', async () => {
  const studio = await startStudio(makeMockWorkbench());
  try {
    const {token} = await fetchStudioToken(studio.port);
    const created = await studio.session.run('create', {preset: 'nsc-singlet'});

    const up = await rawUpgrade(studio.port, `/api/live?token=${token}`);
    assert.equal(up.status, 101);
    const reader = createRawFrameReader(up.socket, up.rest);

    // 1. Fragmented text message across 2 frames with an interleaved PING in the middle,
    //    sent byte-by-byte / small TCP chunks to verify multi-packet reassembly.
    const msgJson = JSON.stringify({type: 'frame', seq: 7, designId: created.designId});
    const part1 = buildClientFrame(OPCODE.TEXT, msgJson.slice(0, 12), {fin: false});
    const ping = buildClientFrame(OPCODE.PING, Buffer.from('hb-123'), {fin: true});
    const part2 = buildClientFrame(OPCODE.CONTINUATION, msgJson.slice(12), {fin: true});
    const combined = Buffer.concat([part1, ping, part2]);
    // Drip in small TCP chunks
    for (let i = 0; i < combined.length; i += 5) {
      up.socket.write(combined.subarray(i, i + 5));
      await sleep(1);
    }

    const pongFrame = await reader.next();
    assert.equal(pongFrame.opcode, OPCODE.PONG);
    assert.equal(pongFrame.masked, false, 'server frames must be unmasked');
    assert.equal(pongFrame.payload.toString('utf8'), 'hb-123');

    const replyFrame = await reader.next();
    assert.equal(replyFrame.opcode, OPCODE.BINARY);
    assert.equal(replyFrame.masked, false);
    const decoded = decodeLiveFrame(replyFrame.payload);
    assert.equal(decoded.seq, 7);
    assert.equal(decoded.ok, true);

    // 2. Extended length 126 (>= 126 bytes payload) and 127 (64-bit length encoding).
    const padStr = 'x'.repeat(200);
    const msg126 = JSON.stringify({type: 'ping', seq: 126, pad: padStr});
    up.socket.write(buildClientFrame(OPCODE.TEXT, msg126, {forceLenCode: 126}));
    const r126 = await reader.next();
    assert.equal(r126.opcode, OPCODE.TEXT);
    assert.deepEqual(JSON.parse(r126.payload.toString('utf8')), {type: 'pong', seq: 126});

    const msg127 = JSON.stringify({type: 'ping', seq: 127, pad: 'y'.repeat(70_000)});
    up.socket.write(buildClientFrame(OPCODE.TEXT, msg127, {forceLenCode: 127}));
    const r127 = await reader.next();
    assert.equal(r127.opcode, OPCODE.TEXT);
    assert.deepEqual(JSON.parse(r127.payload.toString('utf8')), {type: 'pong', seq: 127});

    // 3. Unmasked client frame -> protocol error close 1002.
    up.socket.write(buildClientFrame(OPCODE.TEXT, '{"type":"ping"}', {masked: false}));
    const closeFrame = await reader.next();
    assert.equal(closeFrame.opcode, OPCODE.CLOSE);
    assert.equal(closeFrame.payload.readUInt16BE(0), 1002);
    up.socket.destroy();
  } finally {
    await studio.close();
  }
});

test('latest-wins coalescing drops stale previews while preserving every commit', async () => {
  const seen = [];
  const wb = makeMockWorkbench({
    delayMs: 25,
    onLiveFrame(design) {
      const z = describeDesign(design).objects[1].position[2];
      seen.push(z);
      return {
        mode: 'NSC',
        ms: 25,
        preparation: 'translation-patch',
        bounds: [0, 100, -15, 15],
        elements: [],
        rays: {count: 0, coords: new Float32Array(0), offsets: new Uint32Array(0), wavelengths: new Float32Array(0)},
        metrics: {lensZ: z},
        detectors: [],
        warnings: [],
      };
    },
  });
  const studio = await startStudio(wb);
  try {
    const {token} = await fetchStudioToken(studio.port);
    const created = await studio.session.run('create', {preset: 'nsc-singlet'});
    const client = await connectWs(studio.port, token);

    // Burst 20 rapid non-commit drag frames while frame 1 is in-flight.
    for (let i = 1; i <= 20; i++) {
      client.send({
        type: 'frame',
        seq: i,
        designId: created.designId,
        edits: [{target: 'object', id: 2, position: [0, 0, 20 + i, 0, 0, 0]}],
        commit: false,
      });
    }

    const received = [];
    while (true) {
      const msg = await client.next();
      assert.equal(msg.binary, true);
      received.push(msg.decoded);
      if (msg.decoded.seq === 20) break;
    }

    assert.ok(received.length <= 3, `expected heavy coalescing (<=3 frames), got ${received.length}`);
    assert.equal(received[0].seq, 1, 'first frame starts immediately');
    assert.equal(received.at(-1).seq, 20, 'latest frame always delivered');
    assert.equal(received.at(-1).frame.metrics.lensZ, 40);
    assert.equal(studio.session.designs.size, 1, 'previews never retain handles');

    // Now burst previews followed by TWO commits: neither commit may be dropped!
    client.send({
      type: 'frame',
      seq: 21,
      designId: created.designId,
      edits: [{target: 'object', id: 2, position: [0, 0, 21, 0, 0, 0]}],
      commit: false,
    });
    client.send({
      type: 'frame',
      seq: 22,
      designId: created.designId,
      edits: [{target: 'object', id: 2, position: [0, 0, 22, 0, 0, 0]}],
      commit: false,
    });
    client.send({
      type: 'frame',
      seq: 23,
      designId: created.designId,
      edits: [{target: 'object', id: 2, position: [0, 0, 33, 0, 0, 0]}],
      commit: true,
    });
    client.send({
      type: 'frame',
      seq: 24,
      designId: created.designId,
      edits: [{target: 'object', id: 2, position: [0, 0, 34, 0, 0, 0]}],
      commit: true,
    });

    const commitReplies = [];
    while (true) {
      const msg = await client.next();
      commitReplies.push(msg.decoded);
      if (msg.decoded.seq === 24) break;
    }
    const committedSeqs = commitReplies.filter(r => r.committed).map(r => r.seq);
    assert.deepEqual(committedSeqs, [23, 24], 'both commits executed in order');
    assert.equal(studio.session.designs.size, 3, 'original + 2 committed handles');

    await client.close();
  } finally {
    await studio.close();
  }
});

test('ephemeral drag previews do not mutate base design or leak handles; errors keep socket open', async () => {
  const studio = await startStudio(makeMockWorkbench());
  try {
    const {token} = await fetchStudioToken(studio.port);
    const created = await studio.session.run('create', {preset: 'nsc-singlet'});
    const origZ = describeDesign(studio.session.design(created.designId)).objects[1].position[2];
    const client = await connectWs(studio.port, token);

    // 40 ephemeral drag frames
    for (let i = 1; i <= 40; i++) {
      client.send({
        type: 'frame',
        seq: i,
        designId: created.designId,
        edits: [{target: 'object', id: 2, position: [0, 0, origZ + i * 0.1, 0, 0, 0]}],
        commit: false,
      });
      const reply = await client.next();
      assert.equal(reply.binary, true);
      assert.equal(reply.decoded.seq, i);
      assert.equal(reply.decoded.committed, null);
      assert.ok(Math.abs(reply.decoded.frame.metrics.lensZ - (origZ + i * 0.1)) < 1e-6);
    }
    assert.equal(studio.session.designs.size, 1, 'no handles added during 40 previews');
    assert.equal(
      describeDesign(studio.session.design(created.designId)).objects[1].position[2],
      origZ,
      'base design unmutated',
    );

    // Invalid edit sends JSON error without closing the socket
    client.send({
      type: 'frame',
      seq: 100,
      designId: created.designId,
      edits: [{target: 'object', id: 999, position: [0, 0, 10, 0, 0, 0]}],
      commit: false,
    });
    const errReply = await client.next();
    assert.equal(errReply.binary, false);
    assert.equal(errReply.json.type, 'frame');
    assert.equal(errReply.json.seq, 100);
    assert.equal(errReply.json.ok, false);
    assert.match(errReply.json.error.message, /No object has ID 999/);

    // Unknown designId error also keeps socket open
    client.send({type: 'frame', seq: 101, designId: 'd999'});
    const errReply2 = await client.next();
    assert.equal(errReply2.binary, false);
    assert.equal(errReply2.json.ok, false);
    assert.equal(errReply2.json.error.code, 'UNKNOWN_HANDLE');

    // Commit immediately afterwards still succeeds on the same socket!
    client.send({
      type: 'frame',
      seq: 102,
      designId: created.designId,
      edits: [{target: 'object', id: 2, position: [0, 0, origZ + 5, 0, 0, 0]}],
      commit: true,
    });
    const committed = await client.next();
    assert.equal(committed.binary, true);
    assert.equal(committed.decoded.seq, 102);
    assert.ok(committed.decoded.committed);
    assert.match(committed.decoded.committed.designId, /^d\d+$/);
    assert.equal(studio.session.designs.size, 2);
    assert.equal(
      describeDesign(studio.session.design(committed.decoded.committed.designId)).objects[1].position[2],
      origZ + 5,
    );

    await client.close();
  } finally {
    await studio.close();
  }
});

test('real Workbench end-to-end SEQ & NSC WebSocket live-frame round-trip exceeds 100 Hz', async t => {
  const wb = new Workbench({pythonWorkers: 1});
  if (typeof wb.liveFrame !== 'function') {
    await wb.close();
    t.skip('workbench.liveFrame not yet landed');
    return;
  }
  const studio = await startStudio(wb);
  try {
    const {token} = await fetchStudioToken(studio.port);
    const client = await connectWs(studio.port, token);

    // ---- 1. Sequential (singlet) ----
    const seqDesign = await studio.session.run('create', {preset: 'singlet'});
    const baseThick = seqDesign.description.surfaces[2].thickness;
    // Warm up
    client.send({type: 'frame', seq: 1, designId: seqDesign.designId});
    const seqWarm = await client.next();
    assert.equal(seqWarm.binary, true, `SEQ warm frame failed: ${JSON.stringify(seqWarm.json ?? null)}`);
    assert.equal(seqWarm.decoded.frame.mode, 'SEQ');
    assert.ok(seqWarm.decoded.frame.rays.coords instanceof Float32Array);
    assert.ok(seqWarm.decoded.frame.rays.coords.length > 0);
    assert.ok(seqWarm.decoded.frame.spots?.coords instanceof Float32Array);

    const N = 60;
    const seqStart = performance.now();
    let seqRmsFirst = null,
      seqRmsLast = null;
    for (let i = 0; i < N; i++) {
      const thickness = baseThick - 3 + (i / (N - 1)) * 6;
      client.send({
        type: 'frame',
        seq: 100 + i,
        designId: seqDesign.designId,
        edits: [{target: 'surface', id: 's2', thickness}],
        commit: false,
      });
      const r = await client.next();
      assert.equal(r.binary, true);
      assert.equal(r.decoded.seq, 100 + i);
      if (i === 0) seqRmsFirst = r.decoded.frame.metrics?.rms;
      if (i === N - 1) seqRmsLast = r.decoded.frame.metrics?.rms;
    }
    const seqElapsedMs = performance.now() - seqStart;
    const seqFps = (N * 1000) / seqElapsedMs;
    assert.notEqual(seqRmsFirst, seqRmsLast, 'SEQ RMS updates as thickness scrubs');
    assert.ok(seqFps > 100, `SEQ WS round-trip throughput must exceed 100 Hz, got ${seqFps.toFixed(1)} Hz`);

    // ---- 2. Non-Sequential (nsc-singlet) ----
    const nscDesign = await studio.session.run('create', {preset: 'nsc-singlet'});
    const baseZ = nscDesign.description.objects[1].position[2];
    // Warm up
    client.send({
      type: 'frame',
      seq: 200,
      designId: nscDesign.designId,
      options: {nscRays: 10000, maxPathRays: 120, wantDetector: true, maxGridSize: 128},
    });
    const nscWarm = await client.next();
    assert.equal(nscWarm.binary, true, `NSC warm frame failed: ${JSON.stringify(nscWarm.json ?? null)}`);
    assert.equal(nscWarm.decoded.frame.mode, 'NSC');
    assert.ok(nscWarm.decoded.frame.rays.coords instanceof Float32Array);
    assert.ok(nscWarm.decoded.frame.detectors?.[0]?.grid instanceof Float32Array);

    const nscStart = performance.now();
    let nscRmsFirst = null,
      nscRmsLast = null;
    for (let i = 0; i < N; i++) {
      const z = baseZ - 5 + (i / (N - 1)) * 10;
      client.send({
        type: 'frame',
        seq: 300 + i,
        designId: nscDesign.designId,
        edits: [{target: 'object', id: 2, position: [0, 0, z, 0, 0, 0]}],
        commit: false,
        options: {nscRays: 10000, maxPathRays: 120, wantDetector: true, maxGridSize: 128},
      });
      const r = await client.next();
      assert.equal(r.binary, true);
      assert.equal(r.decoded.seq, 300 + i);
      assert.equal(r.decoded.frame.preparation, 'translation-patch');
      if (i === 0) nscRmsFirst = r.decoded.frame.detectors[0].rmsRadius;
      if (i === N - 1) nscRmsLast = r.decoded.frame.detectors[0].rmsRadius;
    }
    const nscElapsedMs = performance.now() - nscStart;
    const nscFps = (N * 1000) / nscElapsedMs;
    assert.notEqual(nscRmsFirst, nscRmsLast, 'NSC detector RMS updates as lens Z drags');
    assert.ok(nscFps > 100, `NSC WS round-trip throughput must exceed 100 Hz, got ${nscFps.toFixed(1)} Hz`);

    // Final commit creates exactly one new handle on top of seqDesign + nscDesign.
    const countBeforeCommit = studio.session.designs.size;
    client.send({
      type: 'frame',
      seq: 400,
      designId: nscDesign.designId,
      edits: [{target: 'object', id: 2, position: [0, 0, baseZ + 2, 0, 0, 0]}],
      commit: true,
    });
    const commitReply = await client.next();
    assert.equal(commitReply.binary, true);
    assert.ok(commitReply.decoded.committed?.designId);
    assert.equal(studio.session.designs.size, countBeforeCommit + 1);

    await client.close();
  } finally {
    await studio.close();
    await wb.close();
  }
});
