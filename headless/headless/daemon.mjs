/** Optional background session for repeated CLI calls.
 *
 *   owb daemon start [--socket PATH]   start (or report) a warm session
 *   owb daemon status | stop
 *   owb trace design.json --daemon      (or OWB_DAEMON=1 / OWB_DAEMON=auto)
 *
 * The daemon serves the same JSON-lines envelopes as `owb serve` over a local
 * Unix socket (Windows: named pipe) inside a user-only directory. It reads no
 * user files: the CLI client reads designs and writes outputs itself. One
 * Workbench is shared, so engine requests from all clients run serially. It
 * exits after OWB_DAEMON_IDLE_MS (default 30 min) without requests; a request
 * that is still running keeps it alive, however long it takes.
 *
 * A daemon never takes over a socket that another daemon answers on: a second
 * `daemon run` on the same path refuses, and `daemon start` reports the daemon
 * that runs. The engine options of a daemon (--python, --backend, --threads,
 * --workers) are fixed when it starts; a client's --timeout travels with its
 * request as timeoutMs.
 */
import net from 'node:net';
import {spawn} from 'node:child_process';
import {mkdirSync, chmodSync, unlinkSync, openSync, closeSync, lstatSync, statSync} from 'node:fs';
import {tmpdir, userInfo} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import {Workbench, executeEnvelope, provenance} from './api.mjs';
import {operations} from './schema.mjs';
import {OwbError, errorObject} from './errors.mjs';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));

export function defaultSocket() {
  const id = createHash('sha256')
    .update(packageRoot)
    .update(provenance.headlessVersion)
    .digest('hex')
    .slice(0, 12);
  if (process.platform === 'win32') return `\\\\.\\pipe\\owb-${userInfo().username}-${id}`;
  // Keep the path short: Unix socket paths are limited to about 104 bytes.
  const dir = join(
    process.env.OWB_DAEMON_DIR ?? tmpdir(),
    `owb-${process.getuid?.() ?? userInfo().username}`,
  );
  mkdirSync(dir, {recursive: true, mode: 0o700});
  chmodSync(dir, 0o700);
  return join(dir, `${id}.sock`);
}

function socketPath(flags = {}) {
  const env = process.env.OWB_DAEMON;
  if (flags.socket) return flags.socket;
  if (env && !['1', 'auto', 'true', '0'].includes(env)) return env;
  return defaultSocket();
}

/** Send one message and resolve with the first response line. */
function exchange(path, message, {timeoutMs} = {}) {
  return new Promise((resolve, reject) => {
    const connection = net.createConnection(path);
    // Decode as one UTF-8 stream: a character may straddle two socket chunks.
    connection.setEncoding('utf8');
    let buffer = '',
      done = false,
      timer;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      connection.destroy();
      error ? reject(error) : resolve(value);
    };
    if (timeoutMs)
      timer = setTimeout(
        () => finish(new OwbError('TIMEOUT', 'The daemon did not answer in time.', {retryable: true})),
        timeoutMs,
      );
    connection.on('connect', () => connection.write(JSON.stringify(message) + '\n'));
    connection.on('data', chunk => {
      buffer += chunk;
      const end = buffer.indexOf('\n');
      if (end >= 0) {
        try {
          finish(null, JSON.parse(buffer.slice(0, end)));
        } catch (error) {
          finish(error);
        }
      }
    });
    connection.on('error', error =>
      finish(
        new OwbError(
          'ENGINE_UNAVAILABLE',
          `No Optical Workbench daemon at ${path} (${error.code ?? error.message}).`,
          {hint: 'Start one with: node bin/owb.mjs daemon start'},
        ),
      ),
    );
    connection.on('close', () =>
      finish(
        new OwbError('ENGINE_CRASHED', 'The daemon closed the connection before replying.', {
          retryable: true,
        }),
      ),
    );
  });
}

/** What is at a socket path: 'live' (something accepts connections there),
 * 'stale' (a socket file nobody listens on, as a killed daemon leaves it),
 * 'absent', or 'other' (not a socket, or not ours to use: never removed). */
