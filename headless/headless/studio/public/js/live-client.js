// Real-time WebSocket client for Optical Workbench Studio (/api/live).
// Decodes zero-copy binary live frames, enforces latest-wins throttling for
// interactive drag/slider previews, guarantees single-step commits on release,
// and publishes live FPS/ms telemetry on window.__owbLiveStats.
import {state, getToken, setDesign, applyEdit, change, release} from './store.js';

const IS_BROWSER =
  typeof window !== 'undefined' &&
  typeof location !== 'undefined' &&
  Boolean(location?.host) &&
  typeof WebSocket === 'function';

const decoder = typeof TextDecoder === 'function' ? new TextDecoder() : null;

const frameListeners = new Set();
const errorListeners = new Set();
const statusListeners = new Set();

const liveOptions = {
  axes: ['z', 'y'],
  rays: true,
  nscRays: 10000,
  maxPathRays: 120,
  seqRings: 6,
  seqField: 0,
  wantDetector: true,
  wantSpots: true,
  maxGridSize: 128,
};

const stats = {
  fps: 0,
  frameMs: 0,
  engineMs: 0,
  serverMs: 0,
  renderMs: 0,
  frameCount: 0,
  lastSeq: 0,
  connected: false,
  preparation: '',
  mode: '',
};

if (typeof window !== 'undefined') {
  window.__owbLiveStats = stats;
}

let ws = null;
let reconnectTimer = null;
let reconnectDelay = 250;
let seqCounter = 0;

let inFlight = null;
let pendingPreview = null;
let pendingCommit = null;

let lastFrame = null;
let lastDesignId = null;
let lastMeta = null;

// Rolling burst timestamps (ms) for accurate FPS measurement during drags/scrubs.
const burstTimes = [];
const recentFrameMs = [];
let lastFrameStamp = 0;

export function getLiveOptions() {
  return {...liveOptions};
}

export function setLiveOptions(patch) {
  Object.assign(liveOptions, patch);
}

export function getLiveStats() {
  return stats;
}

export function isLiveConnected() {
  return Boolean(ws && ws.readyState === WebSocket.OPEN);
}

export function getLastLiveFrame() {
  return lastFrame && matchesSampling(lastFrame.mode, lastMeta.options) ? lastFrame : null;
}

function matchesSampling(mode, options) {
  const key = mode === 'NSC' ? 'nscRays' : 'seqRings';
  return options[key] === liveOptions[key];
}

export function getLastLiveDesignId() {
  return lastDesignId;
}

export function getLastLiveMeta() {
  return lastMeta;
}

export function onLiveFrame(fn) {
  frameListeners.add(fn);
  return () => frameListeners.delete(fn);
}

export function onLiveError(fn) {
  errorListeners.add(fn);
  return () => errorListeners.delete(fn);
}

export function onLiveStatus(fn) {
  statusListeners.add(fn);
  return () => statusListeners.delete(fn);
}

function notifyStatus() {
  for (const fn of statusListeners) {
    try {
      fn(stats.connected);
    } catch (err) {
      console.error(err);
    }
  }
}

function sliceFloat32(ab, base, desc) {
  if (!Array.isArray(desc) || desc.length < 2 || !desc[1]) return null;
  return new Float32Array(ab, base + desc[0], desc[1] >>> 2);
}

function sliceUint32(ab, base, desc) {
  if (!Array.isArray(desc) || desc.length < 2 || !desc[1]) return null;
  return new Uint32Array(ab, base + desc[0], desc[1] >>> 2);
}

/** Zero-copy decode of a binary frame from headless/studio/live-protocol.mjs. */
export function decodeBinaryFrame(ab) {
  const view = new DataView(ab);
  const headerLen = view.getUint32(0, true);
  const headerText = decoder.decode(new Uint8Array(ab, 4, headerLen));
  const msg = JSON.parse(headerText);
  const payloadStart = (4 + headerLen + 3) & ~3;
  const frame = msg.frame;
  if (frame) {
    if (frame.rays) {
      frame.rays.coords = sliceFloat32(ab, payloadStart, frame.rays.coordsBuf) ?? new Float32Array(0);
      frame.rays.offsets = sliceUint32(ab, payloadStart, frame.rays.offsetsBuf) ?? new Uint32Array(0);
      frame.rays.wavelengths = sliceFloat32(ab, payloadStart, frame.rays.wlBuf) ?? new Float32Array(0);
    }
    if (frame.spots) {
      frame.spots.coords = sliceFloat32(ab, payloadStart, frame.spots.coordsBuf) ?? new Float32Array(0);
      frame.spots.offsets = sliceUint32(ab, payloadStart, frame.spots.offsetsBuf) ?? new Uint32Array(0);
      frame.spots.wavelengths = sliceFloat32(ab, payloadStart, frame.spots.wlBuf) ?? new Float32Array(0);
    }
    if (Array.isArray(frame.detectors)) {
      for (const det of frame.detectors) {
        if (det && det.gridBuf) {
          det.grid = sliceFloat32(ab, payloadStart, det.gridBuf);
        }
      }
    }
  }
  return msg;
}

