// Optical Workbench Studio: a local graphical front end on the headless engine,
// with no dependencies. Designs stay in this process; the page holds handles
// (designId) and sends edits, so large designs never cross the wire on every
// change, and it releases the handles it no longer refers to. The server
// listens on 127.0.0.1 only, accepts API calls only with the token embedded in
// the page it served, and checks the Host header.
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {randomBytes, timingSafeEqual} from 'node:crypto';
import {extname, join, normalize, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {errorObject} from '../api.mjs';
import {describeDesign, patchDesign} from '../design.mjs';
import {OwbError} from '../errors.mjs';
import {acceptWebSocketUpgrade, encodeLiveFrame, rejectUpgrade} from './live-protocol.mjs';

const PUBLIC = fileURLToPath(new URL('./public/', import.meta.url));
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};
// A page refers to at most 151 designs through its history (150 undo and redo
// steps and the current design), a few more through results and the parts
// panel, and releases what it drops. The limit holds two such pages with room
// to spare; only handles nobody released (a closed or reloaded page) reach it.
const LIMIT = 400,
  BODY_LIMIT = 256 * 1024 * 1024;
const isDesign = value => Boolean(value) && typeof value === 'object' && value.format === 'optical-workbench';

/** Design handles of the studio pages: at most the LIMIT most recently used designs. */
export class StudioSession {
  constructor(workbench) {
    this.workbench = workbench;
    this.designs = new Map();
    this.next = 1;
  }
  retain(design) {
    const designId = `d${this.next++}`;
    this.designs.set(designId, design);
    while (this.designs.size > LIMIT) this.designs.delete(this.designs.keys().next().value);
    return {designId, description: describeDesign(design)};
  }
  design(id) {
    const design = this.designs.get(id);
    if (!design)
      throw new OwbError(
        'UNKNOWN_HANDLE',
        `Design ${id} is no longer held by this studio session (it keeps the ${LIMIT} most recent). Open or save the design again.`,
      );
    this.designs.delete(id);
    this.designs.set(id, design);
    return design;
  }
  /** Forget the handles a page no longer refers to; ids that are not held are skipped. */
  release(ids) {
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string'))
      throw new OwbError('INVALID_REQUEST', 'release needs designIds, an array of design handles.');
    let released = 0;
    for (const id of ids) if (this.designs.delete(id)) released++;
    return {released};
  }
  /** One Workbench operation; designId/componentId arguments are resolved, designs in the result
   * become handles. "release" {designIds} is the session's own: see release(). */
  async run(operation, args = {}) {
    if (!args || typeof args !== 'object' || Array.isArray(args))
      throw new OwbError('INVALID_REQUEST', 'args must be an object.');
    if (operation === 'release') return this.release(args.designIds);
    const request = {...args, operation};
    for (const [handle, field] of [
      ['designId', 'design'],
      ['componentId', 'component'],
    ]) {
      if (request[handle] === undefined) continue;
      request[field] = this.design(request[handle]);
      delete request[handle];
    }
    // A component edit may name a held component instead of carrying it.
    if (operation === 'edit' && Array.isArray(request.edits))
      request.edits = request.edits.map(edit => {
        if (!edit || typeof edit !== 'object' || edit.componentId === undefined) return edit;
        const {componentId, ...rest} = edit;
        return {...rest, component: this.design(componentId)};
      });
    const result = await this.workbench.execute(request);
    if (isDesign(result)) return this.retain(result);
    if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
    return Object.fromEntries(
      Object.entries(result).map(([key, value]) => [key, isDesign(value) ? this.retain(value) : value]),
    );
  }
}