function probe(path) {
  return new Promise(resolve => {
    const connection = net.createConnection(path);
    let timer;
    const done = state => {
      clearTimeout(timer);
      connection.destroy();
      resolve(state);
    };
    // No answer either way: something holds the path, so it is not ours to take.
    timer = setTimeout(() => done('live'), 2000);
    connection.once('connect', () => done('live'));
    connection.once('error', error => {
      if (error.code === 'ENOENT') return done('absent');
      let socket = false;
      try {
        socket = lstatSync(path).isSocket();
      } catch {
        /* Gone meanwhile, or unreadable. */
      }
      done(error.code === 'ECONNREFUSED' && socket ? 'stale' : 'other');
    });
  });
}

// Engine options that are fixed when a daemon starts, with their CLI flags.
const FIXED_AT_START = {
  python: '--python',
  backend: '--backend',
  threads: '--threads',
  pythonWorkers: '--workers',
};

/** Run one request on the daemon. engineOptions are the command's own engine
 * options (bin/owb.mjs): timeoutMs is sent with the request; those fixed when
 * a daemon starts cannot apply to one request and are refused. With
 * OWB_DAEMON=auto and no daemon the request runs in a local Workbench built
 * with all of them. */
export async function daemonRequest(request, flags = {}, engineOptions = {}) {
  const path = socketPath(flags);
  const local = async () => {
    const wb = new Workbench(engineOptions);
    try {
      return await wb.execute(request);
    } finally {
      await wb.close();
    }
  };
  const auto = process.env.OWB_DAEMON === 'auto';
  const fixed = Object.keys(FIXED_AT_START)
    .filter(key => engineOptions[key] !== undefined)
    .map(key => FIXED_AT_START[key]);
  if (fixed.length) {
    if (auto && (await probe(path)) !== 'live') return local();
    throw new OwbError(
      'INVALID_REQUEST',
      `${fixed.join(', ')} cannot be given with a daemon: ${fixed.length > 1 ? 'they are' : 'it is'} fixed when the daemon starts, so this command would run without ${fixed.length > 1 ? 'them' : 'it'}.`,
      {
        hint: 'Give the flag to "daemon start" (after "daemon stop"), or run this command without the daemon (no --daemon, OWB_DAEMON=0).',
      },
    );
  }
  // The command's time limit goes with the request, where the operation has one.
  const limited =
    engineOptions.timeoutMs !== undefined &&
    request &&
    typeof request === 'object' &&
    !Array.isArray(request) &&
    request.timeoutMs === undefined &&
    Object.hasOwn(operations, request.operation) &&
    Object.hasOwn(operations[request.operation].input.properties, 'timeoutMs');
  let envelope;
  try {
    envelope = await exchange(path, limited ? {...request, timeoutMs: engineOptions.timeoutMs} : request);
  } catch (error) {
    if (auto && error.code === 'ENGINE_UNAVAILABLE') return local();
    throw error;
  }
  if (envelope.ok) return envelope.result;
  const {code, message, ...rest} = envelope.error ?? {};
  throw new OwbError(code ?? 'REQUEST_FAILED', message ?? 'Daemon request failed.', rest);
}

const DEFAULT_IDLE_MS = 30 * 60 * 1000;
/** OWB_DAEMON_IDLE_MS in ms; the default (with a note on stderr) when it is
 * not a positive number, so that a typing error cannot disable the idle exit. */
function idleLimit() {
  const raw = process.env.OWB_DAEMON_IDLE_MS;
  if (raw === undefined || !raw.trim()) return DEFAULT_IDLE_MS;
  const value = Number(raw);
  if (Number.isFinite(value) && value > 0) return value;
  process.stderr.write(
    `owb daemon: OWB_DAEMON_IDLE_MS=${JSON.stringify(raw)} is not a positive number of milliseconds; using the default of ${DEFAULT_IDLE_MS} ms (30 minutes).\n`,
  );
  return DEFAULT_IDLE_MS;
}

const listening = (server, path) =>
  new Promise((resolve, reject) => {
    const failed = error => {
      server.off('listening', ready);
      reject(error);
    };
    const ready = () => {
      server.off('error', failed);
      resolve();
    };
    server.once('error', failed);
    server.once('listening', ready);
    server.listen(path);
  });

