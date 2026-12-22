export type TracePhase =
  'queued' | 'preparing' | 'tracing' | 'finalizing' | 'stopping' | 'complete' | 'cancelled' | 'error';
export type ProgressEvent = {
  phase: TracePhase;
  completed?: number;
  total?: number;
  unit?: 'rays' | 'sources';
};
type Sample = {at: number; completed: number};
export type TraceProgress = {
  phase: TracePhase;
  startedAt: number;
  phaseStartedAt: number;
  updatedAt: number;
  completed?: number;
  total?: number;
  unit?: 'rays' | 'sources';
  samples: Sample[];
};
export type TraceProgressDisplay = {
  label: string;
  elapsedMs: number;
  percent: number | null;
  remainingTracingMs: number | null;
  detail: string;
};
const terminal = (phase: TracePhase) => ['complete', 'cancelled', 'error'].includes(phase);
const order: Record<TracePhase, number> = {
  queued: 0,
  preparing: 1,
  tracing: 2,
  finalizing: 3,
  stopping: 4,
  complete: 5,
  cancelled: 5,
  error: 5,
};
export function startTraceProgress(now: number): TraceProgress {
  return {phase: 'queued', startedAt: now, phaseStartedAt: now, updatedAt: now, samples: []};
}
/** The controller gates generation/request id and calls start for each new run. */
export function advanceTraceProgress(s: TraceProgress, e: ProgressEvent, now: number): TraceProgress {
  if (
    terminal(s.phase) ||
    order[e.phase] < order[s.phase] ||
    (s.phase === 'stopping' && e.phase === 'complete')
  )
    return s;
  now = Number.isFinite(now) ? Math.max(now, s.updatedAt) : s.updatedAt;
  const changed = e.phase !== s.phase;
  let next: TraceProgress = {
    ...s,
    phase: e.phase,
    updatedAt: now,
    ...(changed
      ? {phaseStartedAt: now, completed: undefined, total: undefined, unit: undefined, samples: []}
      : {}),
  };
  if (e.phase !== 'tracing' || e.completed === undefined || e.total === undefined) return next;
  if (
    !Number.isSafeInteger(e.completed) ||
    !Number.isSafeInteger(e.total) ||
    e.total <= 0 ||
    e.completed < 0 ||
    e.completed > e.total
  )
    return next;
  const unit = e.unit ?? 'rays';
  if (
    next.total !== undefined &&
    (next.total !== e.total || next.unit !== unit || e.completed < next.completed!)
  )
    return next;
  // A rolling 1.5-second window smooths individual native claim batches. Keep one
  // earlier sample so sparse reference-engine reports still span a measured interval.
  const samples = [...next.samples, {at: now, completed: e.completed}];
  while (samples.length > 2 && samples[1].at < now - 1500) samples.shift();
  return {...next, completed: e.completed, total: e.total, unit, samples: samples.slice(-32)};
}
const labels: Record<TracePhase, string> = {
  queued: 'Waiting to start…',
  preparing: 'Preparing model…',
  tracing: 'Tracing rays…',
  finalizing: 'Finalizing results…',
  stopping: 'Stopping…',
  complete: 'Trace complete',
  cancelled: 'Trace stopped',
  error: 'Trace failed',
};
/** First-run ETA is measured ray-phase throughput ONLY; finalization is separate.
 * Elapsed time may tick in the UI. Percent never advances without engine counts. */
export function traceProgressDisplay(s: TraceProgress, now: number): TraceProgressDisplay {
  now = terminal(s.phase) ? s.updatedAt : Number.isFinite(now) ? Math.max(now, s.updatedAt) : s.updatedAt;
  const elapsedMs = Math.max(0, now - s.startedAt),
    counted = s.phase === 'tracing' && s.completed !== undefined && s.total !== undefined;
  const percent = counted ? (100 * s.completed!) / s.total! : s.phase === 'complete' ? 100 : null;
  let remainingTracingMs: number | null = null;
  const first = s.samples[0],
    last = s.samples.at(-1);
  // Reference batches can take seconds; native reports normally arrive every 100 ms.
  const intervals = s.samples
    .slice(1)
    .map((p, i) => p.at - s.samples[i].at)
    .filter(ms => ms > 0);
  const freshFor = Math.max(1500, 2 * Math.max(0, ...intervals.slice(-4)));
  if (
    counted &&
    s.unit === 'rays' &&
    s.completed! < s.total! &&
    first &&
    last &&
    last.at - first.at >= 500 &&
    last.completed > first.completed &&
    now - last.at <= freshFor
  ) {
    const rate = (last.completed - first.completed) / (last.at - first.at);
    remainingTracingMs = (s.total! - s.completed!) / rate;
  }
  const progress = percent === null ? '' : `${Math.floor(percent)}%`;
  const eta =
    remainingTracingMs === null
      ? ''
      : remainingTracingMs < 1000
        ? '<1 s of tracing left'
        : `~${Math.ceil(remainingTracingMs / 1000)} s of tracing left`;
  const detail = s.phase === 'tracing' ? [progress, eta].filter(Boolean).join(' · ') : '';
  return {label: labels[s.phase], elapsedMs, percent, remainingTracingMs, detail};
}

/** Only the small status readout subscribes: progress never redraws optical viewports. */
export function createTraceProgressStore() {
  let state: TraceProgress | null = null;
  const listeners = new Set<() => void>();
  const publish = () => {
    for (const fn of listeners) fn();
  };
  return {
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    getSnapshot: () => state,
    update(event: ProgressEvent, now = performance.now()) {
      const previous = event.phase === 'queued' || !state ? startTraceProgress(now) : state;
      state = advanceTraceProgress(previous, event, now);
      publish();
    },
    clear() {
      state = null;
      publish();
    },
  };
}