async function body(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw new OwbError('INVALID_REQUEST', 'Request too large.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function tokenMatches(provided, expected) {
  if (typeof provided !== 'string' || provided.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(expected, 'utf8'));
}

async function handleLiveFrame(ws, session, workbench, msg) {
  const seq = msg.seq ?? null;
  const started = performance.now();
  try {
    if (typeof msg.designId !== 'string' || !msg.designId) {
      throw new OwbError('INVALID_REQUEST', 'Live frame requires designId.');
    }
    if (msg.edits !== undefined && msg.edits !== null && !Array.isArray(msg.edits)) {
      throw new OwbError('INVALID_REQUEST', 'edits must be an array.');
    }
    if (
      msg.options !== undefined &&
      (typeof msg.options !== 'object' || msg.options === null || Array.isArray(msg.options))
    ) {
      throw new OwbError('INVALID_REQUEST', 'options must be an object.');
    }
    const edits = msg.edits ?? [];
    const options = msg.options ?? {};

    let targetDesign;
    let committed = null;
    if (msg.commit && edits.length > 0) {
      committed = await session.run('edit', {designId: msg.designId, edits});
      targetDesign = session.design(committed.designId);
    } else if (edits.length > 0) {
      const baseDesign = session.design(msg.designId);
      targetDesign = patchDesign(baseDesign, edits);
    } else {
      targetDesign = session.design(msg.designId);
    }

    if (typeof workbench.liveFrame !== 'function') {
      throw new OwbError('UNSUPPORTED', 'Workbench does not support liveFrame.');
    }
    const frame = await workbench.liveFrame(targetDesign, options);
    const serverMs = performance.now() - started;
    const engineMs = typeof frame?.ms === 'number' ? frame.ms : serverMs;
    if (ws.isOpen) {
      ws.sendBinary(encodeLiveFrame({seq, serverMs, engineMs, committed, frame}));
    }
  } catch (error) {
    if (ws.isOpen) {
      ws.sendJson({
        type: 'frame',
        seq,
        ok: false,
        serverMs: performance.now() - started,
        error: errorObject(error),
      });
    }
  }
}

/** Attach latest-wins frame coalescing + commit-safe queue to a live WebSocket. */
function attachLiveHandler(ws, session, workbench) {
  let inFlight = false;
  const queue = [];

  const drain = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      while (queue.length > 0 && ws.isOpen) {
        const msg = queue.shift();
        await handleLiveFrame(ws, session, workbench, msg);
      }
    } finally {
      inFlight = false;
      if (queue.length > 0 && ws.isOpen) void drain();
    }
  };

  ws.onMessage((data, isBinary) => {
    if (isBinary) {
      ws.sendJson({
        type: 'frame',
        seq: null,
        ok: false,
        serverMs: 0,
        error: errorObject(new OwbError('INVALID_REQUEST', 'Live endpoint expects JSON text frames.')),
      });
      return;
    }
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      ws.sendJson({
        type: 'frame',
        seq: null,
        ok: false,
        serverMs: 0,
        error: errorObject(new OwbError('INVALID_REQUEST', 'Invalid JSON message.')),
      });
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      ws.sendJson({
        type: 'frame',
        seq: null,
        ok: false,
        serverMs: 0,
        error: errorObject(new OwbError('INVALID_REQUEST', 'Message must be a JSON object.')),
      });
      return;
    }
    if (msg.type === 'ping') {
      ws.sendJson({type: 'pong', seq: msg.seq ?? null});
      return;
    }
    if (msg.type !== 'frame') {
      ws.sendJson({
        type: 'frame',
        seq: msg.seq ?? null,
        ok: false,
        serverMs: 0,
        error: errorObject(new OwbError('INVALID_REQUEST', `Unknown live message type: ${msg.type}.`)),
      });
      return;
    }

    if (!msg.commit) {
      // Latest-wins coalescing: replace any pending non-commit preview.
      if (queue.length > 0 && !queue[queue.length - 1].commit) {
        queue[queue.length - 1] = msg;
      } else {
        queue.push(msg);
      }
    } else {
      // Never drop a commit; replace a superseded trailing preview for the same design.
      if (
        queue.length > 0 &&
        !queue[queue.length - 1].commit &&
        queue[queue.length - 1].designId === msg.designId
      ) {
        queue[queue.length - 1] = msg;
      } else {
        queue.push(msg);
      }
    }
    if (!inFlight) void drain();
  });
}