/** Bind the daemon's socket without ever taking one over. Binding is atomic,
 * so of several daemons starting on a free path exactly one succeeds. A path
 * in use is probed: a daemon that answers keeps its socket, and a file that
 * is not a socket is left alone. Only a stale socket file is removed, under
 * a lock file: nothing can bind the path while the stale file is there, and
 * only the lock holder removes it, so two daemons starting over the same
 * stale file cannot remove each other's new socket. */
async function bind(server, path) {
  const lock = `${path}.lock`;
  for (let waited = 0, attempts = 0; ;) {
    let inUse;
    try {
      return await listening(server, path);
    } catch (error) {
      // In use again and again although nothing answers: give up with the system's error.
      if (error.code !== 'EADDRINUSE' || ++attempts > 20) throw error;
      inUse = error;
    }
    let held;
    if (process.platform !== 'win32') {
      try {
        held = openSync(lock, 'wx', 0o600);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        // Another daemon is deciding about this path; a lock older than 5 s was left by a killed one.
        try {
          if (Date.now() - statSync(lock).mtimeMs > 5000) unlinkSync(lock);
        } catch {
          /* Released meanwhile. */
        }
        if ((waited += 50) > 10000)
          throw new OwbError('ENGINE_UNAVAILABLE', `Cannot start a daemon at ${path}: ${lock} stays locked.`);
        await new Promise(resolve => setTimeout(resolve, 50));
        continue;
      }
    }
    try {
      const state = await probe(path);
      if (state === 'live') {
        const running = await exchange(path, {daemon: 'status'}, {timeoutMs: 2000}).catch(() => null);
        throw new OwbError(
          'INVALID_REQUEST',
          `A daemon${running?.result?.pid ? ` (pid ${running.result.pid})` : ''} already answers at ${path}; this one was not started.`,
          {
            hint: 'Use the running daemon, or stop it first with "daemon stop".',
            details: {socket: path, pid: running?.result?.pid ?? null},
          },
        );
      }
      if (state === 'other')
        throw new OwbError(
          'INVALID_REQUEST',
          `${path} is in use and is not a daemon socket (${inUse.code}); it was not removed. Choose another --socket path.`,
        );
      // Stale: remove it. Absent: the daemon that held the path has just left. Then bind again.
      if (state === 'stale') unlinkSync(path);
    } finally {
      if (held !== undefined) {
        closeSync(held);
        try {
          unlinkSync(lock);
        } catch {
          /* Dropped as stale by another daemon. */
        }
      }
    }
  }
}