function recordTelemetry(rttMs, msg, renderMs) {
  const now = performance.now();
  // Reset burst window after > 300 ms idle pause so a fresh drag reports true active FPS immediately.
  if (lastFrameStamp && now - lastFrameStamp > 300) {
    burstTimes.length = 0;
    recentFrameMs.length = 0;
  }
  lastFrameStamp = now;
  burstTimes.push(now);
  while (burstTimes.length > 2 && now - burstTimes[0] > 1000) burstTimes.shift();

  recentFrameMs.push(rttMs);
  if (recentFrameMs.length > 30) recentFrameMs.shift();
  const avgRtt = recentFrameMs.reduce((a, b) => a + b, 0) / recentFrameMs.length;

  let fps = stats.fps;
  if (burstTimes.length >= 2) {
    const spanSec = (burstTimes[burstTimes.length - 1] - burstTimes[0]) / 1000;
    if (spanSec > 0.001) fps = (burstTimes.length - 1) / spanSec;
  } else if (rttMs > 0) {
    fps = Math.min(120, 1000 / Math.max(rttMs, 1));
  }

  stats.fps = Number(fps.toFixed(1));
  stats.frameMs = Number(avgRtt.toFixed(2));
  stats.engineMs = Number((msg.engineMs ?? msg.frame?.ms ?? 0).toFixed(2));
  stats.serverMs = Number((msg.serverMs ?? 0).toFixed(2));
  stats.renderMs = Number(renderMs.toFixed(2));
  stats.frameCount += 1;
  stats.lastSeq = msg.seq ?? stats.lastSeq;
  if (msg.frame?.preparation) stats.preparation = msg.frame.preparation;
  if (msg.frame?.mode) stats.mode = msg.frame.mode;
}

function handleMessage(raw) {
  let msg;
  try {
    msg = raw instanceof ArrayBuffer ? decodeBinaryFrame(raw) : JSON.parse(raw);
  } catch (err) {
    console.error('[live-client] decode error:', err);
    return;
  }
  if (!msg || msg.type === 'pong') return;
  if (msg.type !== 'frame') return;

  if (!inFlight || inFlight.seq !== msg.seq) return;
  const current = inFlight;
  inFlight = null;
  const rttMs = Math.max(0, performance.now() - current.sentAt);
  // A new document or sampling choice may have overtaken the network reply.
  // Do not show the old preview or its error under the current settings.
  const stale = current.designId !== state.designId;
  if (stale || !matchesSampling(state.description?.mode, current.options)) {
    if (msg.committed) {
      if (stale) release([msg.committed.designId]);
      else setDesign(msg.committed);
    }
    current.resolve(msg);
    drain();
    return;
  }

  if (!msg.ok) {
    lastFrame = lastDesignId = lastMeta = null;
    for (const fn of errorListeners) {
      try {
        fn(msg.error, msg);
      } catch (err) {
        console.error(err);
      }
    }
    current.resolve(msg);
    drain();
    return;
  }

  const effectiveDesignId = msg.committed?.designId ?? current.designId;
  lastFrame = msg.frame;
  lastDesignId = effectiveDesignId;
  lastMeta = {
    seq: msg.seq,
    options: current.options,
    designId: effectiveDesignId,
    isPreview: Boolean(current.edits?.length && !current.commit),
    committed: msg.committed ?? null,
    serverMs: msg.serverMs ?? 0,
    engineMs: msg.engineMs ?? msg.frame?.ms ?? 0,
    rttMs,
  };

  if (msg.committed) {
    setDesign(msg.committed);
  }

  // Update FPS / latency stats before notifying listeners so HUD paints up-to-date metrics on this frame.
  recordTelemetry(rttMs, msg, 0);

  const renderStart = performance.now();
  for (const fn of frameListeners) {
    try {
      fn(msg.frame, lastMeta);
    } catch (err) {
      console.error(err);
    }
  }
  stats.renderMs = Number((performance.now() - renderStart).toFixed(2));

  current.resolve(msg);
  drain();
}

