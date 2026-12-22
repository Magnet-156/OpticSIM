// One persistent Python process (headless/runtime.py): starting it, sending
// requests and receiving replies over JSON lines, and reporting a crash or an
// engine error as an OwbError. The engine owns the pool of these.
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {OwbError, engineHint} from './errors.mjs';

/** An engine failure message as an OwbError, with a plain-language hint when known. */
export function engineError(message) {
  const hint =
    engineHint(message.error) ??
    (message.details !== undefined ? engineHint(JSON.stringify(message.details)) : undefined);
  return new OwbError(message.code ?? 'ENGINE_ERROR', message.error, {
    ...(message.details !== undefined ? {details: message.details} : {}),
    ...(hint ? {hint} : {}),
  });
}

const HINT_PYTHON = 'Check OWB_PYTHON and the required packages; set OWB_DEBUG=1 for a traceback.';

/** One persistent Python process (headless/runtime.py) and its requests.
 * Runtime 0 is the primary: it serves every request type and owns the NSC
 * placement cache. Extra runtimes serve stateless sequential `merit` requests.
 * A process runs one request at a time: queued requests and pooled
 * evaluations both take runtime 0 from the engine before using it, so a time
 * limit that stops a process ends only the request that exceeded it. */
export class PythonRuntime {
  constructor(engine, index) {
    this.engine = engine;
    this.index = index;
    this.pending = new Map();
  }

  get alive() {
    return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null);
  }

  start() {
    const engine = this.engine;
    if (engine.closed) return Promise.reject(new OwbError('ENGINE_CLOSED', 'Engine is closed'));
    if (engine.failure) return Promise.reject(engine.failure);
    if (this.ready) return this.ready;
    engine.counters.pythonStarts++;
    const ready = new Promise((resolve, reject) => {
      const child = spawn(engine.python, ['-u', fileURLToPath(new URL('./runtime.py', import.meta.url))], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {...process.env, PYTHONUNBUFFERED: '1'},
      });
      this.child = child;
      let booted = false,
        stderr = '';
      child.stdin.on('error', () => {
        /* Reported by the write callback or exit. */
      });
      child.stderr.on('data', chunk => {
        const text = chunk.toString();
        stderr = (stderr + text).slice(-8000);
        if (engine.onDiagnostic) {
          try {
            engine.onDiagnostic(text);
          } catch {
            /* Reporting cannot change physics. */
          }
        } else process.stderr.write(text);
      });
      child.on('error', error => {
        const reason = new OwbError(
          'ENGINE_UNAVAILABLE',
          `Cannot start Python (${engine.python}): ${error.message}.`,
          {
            hint: 'Set OWB_PYTHON (or --python) to an interpreter with numpy, scipy, pandas, matplotlib, pyyaml and requests.',
          },
        );
        reject(reason);
        if (!child.owbIntentional) engine._fail(reason);
      });
      child.on('exit', (code, signal) => {
        if (child.owbIntentional || engine.closed) {
          reject(new OwbError('ENGINE_CLOSED', 'Optical Python runtime stopped'));
          return;
        }
        if (!booted) {
          const reason = new OwbError(
            'ENGINE_UNAVAILABLE',
            `Optical Python runtime exited during start-up (${signal || code})${stderr ? ': ' + stderr.trim() : ''}`,
            {hint: HINT_PYTHON},
          );
          reject(reason);
          engine._fail(reason);
          return;
        }
        if (this.child === child)
          this.crashed(
            new OwbError(
              'ENGINE_CRASHED',
              `Optical Python runtime exited (${signal || code})${stderr ? ': ' + stderr.trim().slice(-2000) : ''}`,
              {retryable: true},
            ),
          );
      });
      const lines = createInterface({input: child.stdout});
      this.lines = lines;
      lines.on('line', line => {
        let message;
        try {
          message = JSON.parse(line);
        } catch (error) {
          const reason = new OwbError('ENGINE_ERROR', 'Invalid optical runtime response: ' + error.message, {
            retryable: true,
          });
          reject(reason);
          if (this.child === child) this.crashed(reason);
          return;
        }
        if (message.type === 'ready') {
          booted = true;
          engine.pythonVersion = message.python;
          resolve();
        } else if (message.type === 'fatal') {
          const error = new OwbError('ENGINE_UNAVAILABLE', message.error, {hint: HINT_PYTHON});
          reject(error);
          engine._fail(error);
        } else this.receive(message);
      });
    });
    this.ready = ready;
    ready.catch(() => {});
    return ready;
  }

  /** Unexpected exit: fail this runtime's requests; it restarts when next used. */
  crashed(reason) {
    this.engine.counters.restarts++;
    if (this.index === 0) this.engine.prepared = undefined;
    this.stop(reason);
  }

  stop(error) {
    this.rejectPending(error);
    const child = this.child;
    this.child = undefined;
    this.ready = undefined;
    this.lines?.close();
    this.lines = undefined;
    if (child) {
      child.owbIntentional = true;
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    return child;
  }

  rejectPending(error) {
    for (const callback of this.pending.values()) callback.reject(error);
    this.pending.clear();
  }

  receive(message) {
    const callback = this.pending.get(message.id);
    if (!callback) return;
    this.pending.delete(message.id);
    if (message.error) callback.reject(engineError(message));
    else callback.resolve(message.result);
  }

  call(message) {
    const engine = this.engine;
    if (engine.closed) return Promise.reject(new OwbError('ENGINE_CLOSED', 'Engine is closed'));
    const child = this.child;
    if (!child)
      return Promise.reject(
        new OwbError('ENGINE_CRASHED', 'The numerical runtime is not running.', {retryable: true}),
      );
    const id = ++engine.serial;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {resolve, reject});
      try {
        child.stdin.write(JSON.stringify({id, ...message}) + '\n', error => {
          if (error && this.pending.has(id)) {
            this.pending.delete(id);
            reject(
              new OwbError('ENGINE_CRASHED', 'Cannot write to the optical runtime: ' + error.message, {
                retryable: true,
              }),
            );
          }
        });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async request(payload, operation) {
    const engine = this.engine;
    if (engine.closed) throw new OwbError('ENGINE_CLOSED', 'Engine is closed');
    if (engine.failure) throw engine.failure;
    await this.start();
    return this.call({payload, operation});
  }
}