async function serve(path, engineOptions, lazy) {
  // No process starts here: the engine comes up with the warm-up, once the socket is ours.
  const wb = new Workbench(engineOptions);
  const started = Date.now(),
    idleMs = idleLimit();
  let requests = 0,
    active = 0,
    last = Date.now(),
    stopping = false;
  // Requests being answered; stop waits for their replies (they end once the engine is closed).
  const answering = new Set();
  const server = net.createServer(connection => {
    const lines = createInterface({input: connection, crlfDelay: Infinity});
    const answer = async line => {
      if (!line.trim()) return;
      last = Date.now();
      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        connection.write(
          JSON.stringify({
            id: null,
            ok: false,
            error: errorObject(new OwbError('INVALID_REQUEST', 'Invalid JSON: ' + error.message)),
          }) + '\n',
        );
        return;
      }
      if (message && typeof message === 'object' && Object.hasOwn(message, 'daemon')) {
        if (message.daemon === 'status')
          connection.write(
            JSON.stringify({
              ok: true,
              result: {
                socket: path,
                pid: process.pid,
                uptimeMs: Date.now() - started,
                requests,
                activeRequests: active,
                idleExitMs: idleMs,
                workbench: wb.status(),
              },
            }) + '\n',
          );
        else if (message.daemon === 'stop') {
          connection.end(JSON.stringify({ok: true, result: {stopped: true, pid: process.pid}}) + '\n');
          stop();
        } else
          connection.write(
            JSON.stringify({
              ok: false,
              error: {
                code: 'INVALID_REQUEST',
                message: 'daemon control must be status or stop',
                retryable: false,
              },
            }) + '\n',
          );
        return;
      }
      requests++;
      active++;
      let reply;
      try {
        reply = await executeEnvelope(wb, message);
      } finally {
        active--;
        last = Date.now();
      }
      // A request cut off by "daemon stop" (or a signal) says so, not just "Engine is closed".
      if (stopping && !reply.ok && reply.error.code === 'ENGINE_CLOSED')
        reply = {
          ...reply,
          error: {
            ...reply.error,
            message: 'The daemon was stopped while this request was running; the request was not completed.',
            hint: 'Start the daemon again with "node bin/owb.mjs daemon start" and repeat the request.',
          },
        };
      if (!connection.destroyed) connection.write(JSON.stringify(reply) + '\n');
    };
    lines.on('line', line => {
      const task = answer(line).catch(() => {
        /* The client went away while it was answered. */
      });
      answering.add(task);
      task.then(() => answering.delete(task));
    });
    connection.on('error', () => {
      /* Client went away. */
    });
  });
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    // Closing the server removes its socket file. Nothing is unlinked after
    // this point: by then the path may belong to a daemon started since.
    server.close();
    await wb.close();
    await Promise.race([
      Promise.allSettled([...answering]),
      new Promise(resolve => setTimeout(resolve, 2000)),
    ]);
    process.exit(0);
  };
  // Idle means no request for idleMs and none still running.
  const idle = setInterval(
    () => {
      if (!active && Date.now() - last > idleMs) stop();
    },
    Math.min(60000, idleMs),
  );
  idle.unref();
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop);
  await bind(server, path);
  if (process.platform !== 'win32') chmodSync(path, 0o600);
  if (!lazy)
    wb.warmup().catch(() => {
      /* Reported on the first physics request. */
    });
}

export async function daemonCommand(positionals, flags, engineOptions) {
  const [action = 'status'] = positionals;
  const path = socketPath(flags);
  const write = value => process.stdout.write(JSON.stringify(value, null, 2) + '\n');
  if (action === 'run') return serve(path, engineOptions, flags.lazy);
  if (action === 'status') {
    const reply = await exchange(path, {daemon: 'status'}, {timeoutMs: 5000});
    return write(reply.result);
  }
  if (action === 'stop') {
    const reply = await exchange(path, {daemon: 'stop'}, {timeoutMs: 15000});
    return write(reply.result);
  }
  if (action !== 'start')
    throw new OwbError('INVALID_REQUEST', 'daemon action must be start, status, stop or run.');
  try {
    const reply = await exchange(path, {daemon: 'status'}, {timeoutMs: 5000});
    return write({alreadyRunning: true, ...reply.result});
  } catch {
    /* Not running: start one. */
  }
  idleLimit(); // an invalid OWB_DAEMON_IDLE_MS is noted here too: the daemon's own stderr is its log file
  const args = [fileURLToPath(new URL('../bin/owb.mjs', import.meta.url)), 'daemon', 'run', '--socket', path];
  for (const key of ['python', 'backend', 'threads', 'workers', 'timeout'])
    if (flags[key] !== undefined) args.push(`--${key}`, flags[key]);
  if (flags.lazy) args.push('--lazy');
  const log = process.platform === 'win32' ? 'ignore' : openSync(`${path}.log`, 'a', 0o600);
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ['ignore', 'ignore', log],
    env: process.env,
  });
  child.unref();
  if (typeof log === 'number') closeSync(log);
  const deadline = Date.now() + 30000;
  for (;;) {
    try {
      const reply = await exchange(path, {daemon: 'status'}, {timeoutMs: 2000});
      // Another start may have won the socket meanwhile: then its daemon is the one that runs.
      if (reply.result.pid !== child.pid) return write({alreadyRunning: true, ...reply.result});
      return write({
        started: true,
        log: process.platform === 'win32' ? null : `${path}.log`,
        ...reply.result,
      });
    } catch (error) {
      if (Date.now() > deadline)
        throw new OwbError('ENGINE_UNAVAILABLE', `The daemon did not start: ${error.message}`);
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}