/** Start the studio server: resolves {url, port, close()}. */
export async function startStudio(workbench, {port = 0} = {}) {
  const token = randomBytes(24).toString('hex'),
    session = new StudioSession(workbench),
    liveSockets = new Set();
  let origin = '';
  const allowedHosts = () => {
    const p = server.address().port;
    return [`127.0.0.1:${p}`, `localhost:${p}`];
  };
  const server = createServer(async (request, response) => {
    const send = (status, type, data, extra = {}) => {
      response.writeHead(status, {
        'content-type': type,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...extra,
      });
      response.end(data);
    };
    try {
      // Only this machine's loopback names may address the server (no DNS rebinding).
      if (!allowedHosts().includes(request.headers.host)) return send(403, 'text/plain', 'Forbidden host.');
      const url = new URL(request.url, origin);
      if (url.pathname === '/api/run') {
        if (request.method !== 'POST') return send(405, 'text/plain', 'POST only.');
        if (!tokenMatches(request.headers['x-studio-token'], token))
          return send(
            403,
            'application/json',
            JSON.stringify({
              ok: false,
              error: {code: 'FORBIDDEN', message: 'Missing or wrong studio token.'},
            }),
          );
        const started = performance.now();
        try {
          const {operation, args} = await body(request);
          const result = await session.run(operation, args);
          return send(
            200,
            'application/json',
            JSON.stringify({ok: true, result, ms: performance.now() - started}),
          );
        } catch (error) {
          return send(
            200,
            'application/json',
            JSON.stringify({ok: false, error: errorObject(error), ms: performance.now() - started}),
          );
        }
      }
      if (request.method !== 'GET') return send(405, 'text/plain', 'GET only.');
      if (url.pathname === '/favicon.ico') {
        response.writeHead(204, {'cache-control': 'no-store', 'x-content-type-options': 'nosniff'});
        return response.end();
      }
      const path = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
      const file = normalize(join(PUBLIC, path));
      if (!file.startsWith(PUBLIC) || file.includes(`${sep}..${sep}`))
        return send(404, 'text/plain', 'Not found.');
      let data;
      try {
        data = await readFile(file);
      } catch {
        return send(404, 'text/plain', 'Not found.');
      }
      if (path === 'index.html') data = Buffer.from(data.toString('utf8').replace('%%STUDIO_TOKEN%%', token));
      return send(200, TYPES[extname(file)] ?? 'application/octet-stream', data, {
        'content-security-policy':
          "default-src 'self'; connect-src 'self' ws:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
      });
    } catch (error) {
      return send(500, 'text/plain', error.message);
    }
  });
  server.on('upgrade', (request, socket, head) => {
    try {
      const hosts = allowedHosts();
      if (!hosts.includes(request.headers.host)) return rejectUpgrade(socket, 403, 'Forbidden host.');
      if (
        request.headers.origin !== undefined &&
        !hosts.some(h => request.headers.origin === `http://${h}`)
      ) {
        return rejectUpgrade(socket, 403, 'Forbidden origin.');
      }
      const url = new URL(request.url, origin);
      if (url.pathname !== '/api/live') return rejectUpgrade(socket, 404, 'Not found.');
      if (!tokenMatches(url.searchParams.get('token'), token))
        return rejectUpgrade(socket, 403, 'Missing or wrong studio token.');

      const ws = acceptWebSocketUpgrade(request, socket, head);
      if (!ws) return;
      liveSockets.add(ws);
      ws.onClose(() => liveSockets.delete(ws));
      attachLiveHandler(ws, session, workbench);
    } catch {
      rejectUpgrade(socket, 400, 'Invalid upgrade request.');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  return {
    url: `${origin}/`,
    port: server.address().port,
    session,
    close: () => {
      const closing = [...liveSockets];
      liveSockets.clear();
      for (const ws of closing) {
        ws.close(1001, 'Server shutting down');
      }
      return new Promise(resolve => {
        const timer = setTimeout(() => {
          for (const ws of closing) ws.destroy();
          server.closeAllConnections?.();
        }, 30);
        timer.unref();
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
        server.closeIdleConnections?.();
        setImmediate(() => {
          for (const ws of closing) ws.destroy();
          server.closeAllConnections?.();
        });
      });
    },
  };
}