function sendNow(req) {
  const seq = ++seqCounter;
  const designId = req.designId ?? state.designId;
  if (!designId) {
    req.resolve?.({ok: false, skipped: true});
    return;
  }
  const payload = {
    type: 'frame',
    seq,
    designId,
    options: {...liveOptions, ...(req.options ?? {})},
  };
  if (req.edits && req.edits.length) payload.edits = req.edits;
  if (req.commit) payload.commit = true;

  inFlight = {
    seq,
    designId,
    options: payload.options,
    edits: req.edits ?? null,
    commit: Boolean(req.commit),
    sentAt: performance.now(),
    resolve: req.resolve,
  };
  try {
    ws.send(JSON.stringify(payload));
  } catch (err) {
    inFlight = null;
    req.resolve?.({ok: false, error: {message: err.message}});
  }
}

function drain() {
  if (inFlight || !isLiveConnected()) return;
  if (pendingCommit) {
    const next = pendingCommit;
    pendingCommit = null;
    sendNow(next);
    return;
  }
  if (pendingPreview) {
    const next = pendingPreview;
    pendingPreview = null;
    sendNow(next);
  }
}

export function connectLive() {
  if (!IS_BROWSER) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  clearTimeout(reconnectTimer);
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${proto}//${location.host}/api/live?token=${encodeURIComponent(getToken())}`;
  try {
    ws = new WebSocket(url);
  } catch {
    scheduleReconnect();
    return;
  }
  ws.binaryType = 'arraybuffer';
  ws.addEventListener('open', () => {
    reconnectDelay = 250;
    stats.connected = true;
    notifyStatus();
    drain();
  });
  ws.addEventListener('message', ev => handleMessage(ev.data));
  ws.addEventListener('close', () => {
    const wasConnected = stats.connected;
    stats.connected = false;
    // Let the same queued change retry over HTTP without losing its position.
    inFlight?.resolve({ok: false, disconnected: true});
    pendingCommit?.resolve({ok: false, disconnected: true});
    inFlight = pendingCommit = null;
    if (wasConnected) notifyStatus();
    scheduleReconnect();
  });
  ws.addEventListener('error', () => {
    // 'close' follows error and handles cleanup/reconnect.
  });
}

function scheduleReconnect() {
  if (!IS_BROWSER) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    connectLive();
  }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 1.6, 2000);
}

/** Request a live frame (preview or commit) with latest-wins coalescing.
 * - Previews (!commit) coalesce into a single pending slot while a frame is in flight.
 * - Commits (commit: true) are queued and never dropped; if the socket is offline, falls back to HTTP edit. */
export function requestLiveFrame({designId = state.designId, edits, commit = false, options} = {}) {
  if (!IS_BROWSER || !designId) return Promise.resolve({ok: false, skipped: true});
  if (!ws || ws.readyState === WebSocket.CLOSED) connectLive();

  if (!commit) return queueFrame(designId, edits, false, options);
  // Commit through the same queue as data entry, history, Run and Save. Only
  // one commit can be active, even if a slider produces several quick changes.
  const openedDocument = state.document;
  return change(async () => {
    if (state.document !== openedDocument) return {ok: false, skipped: true};
    const updates = typeof edits === 'function' ? edits(state.description) : edits;
    if (isLiveConnected()) {
      const reply = await queueFrame(state.designId, updates, true, options);
      if (!reply.disconnected) return reply;
    }
    const committed = await applyEdit(updates, 'live commit');
    return {ok: true, committed};
  }).catch(error => ({ok: false, error: {message: error.message}}));
}

function queueFrame(designId, edits, commit, options) {
  return new Promise(resolve => {
    const req = {designId, edits, commit: Boolean(commit), options, resolve};
    if (commit) {
      // A commit supersedes any older un-sent preview.
      if (pendingPreview) {
        pendingPreview.resolve?.({ok: true, coalesced: true});
        pendingPreview = null;
      }
      pendingCommit = req;
    } else {
      if (pendingPreview) pendingPreview.resolve?.({ok: true, coalesced: true});
      pendingPreview = req;
    }
    drain();
  });
}

if (IS_BROWSER) {
  connectLive();
}
