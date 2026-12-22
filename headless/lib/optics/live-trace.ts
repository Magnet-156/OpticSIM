import type {TraceProgressEvent} from './client.ts';
export interface TraceClock {
  now(): number;
  schedule(callback: () => void, delayMs: number): unknown;
  cancel(handle: unknown): void;
}
export interface LiveTraceState {
  live: boolean;
  busy: boolean;
  paused: boolean;
}
export interface LiveTraceRate {
  completed: number;
  framesPerSecond: number;
  lastTraceMs: number;
}
export interface TraceSnapshot {
  revision: unknown;
}
export interface LiveTraceOptions<Result, Snapshot extends TraceSnapshot = TraceSnapshot> {
  /** Changes whenever the model, physical options or engine instance changes. */
  revision(): unknown;
  /** Capture the latest immutable model/options/engine together, at dispatch. */
  capture(): Snapshot;
  /** Trace exactly this snapshot, including its audited preparation if needed. */
  trace(snapshot: Snapshot, progress: (event: TraceProgressEvent) => void): Promise<Result>;
  onProgress?(event: TraceProgressEvent): void;
  /** An in-flight request has been invalidated; its result will be discarded. */
  onDiscard?(): void;
  /** Render/export against this snapshot, never attach these rays to a newer model. */
  onResult(result: Result, snapshot: Snapshot): void;
  onError(error: unknown, snapshot: Snapshot | undefined): void;
  onState?(state: LiveTraceState): void;
  /** At most once per rateIntervalMs, using completed requests and a monotonic clock. */
  onRate?(rate: LiveTraceRate): void;
  rateIntervalMs?: number;
  /** Optional pacing between request starts. Zero runs at completion rate. */
  minimumIntervalMs?: number;
  clock?: TraceClock;
}
const defaultClock: TraceClock = {
  now: () => performance.now(),
  schedule: (callback, delayMs) => setTimeout(callback, delayMs),
  cancel: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Manual and continuous runs share one request latch, including after Stop. */
export class LiveTraceController<Result, Snapshot extends TraceSnapshot = TraceSnapshot> {
  private options: LiveTraceOptions<Result, Snapshot>;
  private clock: TraceClock;
  private rateInterval: number;
  private minimumInterval: number;
  private live = false;
  private pendingOnce = false;
  private paused = false;
  private inFlight = false;
  private discarded = false;
  private disposed = false;
  private generation = 0;
  private sessionRevision: unknown;
  private timer: unknown = null;
  private completed = 0;
  private framesPerSecond = 0;
  private lastTraceMs = 0;
  private rateStart = 0;
  private rateCount = 0;
  private lastStartedAt = -Infinity;
  private lastState = '';

  constructor(options: LiveTraceOptions<Result, Snapshot>) {
    this.options = options;
    this.clock = options.clock ?? defaultClock;
    this.rateInterval = options.rateIntervalMs ?? 250;
    this.minimumInterval = options.minimumIntervalMs ?? 0;
    if (
      !Number.isFinite(this.rateInterval) ||
      this.rateInterval <= 0 ||
      !Number.isFinite(this.minimumInterval) ||
      this.minimumInterval < 0
    ) {
      throw new RangeError('Invalid live trace update interval.');
    }
  }
  get status(): LiveTraceState & LiveTraceRate & {inFlight: boolean} {
    return {
      live: this.live,
      busy: this.live || this.pendingOnce || this.inFlight,
      paused: this.paused,
      inFlight: this.inFlight,
      completed: this.completed,
      framesPerSecond: this.framesPerSecond,
      lastTraceMs: this.lastTraceMs,
    };
  }
  /** Starts Live. If an old/manual request is settling, waits for that same latch. */
  start(): void {
    if (this.disposed || this.live) return;
    this.live = true;
    this.pendingOnce = false;
    this.beginSession();
    this.emitState();
    this.scheduleNext();
  }
  /** Returns false if busy; repeated clicks cannot enqueue manual requests. */
  runOnce(): boolean {
    if (this.disposed || this.status.busy) return false;
    this.pendingOnce = true;
    this.beginSession();
    this.emitState();
    this.scheduleNext();
    return true;
  }
  /** Stops publication immediately. A running worker request still owns the latch. */
  stop(): void {
    this.live = false;
    this.pendingOnce = false;
    this.generation++;
    if (this.inFlight && !this.discarded && !this.disposed) {
      this.discarded = true;
      this.options.onDiscard?.();
    }
    this.cancelTimer();
    this.emitState();
  }
  /** Hard boundary: engine replacement, document load or explicit invalidation. */
  invalidate(): void {
    this.stop();
  }
  /** Coalesce Live edits at the next dispatch; stale manual work is invalidated. */
  edited(): void {
    if (this.disposed) return;
    if (!this.live) this.invalidate();
    else this.scheduleNext();
  }
  /** Host calls this on visibilitychange. Current work may finish; no new sends. */
  setPaused(paused: boolean): void {
    if (this.disposed || this.paused === paused) return;
    this.paused = paused;
    this.cancelTimer();
    this.resetRate();
    this.framesPerSecond = 0;
    this.emitState();
    this.scheduleNext();
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
  }
  private beginSession(): void {
    this.cancelTimer();
    this.generation++;
    this.sessionRevision = this.options.revision();
    this.completed = 0;
    this.framesPerSecond = 0;
    this.lastTraceMs = 0;
    this.lastStartedAt = -Infinity;
    this.resetRate();
  }
  private resetRate(): void {
    this.rateStart = this.clock.now();
    this.rateCount = 0;
  }
  private emitState(): void {
    if (this.disposed) return;
    const {live, busy, paused} = this.status,
      key = `${live}:${busy}:${paused}`;
    if (key === this.lastState) return;
    this.lastState = key;
    this.options.onState?.({live, busy, paused});
  }
  private cancelTimer(): void {
    if (this.timer !== null) this.clock.cancel(this.timer);
    this.timer = null;
  }
  private current(generation: number): boolean {
    return !this.disposed && generation === this.generation;
  }
  private scheduleNext(): void {
    if (
      this.disposed ||
      !(this.live || this.pendingOnce) ||
      this.paused ||
      this.inFlight ||
      this.timer !== null
    )
      return;
    const generation = this.generation;
    const delay = Math.max(0, this.lastStartedAt + this.minimumInterval - this.clock.now());
    this.timer = this.clock.schedule(() => {
      this.timer = null;
      if (this.current(generation)) void this.runOne(generation);
    }, delay);
  }
  private async runOne(generation: number): Promise<void> {
    if (!this.current(generation) || this.paused || this.inFlight || !(this.live || this.pendingOnce)) return;
    if (!this.live && !Object.is(this.options.revision(), this.sessionRevision)) {
      this.invalidate();
      return;
    }
    this.inFlight = true;
    this.discarded = false;
    this.pendingOnce = false;
    const startedAt = this.clock.now();
    this.lastStartedAt = startedAt;
    let snapshot: Snapshot | undefined;
    let traceCompleted = false;
    try {
      snapshot = this.options.capture();
      const captured = snapshot;
      const result = await this.options.trace(snapshot, event => {
        if (this.current(generation) && (this.live || Object.is(this.options.revision(), captured.revision)))
          this.options.onProgress?.(event);
      });
      traceCompleted = true;
      if (!this.current(generation)) return;
      if (!this.live && !Object.is(this.options.revision(), snapshot.revision)) {
        this.invalidate();
        return;
      }
      const completedAt = this.clock.now();
      this.lastTraceMs = Math.max(0, completedAt - startedAt);
      this.completed++;
      // A completed Live frame is useful even if another edit arrived while it
      // ran. Its captured model/revision must accompany its geometry and rays.
      this.options.onResult(result, snapshot);
      // Result consumers may synchronously stop, pause, or change the revision.
      if (!this.current(generation) || !this.live || this.paused) return;
      this.rateCount++;
      const elapsed = completedAt - this.rateStart;
      if (elapsed >= this.rateInterval) {
        this.framesPerSecond = (this.rateCount * 1000) / elapsed;
        this.rateCount = 0;
        this.rateStart = completedAt;
        this.options.onRate?.({
          completed: this.completed,
          framesPerSecond: this.framesPerSecond,
          lastTraceMs: this.lastTraceMs,
        });
      }
    } catch (error) {
      if (this.current(generation)) {
        if (
          !traceCompleted &&
          this.live &&
          snapshot &&
          !Object.is(this.options.revision(), snapshot.revision)
        ) {
          // A newer pose supersedes this failed trace. Publish nothing; the
          // finally block releases the same credit and dispatches the latest.
        } else if (!this.live && !Object.is(this.options.revision(), this.sessionRevision)) this.invalidate();
        else {
          this.stop();
          this.options.onError(error, snapshot);
        }
      }
    } finally {
      this.inFlight = false;
      this.emitState();
      // Only current explicit intent may resume. Old results cannot resurrect a
      // stopped loop, and a stop/start waits for this latch before launching.
      this.scheduleNext();
    }
  }
}
