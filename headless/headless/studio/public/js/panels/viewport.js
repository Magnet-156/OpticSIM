// The engine supplies geometry and sampled paths in mm. Keep a projection in
// world coordinates so pan, zoom and layer changes need no new trace.
import {state, call, select, subscribe, mode} from '../store.js';
import {h, selectInput, download, toast, fmt} from '../ui.js';
import {icon} from '../icons.js';
import {waveColour} from '../plot.js';
import {
  connectLive,
  getLastLiveDesignId,
  getLastLiveFrame,
  getLastLiveMeta,
  getLiveStats,
  isLiveConnected,
  onLiveError,
  onLiveFrame,
  onLiveStatus,
  requestLiveFrame,
  setLiveOptions,
} from '../live-client.js';

const AXIS = {x: 0, y: 1, z: 2};
const PART_COLOURS = {
  lens: '#69bcff',
  block: '#60d9ef',
  mirror: '#68e2ae',
  detector: '#ffc16e',
  source: '#d2a4ff',
  image: '#a3b8d2',
  mount: '#8195ae',
  sample: '#de83b5',
  stop: '#ffcb81',
  other: '#a3b8d2',
};
const settings = {
  axes: {SEQ: 'z,y', NSC: 'z,y'},
  rays: true,
  labels: true,
  grid: true,
  wavelength: null,
  nscRays: 10000,
};
const activeAxes = () => settings.axes[mode()].split(',');
const unitScale = () =>
  ({MM: 1, CM: 10, M: 1000, IN: 25.4, INCH: 25.4})[state.description?.units?.length] ?? 1;
const round4 = v => Math.round(v * 1e4) / 1e4;
const isAir = m => !m || String(m).toUpperCase() === 'AIR';
const isMirror = m => String(m).toUpperCase() === 'MIRROR';

const view = {cx: 0, cy: 0, scale: 4, autoFit: true, doc: -1};
let scene = null;
let currentError = null;
let hoveredId = null;
let hoveredFace = null;
let dragState = null;
let dragCallout = '';
let controls, canvas, ctx, resizeObserver;
let cssW = 0,
  cssH = 0,
  dpr = 1;
let pendingPaint = 0;
const labels = [];

function worldToPx(u, v) {
  return [cssW * 0.5 + (u - view.cx) * view.scale, cssH * 0.5 - (v - view.cy) * view.scale];
}
function pxToWorld(px, py) {
  return [view.cx + (px - cssW * 0.5) / view.scale, view.cy - (py - cssH * 0.5) / view.scale];
}

const bounds = () => ({left: Infinity, right: -Infinity, top: -Infinity, bottom: Infinity});
function include(box, x, y) {
  if (x < box.left) box.left = x;
  if (x > box.right) box.right = x;
  if (y > box.top) {
    box.top = y;
    box.topX = x;
  }
  if (y < box.bottom) {
    box.bottom = y;
    box.bottomX = x;
  }
}

// SEQ packs each glass as an equal-length front profile and reversed
// back profile followed by a closing point. Keep individual outlines for
// picking the right surface, without splitting the lens for drag edits.
function lensFaces(el, u, v) {
  const faces = new Map();
  if (el.kind !== 'lens' || !el.polylines?.length || el.surfaceIds?.length !== el.polylines.length + 1)
    return faces;
  for (const [pane, line] of el.polylines.entries()) {
    // Both bridge.py and seq_engine.hpp use 100 samples per surface. An
    // unrecognised representation must still work as one grouped element.
    const n = 100;
    if (line.length !== 2 * n + 1 || line[0].some((value, k) => value !== line.at(-1)[k])) return new Map();
    for (const side of [0, 1]) {
      const id = el.surfaceIds[pane + side];
      if (faces.has(id)) continue;
      const path = new Path2D();
      const start = n * side;
      path.moveTo(line[start][u], line[start][v]);
      for (let i = start + 1; i < start + n; i++) path.lineTo(line[i][u], line[i][v]);
      faces.set(id, path);
    }
  }
  return faces;
}

// Canvas paths are reused for painting and picking until the frame or
// projection changes. Group on the exact transmitted wavelength.
function ramanPaths() {
  const result = state.results.raman;
  if (window.studio?.docks.bottom.active !== 'raman' || result?.designId !== state.designId || !result?.data)
    return null;
  const {forward, adjoint} = result.data;
  return forward?.paths?.length ? forward.paths : adjoint?.paths?.length ? adjoint.paths : null;
}
function project(frame, preview = false) {
  const [u, v] = activeAxes().map(a => AXIS[a]);
  const box = bounds();
  const elements = [];
  for (const el of frame.elements ?? []) {
    const path = new Path2D(),
      panes = [],
      extent = bounds();
    for (const line of el.polylines ?? []) {
      if (!line.length) continue;
      const section = new Path2D();
      for (let i = 0; i < line.length; i++) {
        const x = line[i][u],
          y = line[i][v];
        if (i === 0) section.moveTo(x, y);
        else section.lineTo(x, y);
        include(extent, x, y);
      }
      path.addPath(section);
      // A cemented lens has a closed contour per glass. Don't fill open
      // wireframe segments, which can invent surfaces in an NSC projection.
      if (
        (el.kind === 'lens' || el.kind === 'block') &&
        line.length > 2 &&
        Math.hypot(line[0][u] - line.at(-1)[u], line[0][v] - line.at(-1)[v]) < 1e-6
      ) {
        panes.push(section);
      }
    }
    const point = !Number.isFinite(extent.left) && el.kind === 'source' && Array.isArray(el.position);
    if (point) include(extent, el.position[u], el.position[v]);
    if (!Number.isFinite(extent.left)) continue;
    include(box, extent.left, extent.top);
    include(box, extent.right, extent.bottom);
    elements.push({el, path, panes, extent, point, faces: lensFaces(el, u, v)});
  }

  const groups = new Map();
  const {coords, offsets, wavelengths} = frame.rays ?? {};
  const samplePaths = preview ? null : ramanPaths();
  if (samplePaths) {
    for (const {points, wavelength: wave, type} of samplePaths) {
      if (!groups.has(wave))
        groups.set(wave, {
          wave,
          path: new Path2D(),
          count: 0,
          colour: type === 'pump' ? '#ff9b56' : '#51e7ff',
        });
      const group = groups.get(wave);
      group.count++;
      for (const [i, p] of points.entries()) {
        if (i === 0) group.path.moveTo(p[u], p[v]);
        else group.path.lineTo(p[u], p[v]);
        include(box, p[u], p[v]);
      }
    }
  } else if (coords?.length && offsets?.length > 1) {
    const stride = offsets.at(-1) === coords.length ? 1 : 3;
    for (let i = 0; i < offsets.length - 1; i++) {
      const first = offsets[i] * stride,
        end = offsets[i + 1] * stride;
      if (end - first < 6) continue;
      const wave = wavelengths?.[i] ?? 0.5876;
      if (!groups.has(wave)) groups.set(wave, {wave, path: new Path2D(), count: 0});
      const group = groups.get(wave);
      group.count++;
      for (let j = first; j < end; j += 3) {
        const x = coords[j + u],
          y = coords[j + v];
        if (j === first) group.path.moveTo(x, y);
        else group.path.lineTo(x, y);
        include(box, x, y);
      }
    }
  }
  return {
    frame,
    samplePaths,
    preview,
    designId: state.designId,
    box,
    elements,
    groups: [...groups.values()].sort((a, b) => a.wave - b.wave),
  };
}

function fitToFrame() {
  if (!scene || !cssW || !cssH) return;
  const {left, right, top, bottom} = scene.box;
  if (!Number.isFinite(left)) return;
  // Keep the optical area clear of the layer and camera tools. Short panels
  // use the space alongside the elements for their labels instead.
  const upper = Math.min(99, cssH * 0.28),
    lower = Math.min(68, cssH * 0.26);
  view.cx = (left + right) * 0.5;
  view.cy = (top + bottom) * 0.5;
  view.scale = Math.min(
    (cssW - Math.min(104, cssW * 0.14)) / Math.max(right - left, 1),
    (cssH - upper - lower) / Math.max(top - bottom, 1),
  );
  view.cy += ((upper - lower) * 0.5) / view.scale;
  view.autoFit = true;
}

function resize() {
  const {clientWidth: w, clientHeight: hgt} = controls.holder;
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  if (w === cssW && hgt === cssH && dpr === ratio) return;
  cssW = w;
  cssH = hgt;
  dpr = ratio;
  if (!cssW || !cssH) return;
  const pw = Math.round(w * dpr),
    ph = Math.round(hgt * dpr);
  if (canvas.width !== pw) canvas.width = pw;
  if (canvas.height !== ph) canvas.height = ph;
  if (view.autoFit) fitToFrame();
  paint();
}

function isSelectedElement(el) {
  const sel = state.selected;
  if (sel?.kind === 'object') return el.objectId === sel.id || Number(el.id) === sel.id;
  return sel?.kind === 'surface' && (el.id === sel.id || el.surfaceIds?.includes(sel.id));
}

// Estimate the nearest stroke to subpixel precision in the same coordinates
// used to draw it. A single fixed-width test ties adjacent surfaces at low zoom.
function strokeDistance(path, x, y, reach) {
  ctx.lineWidth = 2 * reach;
  if (!ctx.isPointInStroke(path, x, y)) return Infinity;
  let low = 0,
    high = reach;
  for (let i = 0; i < 7; i++) {
    const mid = (low + high) / 2;
    ctx.lineWidth = mid * 2;
    if (ctx.isPointInStroke(path, x, y)) high = mid;
    else low = mid;
  }
  return high;
}

function hitTestElement(px, py) {
  if (scene?.designId !== state.designId || currentError) return null;
  const label = labels.find(l => px >= l.left && px <= l.right && py >= l.top && py <= l.bottom);
  if (label) return {el: label.el};
  const [x, y] = pxToWorld(px, py);
  const reach = 10 / view.scale;
  let best = null,
    bestScore = Infinity;
  // The drawing transform has been restored to identity. Test in mm.
  for (const element of scene.elements) {
    const {el, extent, path, point} = element;
    if (el.kind === 'mount' || el.kind === 'sample') continue;
    const {left, right, bottom, top} = extent;
    if (x < left - reach || x > right + reach || y < bottom - reach || y > top + reach) continue;
    const distance = point ? Math.hypot(x - left, y - top) : strokeDistance(path, x, y, reach);
    if (!Number.isFinite(distance) && (right - left) * view.scale > cssW * 0.85) continue;
    const score = Math.min(distance / reach, 2) + (el.draggable === false ? 5 : 0);
    if (score < bestScore) {
      best = element;
      bestScore = score;
    }
  }
  if (!best) return null;
  let face,
    nearest = Infinity;
  for (const [id, path] of best.faces) {
    const distance = strokeDistance(path, x, y, 9 / view.scale);
    if (distance < nearest) {
      face = id;
      nearest = distance;
    }
  }
  return {el: best.el, face};
}

function niceStep(target) {
  const p = 10 ** Math.floor(Math.log10(target));
  return [1, 2, 5, 10].find(m => m * p >= target) * p || 10 * p;
}

function drawGrid() {
  const [x, y] = worldToPx(0, 0);
  const width = cssW,
    height = cssH;
  if (settings.grid) {
    const pitch = niceStep(64 / view.scale) * view.scale;
    // Start near the visible edge even when panned a long way from the origin.
    for (const divisor of [4, 1]) {
      const step = pitch / divisor;
      ctx.strokeStyle = divisor === 1 ? '#91b5ef1a' : '#93b7f00a';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let col = x % step; col < width; col += step) {
        const u = Math.round(col) + 0.5;
        ctx.moveTo(u, 0);
        ctx.lineTo(u, height);
      }
      for (let row = y % step; row < height; row += step) {
        const v = Math.round(row) + 0.5;
        ctx.moveTo(0, v);
        ctx.lineTo(width, v);
      }
      ctx.stroke();
    }
  }
  const axes = activeAxes();
  ctx.strokeStyle = '#7796be99';
  ctx.lineWidth = 1;
  ctx.setLineDash([6, 5]);
  ctx.beginPath();
  if (axes[1] !== 'z') {
    ctx.moveTo(0, Math.round(y) + 0.5);
    ctx.lineTo(width, Math.round(y) + 0.5);
  }
  if (axes[0] !== 'z') {
    ctx.moveTo(Math.round(x) + 0.5, 0);
    ctx.lineTo(Math.round(x) + 0.5, height);
  }
  ctx.stroke();
  ctx.setLineDash([]);
}

// Highlight the optic that was removed in the paired Raman control.
const comparedOptic = el =>
  scene.samplePaths && state.results.raman?.data?.insertion?.object === (el.objectId ?? Number(el.id));

function drawOptics() {
  const scale = view.scale;
  const [x, y] = worldToPx(0, 0);
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, -scale);
  ctx.lineJoin = 'round';
  for (const {panes, extent} of scene.elements) {
    if (!panes.length) continue;
    const glass = ctx.createLinearGradient(extent.left, 0, extent.right, 0);
    glass.addColorStop(0, '#83deff94');
    glass.addColorStop(0.25, '#57baff69');
    glass.addColorStop(0.6, '#3180ea42');
    glass.addColorStop(1, '#80cfff86');
    ctx.fillStyle = glass;
    for (const pane of panes) ctx.fill(pane);
  }

  if (settings.rays) {
    // Additive blending keeps coincident paths visible without displacing
    // them. Isolating a wavelength changes only what is drawn.
    ctx.globalCompositeOperation = 'lighter';
    const only = settings.wavelength;
    ctx.globalAlpha = only || scene.groups.length <= 1 ? 0.94 : Math.max(0.32, 1.38 / scene.groups.length);
    ctx.lineWidth = 1.2 / scale;
    for (const {wave, path, colour} of scene.groups) {
      if (only !== null && wave !== only) continue;
      ctx.strokeStyle = colour ?? waveColour(wave);
      ctx.stroke(path);
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  for (const {el, path, point, extent, faces} of scene.elements) {
    const selected = isSelectedElement(el),
      hover = hoveredId === el.id;
    const colour = comparedOptic(el) ? '#95ec98' : (PART_COLOURS[el.kind] ?? PART_COLOURS.other);
    const stroke = hover ? '#ffffff' : selected ? '#99e5ff' : colour;
    if (point) {
      ctx.fillStyle = stroke;
      ctx.beginPath();
      ctx.arc(extent.left, extent.top, 4 / scale, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    if (el.kind === 'mount') ctx.setLineDash([5 / scale, 4 / scale]);
    if (selected || hover) {
      ctx.lineWidth = 6 / scale;
      ctx.strokeStyle = '#53bfff33';
      ctx.stroke(path);
    }
    const face = (hover && faces.get(hoveredFace)) || faces.get(state.selected?.id);
    ctx.strokeStyle = face ? colour : stroke;
    ctx.lineWidth = ((selected || hover) && !face ? 2 : el.kind === 'mount' ? 1 : 1.55) / scale;
    ctx.stroke(path);
    if (face) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 2.4 / scale;
      ctx.stroke(face);
    }
    if (el.kind === 'mount') ctx.setLineDash([]);
    if (el.stop) {
      ctx.strokeStyle = PART_COLOURS.stop;
      ctx.lineWidth = 1.8 / scale;
      ctx.beginPath();
      for (const [tx, ty, sign] of [
        [extent.topX, extent.top, 1],
        [extent.bottomX, extent.bottom, -1],
      ]) {
        const tick = ty + (sign * 8) / scale;
        ctx.moveTo(tx, ty);
        ctx.lineTo(tx, tick);
        ctx.moveTo(tx - 4 / scale, tick);
        ctx.lineTo(tx + 4 / scale, tick);
      }
      ctx.stroke();
    }
  }
  ctx.restore();
}

function drawLabels() {
  ctx.font = '500 12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const {el, extent} of scene.elements) {
    if (!el.label) continue;
    const [x0, y0] = worldToPx(extent.left, extent.top);
    const [x1, y1] = worldToPx(extent.right, extent.bottom);
    const cx = (x0 + x1) / 2;
    if (cx < 0 || cx > cssW || y1 < 0 || y0 > cssH) continue;
    const objectName =
      scene.samplePaths &&
      state.description?.objects?.find(o => o.id === (el.objectId ?? Number(el.id)))?.name;
    const suffix =
      objectName ||
      (el.kind === 'lens'
        ? el.material
        : el.kind === 'detector'
          ? 'Detector'
          : el.kind === 'source'
            ? 'Source'
            : '');
    const name = el.kind === 'image' ? 'Image plane' : el.label + (suffix ? `  ·  ${suffix}` : '');
    const width = Math.min(cssW - 16, ctx.measureText(name).width + 16);
    const centre = Math.max(8, Math.min(cssW - 8 - width, cx - width / 2));
    const offset = el.stop ? 28 : 20;
    const sideY = Math.max(70, y0 + 8);
    // A tilted plate can have its high and low points at opposite
    // corners. Anchor a label to the actual edge and slide it, keeping
    // that edge under the label, before allowing a more distant callout.
    const bottomX = worldToPx(extent.bottomX, extent.bottom)[0];
    const topX = worldToPx(extent.topX, extent.top)[0];
    const vertical = scene.samplePaths
      ? [
          [centre, y0 - offset, topX, y0],
          [bottomX - width / 2, y1 + offset, bottomX, y1],
          [topX - width + 14, y0 - offset, topX, y0],
          [bottomX - width + 14, y1 + offset, bottomX, y1],
          [topX - 14, y0 - offset, topX, y0],
          [bottomX - 14, y1 + offset, bottomX, y1],
          [topX - width / 2, y0 - offset - 27, topX, y0],
          [bottomX - width / 2, y1 + offset + 27, bottomX, y1],
        ]
      : [
          [centre, y0 - offset],
          [centre, y1 + offset],
        ];
    const place = [...vertical, [x1 + 8, sideY], [x0 - 8 - width, sideY]].find(
      ([x, y]) =>
        x >= 8 &&
        x + width <= cssW - 8 &&
        y >= 70 &&
        y <= cssH - (scene.samplePaths ? 57 : 66) &&
        !labels.some(l => x < l.right + 4 && x + width > l.left - 4 && y - 15 < l.bottom && y + 15 > l.top),
    );
    if (!place) continue;
    const [left, y, tipX, tipY] = place;
    const compared = comparedOptic(el);
    if (Number.isFinite(tipX) && Number.isFinite(tipY)) {
      ctx.beginPath();
      ctx.strokeStyle = compared ? '#95ec98' : '#7395b9';
      ctx.lineWidth = 1;
      ctx.moveTo(tipX, tipY);
      ctx.lineTo(Math.max(left + 8, Math.min(left + width - 8, tipX)), y + Math.sign(tipY - y) * 11);
      ctx.stroke();
    }
    labels.push({left, right: left + width, top: y - 11, bottom: y + 11, el});
    const selected = isSelectedElement(el) || hoveredId === el.id;
    ctx.fillStyle = selected ? '#184165' : compared ? '#193f3c' : '#1c2c45';
    ctx.strokeStyle = selected ? '#4980ad' : compared ? '#5d9874' : '#354b68';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(left, y - 11, width, 22, 5);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = selected ? '#c3eeff' : compared ? '#c7ffce' : '#d6e5f7';
    ctx.fillText(name, left + width / 2, y + 0.5, width - 12);
  }
}

function drawScale() {
  const mm = niceStep((cssW < 540 ? 24 : 42) / view.scale);
  const span = mm * view.scale;
  const base = cssH - 17.5;
  const x = 16.5;
  ctx.strokeStyle = '#9bb0c9';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x, base - 4);
  ctx.lineTo(x, base);
  ctx.lineTo(x + span, base);
  ctx.lineTo(x + span, base - 4);
  ctx.stroke();
  ctx.font = '10px ui-monospace, Menlo, monospace';
  ctx.fillStyle = '#bdcde3';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'bottom';
  ctx.fillText(`${fmt(mm, 4)} mm`, x, base - 6);
}

export function paint() {
  if (pendingPaint) cancelAnimationFrame(pendingPaint);
  pendingPaint = 0;
  if (!ctx || !cssW || !cssH) return;
  labels.length = 0;
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  drawGrid();
  if (scene) {
    drawOptics();
    if (settings.labels) drawLabels();
  }
  if (cssW > 290 && cssH >= 130) drawScale();
  ctx.restore();
}

function schedulePaint() {
  if (!pendingPaint && cssW && cssH) pendingPaint = requestAnimationFrame(paint);
}

function buildSeqDragPlan(el) {
  const surfaces = state.description?.surfaces;
  if (!surfaces?.length) return null;
  const N = surfaces.length - 1;
  let first = -1,
    last = -1;

  if (el.kind === 'image' || el.id === 'image') {
    first = N;
    last = N;
  } else if (Array.isArray(el.surfaceIds) && el.surfaceIds.length) {
    const idxs = el.surfaceIds.map(id => surfaces.findIndex(s => s.id === id)).filter(i => i >= 0);
    if (!idxs.length) return null;
    first = Math.min(...idxs);
    last = Math.max(...idxs);
  } else {
    const idx = surfaces.findIndex(s => s.id === el.id);
    if (idx < 0) return null;
    first = idx;
    last = idx;
    // If grabbing the front surface of a glass element, slide the entire lens element.
    if (first > 0 && first < N && !isAir(surfaces[first].material) && !isMirror(surfaces[first].material)) {
      while (last < N - 1 && !isAir(surfaces[last].material) && !isMirror(surfaces[last].material)) {
        last++;
      }
    }
  }
  if (first <= 0) return null; // OBJ surface is not draggable

  const startThick = surfaces.map(s => s.thickness);
  return {
    first,
    last,
    N,
    ids: surfaces.map(s => s.id),
    startThick,
    label: el.label || el.id,
  };
}

function computeSeqEdits(plan, dz) {
  const {first, last, N, ids, startThick} = plan;
  const MIN_T = 0.1 / unitScale();

  // Image plane: adjust preceding air gap directly.
  if (first === N) {
    const prev = N - 1;
    const t0 = startThick[prev];
    if (typeof t0 !== 'number') return null;
    const nextT = t0 >= 0 ? Math.max(MIN_T, t0 + dz) : Math.min(-MIN_T, t0 + dz);
    return {
      edits: [{target: 'surface', id: ids[prev], thickness: round4(nextT)}],
      callout: `${ids[prev]} t = ${(nextT * unitScale()).toFixed(2)} mm`,
    };
  }

  const prev = first - 1;
  const tPrev0 = startThick[prev];
  const tLast0 = last < N ? startThick[last] : null;

  // Finite preceding gap: slide element between prev and last (keeping total track steady).
  if (typeof tPrev0 === 'number') {
    if (typeof tLast0 === 'number') {
      let lo = -Infinity,
        hi = Infinity;
      if (tPrev0 >= 0) lo = Math.max(lo, MIN_T - tPrev0);
      else hi = Math.min(hi, -MIN_T - tPrev0);
      if (tLast0 >= 0) hi = Math.min(hi, tLast0 - MIN_T);
      else lo = Math.max(lo, tLast0 + MIN_T);
      const cdz = Math.max(lo, Math.min(hi, dz));
      const nextPrev = round4(tPrev0 + cdz);
      const nextLast = round4(tLast0 - cdz);
      return {
        edits: [
          {target: 'surface', id: ids[prev], thickness: nextPrev},
          {target: 'surface', id: ids[last], thickness: nextLast},
        ],
        callout: `${plan.label} ΔZ = ${cdz >= 0 ? '+' : ''}${(cdz * unitScale()).toFixed(2)} mm`,
      };
    }
    const nextPrev = tPrev0 >= 0 ? Math.max(MIN_T, tPrev0 + dz) : Math.min(-MIN_T, tPrev0 + dz);
    return {
      edits: [{target: 'surface', id: ids[prev], thickness: round4(nextPrev)}],
      callout: `${ids[prev]} t = ${(nextPrev * unitScale()).toFixed(2)} mm`,
    };
  }

  // Infinite object distance (s0.thickness === 'Infinity'): adjust trailing air gap to shift focus.
  if (typeof tLast0 === 'number') {
    const nextLast = tLast0 >= 0 ? Math.max(MIN_T, tLast0 - dz) : Math.min(-MIN_T, tLast0 - dz);
    return {
      edits: [{target: 'surface', id: ids[last], thickness: round4(nextLast)}],
      callout: `${ids[last]} t = ${(nextLast * unitScale()).toFixed(2)} mm`,
    };
  }
  return null;
}

function selectElement(el, face) {
  if (!el) return;
  if (mode() === 'NSC') {
    const id = el.objectId ?? (Number.isInteger(Number(el.id)) ? Number(el.id) : null);
    if (id !== null) select({kind: 'object', id});
  } else {
    const sid = face ?? el.surfaceIds?.[0] ?? el.id;
    if (sid) select({kind: 'surface', id: sid});
  }
}

function zoomTo(scale, [u, v], px, py) {
  view.scale = Math.max(1e-6, Math.min(1e6, scale));
  pan(u - (px - cssW / 2) / view.scale, v + (py - cssH / 2) / view.scale);
}

function zoom(factor, px = cssW / 2, py = cssH / 2) {
  if (!dragState) zoomTo(view.scale * factor, pxToWorld(px, py), px, py);
}

function pan(cx, cy) {
  view.cx = cx;
  view.cy = cy;
  view.autoFit = false;
  schedulePaint();
}

function fit() {
  fitToFrame();
  schedulePaint();
}

function finishDrag(cancel = false) {
  const finished = dragState;
  if (!finished) return;
  dragState = null;
  dragCallout = '';
  controls.holder.classList.remove('drag');
  if (finished.lastEdits && finished.baseDesignId === state.designId) {
    requestLiveFrame({
      designId: finished.baseDesignId,
      edits: cancel ? undefined : finished.lastEdits,
      commit: !cancel,
    }).then(reply => {
      if (cancel || reply.ok || state.designId !== finished.baseDesignId) return;
      // Discard any successful intermediate preview if the final edit failed.
      toast(reply.error?.message ?? 'Could not move the selected part.', true);
      if (!dragState) requestLiveFrame();
    });
  }
  updateStatus();
}

function attachCanvasEvents(el) {
  const touches = new Map();
  let pinch = null;
  const twoFingers = () => {
    const [a, b] = touches.values();
    const rect = el.getBoundingClientRect();
    return {
      px: (a.clientX + b.clientX) / 2 - rect.left,
      py: (a.clientY + b.clientY) / 2 - rect.top,
      span: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
    };
  };
  el.addEventListener(
    'wheel',
    e => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const delta = e.deltaMode === 0 ? e.deltaY : e.deltaY * 20;
      zoom(Math.exp(-delta * (e.ctrlKey ? 0.008 : 0.0015)), e.clientX - rect.left, e.clientY - rect.top);
    },
    {passive: false},
  );
  el.addEventListener('dblclick', fit);
  el.addEventListener('keydown', e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (dragState) {
      if (e.key === 'Escape') finishDrag(true);
      else return;
    } else if (e.key === '+' || e.key === '=') zoom(1.25);
    else if (e.key === '-') zoom(0.8);
    else if (e.key === '0') fit();
    else if (e.key === 'ArrowLeft') pan(view.cx - 32 / view.scale, view.cy);
    else if (e.key === 'ArrowRight') pan(view.cx + 32 / view.scale, view.cy);
    else if (e.key === 'ArrowUp') pan(view.cx, view.cy + 32 / view.scale);
    else if (e.key === 'ArrowDown') pan(view.cx, view.cy - 32 / view.scale);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });

  el.addEventListener('pointerdown', e => {
    if (e.pointerType === 'touch') {
      if (touches.size >= 2) return;
      touches.set(e.pointerId, e);
      if (touches.size === 2) {
        // A two-finger gesture must not commit an accidental one-finger edit.
        finishDrag(true);
        el.setPointerCapture(e.pointerId);
        const {px, py, span} = twoFingers();
        pinch = {world: pxToWorld(px, py), span, scale: view.scale};
        return;
      }
    }
    if (e.button !== 0 || !e.isPrimary || dragState) return;
    const rect = el.getBoundingClientRect();
    const pick = hitTestElement(e.clientX - rect.left, e.clientY - rect.top);
    const hit = pick?.el;
    const start = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      baseDesignId: state.designId,
    };
    el.setPointerCapture(e.pointerId);
    controls.holder.classList.add('drag');
    if (hit) {
      selectElement(hit, pick.face);
      if (hit.draggable !== false) {
        if (mode() === 'NSC') {
          const objId = hit.objectId ?? Number(hit.id);
          const obj = state.description?.objects?.find(o => o.id === objId);
          if (Array.isArray(obj?.position)) {
            dragState = {...start, kind: 'nsc', objId, startPos: [...obj.position]};
            return;
          }
        } else {
          const plan = buildSeqDragPlan(hit);
          if (plan) {
            dragState = {...start, kind: 'seq', plan};
            return;
          }
        }
      }
    }
    dragState = {...start, kind: 'pan', startCx: view.cx, startCy: view.cy};
  });

  el.addEventListener('pointermove', e => {
    if (e.pointerType === 'touch') {
      if (!touches.has(e.pointerId)) return;
      touches.set(e.pointerId, e);
      if (pinch) {
        const {px, py, span} = twoFingers();
        zoomTo((pinch.scale * span) / pinch.span, pinch.world, px, py);
        return;
      }
      if (!dragState) return;
    }
    if (!dragState) {
      const rect = el.getBoundingClientRect();
      const hit = hitTestElement(e.clientX - rect.left, e.clientY - rect.top);
      const nextHover = hit && hit.el.draggable !== false ? hit.el.id : null;
      if (nextHover !== hoveredId || (hit?.face ?? null) !== hoveredFace) {
        hoveredId = nextHover;
        hoveredFace = hit?.face ?? null;
        controls.holder.classList.toggle('hover-el', nextHover !== null);
        schedulePaint();
      }
      return;
    }
    if (e.pointerId !== dragState.pointerId) return;
    const dxPx = e.clientX - dragState.startX;
    const dyPx = e.clientY - dragState.startY;
    if (dragState.kind === 'pan') {
      pan(dragState.startCx - dxPx / view.scale, dragState.startCy + dyPx / view.scale);
      return;
    }
    const distance = dragState.kind === 'seq' ? Math.abs(dxPx) : Math.hypot(dxPx, dyPx);
    if (!dragState.lastEdits && distance < (e.pointerType === 'touch' ? 5 : 1.5)) return;

    // Frames are in mm, while edit fields use the design's length unit.
    const axes = activeAxes();
    const [au, av] = axes.map(a => AXIS[a]);
    let du = dxPx / (view.scale * unitScale());
    let dv = -dyPx / (view.scale * unitScale());
    if (dragState.kind === 'nsc') {
      if (e.shiftKey) {
        if (au === 2) dv = 0;
        else if (av === 2) du = 0;
        else if (Math.abs(du) >= Math.abs(dv)) dv = 0;
        else du = 0;
      }
      const pos = [...dragState.startPos];
      pos[au] = round4(pos[au] + du);
      pos[av] = round4(pos[av] + dv);
      dragState.lastEdits = [{target: 'object', id: dragState.objId, position: pos}];
      dragCallout = `Object ${dragState.objId}   ${axes[0].toUpperCase()} ${pos[au]}   ${axes[1].toUpperCase()} ${pos[av]} ${state.description.units.length.toLowerCase()}`;
    } else {
      const result = computeSeqEdits(dragState.plan, du);
      if (!result) return;
      dragState.lastEdits = result.edits;
      dragCallout = result.callout;
    }
    requestLiveFrame({designId: dragState.baseDesignId, edits: dragState.lastEdits, commit: false});
    updateStatus();
  });

  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    el.addEventListener(event, e => {
      if (touches.delete(e.pointerId)) pinch = null;
      if (dragState?.pointerId === e.pointerId) finishDrag(event !== 'pointerup');
    });
  }
  el.addEventListener('pointerleave', () => {
    if (!dragState && hoveredId !== null) {
      hoveredId = null;
      hoveredFace = null;
      controls.holder.classList.remove('hover-el');
      schedulePaint();
    }
  });
}

function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

function updateStatus() {
  if (!controls) return;
  const {status, connection, count, notice} = controls;
  const ready = scene?.designId === state.designId;
  const statusText = !isLiveConnected()
    ? 'Connecting…'
    : currentError
      ? 'Paused'
      : ready
        ? scene?.samplePaths
          ? 'Snapshot'
          : 'Live'
        : 'Tracing…';
  if (connection.textContent !== statusText) {
    connection.textContent = statusText;
    status.classList.toggle('connected', statusText === 'Live');
  }
  const total = scene?.samplePaths?.length ?? scene?.frame.rays?.count ?? 0;
  const visible = scene?.groups.find(g => g.wave === settings.wavelength)?.count;
  setText(
    count,
    !ready || currentError
      ? ''
      : !settings.rays
        ? 'Rays off'
        : `${scene?.samplePaths ? 'Raman · ' : ''}${visible === undefined ? total : `${visible} / ${total}`} paths`,
  );
  const message = currentError || dragCallout;
  setText(notice, message);
  notice.hidden = !message;
  notice.classList.toggle('failed', !!currentError);
}

const waveLabel = wave => `${fmt(wave * 1000, 5)} nm`;

function updateWaves() {
  const {spectrum} = controls;
  const waves = scene?.groups.map(g => g.wave) ?? [];
  spectrum.hidden = !settings.rays || !waves.length || !!currentError;
  if (spectrum.hidden) return;
  if (!waves.includes(settings.wavelength)) settings.wavelength = null;
  const key = (scene?.samplePaths ? 'raman:' : '') + waves.join(',');
  if (spectrum.dataset.key === key) return;
  spectrum.dataset.key = key;
  spectrum.replaceChildren();
  spectrum.classList.toggle('many', waves.length > 3);
  const items = [[null, 'All'], ...waves.map(w => [w, waveLabel(w)])];
  const choose = wave => {
    settings.wavelength = wave;
    mark();
    updateStatus();
    schedulePaint();
  };
  const dropdown = selectInput(
    items.map(([wave, name]) => [wave ?? 'all', wave === null ? 'All λ' : name]),
    settings.wavelength ?? 'all',
    value => choose(value === 'all' ? null : Number(value)),
    {'aria-label': 'Wavelength displayed in layout'},
  );
  const buttons = (waves.length > 3 ? [] : items).map(([wave, name]) => {
    const title = wave === null ? 'Show all wavelengths in layout' : `Show only ${name} in layout`;
    const dot =
      wave === null
        ? null
        : h('span', {
            class: 'vp-swatch',
            style: `--wave:${scene?.groups.find(g => g.wave === wave)?.colour ?? waveColour(wave)}`,
          });
    return h('button', {title, 'aria-label': title, onClick: () => choose(wave)}, dot, name);
  });
  const mark = () => {
    dropdown.value = String(settings.wavelength ?? 'all');
    buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(settings.wavelength === items[i][0])));
    spectrum.classList.toggle('filtered', settings.wavelength !== null);
  };
  if (waves.length === 1) {
    spectrum.append(
      h('span', {class: 'vp-swatch', style: `--wave:${waveColour(waves[0])}`}),
      waveLabel(waves[0]),
    );
  } else {
    spectrum.append(dropdown, ...buttons);
    mark();
  }
}

function syncOptions() {
  // Keep the sampled paths in every frame. Otherwise a frame requested
  // while hidden can erase the rays just after the user turns them back on.
  setLiveOptions({axes: activeAxes(), nscRays: settings.nscRays});
}

function showFrame(frame, meta) {
  if (!controls || meta.designId !== state.designId || frame.mode !== mode() || frame === scene?.frame)
    return;
  const first = !scene;
  currentError = null;
  scene = project(frame, meta.isPreview);
  if (first) fitToFrame();
  updateWaves();
  updateStatus();
  schedulePaint();
}

onLiveFrame(showFrame);
onLiveError(err => {
  currentError = err?.message ?? 'Live preview failed';
  // Never leave an earlier design visible as the result of a failed trace.
  if (scene?.designId !== state.designId) scene = null;
  if (controls) {
    updateStatus();
    updateWaves();
    schedulePaint();
  }
});

onLiveStatus(connected => {
  updateStatus();
  if (connected && controls && state.designId && scene?.designId !== state.designId) requestLiveFrame();
});
subscribe(kind => {
  if (kind === 'select') schedulePaint();
  if (
    (kind === 'panel' || kind === 'result') &&
    controls &&
    scene?.designId === state.designId &&
    scene &&
    !scene.preview &&
    scene.samplePaths !== ramanPaths()
  ) {
    scene = project(scene.frame);
    updateWaves();
    updateStatus();
    schedulePaint();
  }
});

async function saveSvg() {
  if (!state.designId) return;
  try {
    const r = await call(
      'layout',
      {
        designId: state.designId,
        axes: activeAxes(),
        rays: settings.rays,
        labels: settings.labels,
        width: Math.max(300, Math.min(4000, Math.round(cssW || 900))),
      },
      'layout (SVG)',
    );
    download(
      `${(state.description?.name || 'layout').replace(/[^\w.-]+/g, '_')}-layout.svg`,
      r.svg,
      'image/svg+xml',
    );
  } catch (err) {
    toast(`Save SVG failed: ${err.message}`, true);
  }
}

function action(glyph, label, onClick, text = '') {
  return h('button', {title: label, 'aria-label': label, onClick}, icon(glyph), text || null);
}

function layer(key, glyph, label, withText = true) {
  const button = action(
    glyph,
    label,
    () => {
      settings[key] = !settings[key];
      mark();
      if (key === 'rays') {
        updateWaves();
        updateStatus();
      }
      schedulePaint();
    },
    withText ? h('span', {}, label) : '',
  );
  const mark = () => {
    button.setAttribute('aria-pressed', String(settings[key]));
    button.title = `${settings[key] ? 'Hide' : 'Show'} ${label.toLowerCase()}`;
  };
  mark();
  return button;
}

function makeControls() {
  canvas = h('canvas', {
    class: 'viewport-canvas',
    tabindex: '0',
    'aria-label': 'Optical layout. Use arrow keys to pan, plus and minus to zoom, and zero to fit.',
  });
  ctx = canvas.getContext('2d');
  attachCanvasEvents(canvas);
  const connection = h('span', {class: 'vp-connection', role: 'status'});
  const count = h('span', {class: 'vp-count'});
  const status = h('div', {class: 'vp-status'}, connection, count);
  status.addEventListener('pointerenter', () => {
    const stats = getLiveStats();
    status.title =
      isLiveConnected() && scene
        ? `Drawn paths from the live preview · ${stats.frameMs.toFixed(1)} ms round trip · ${stats.preparation}`
        : 'Waiting for the local live preview';
  });
  const notice = h('div', {class: 'vp-notice', role: 'status', hidden: true});
  const spectrum = h('div', {
    class: 'vp-spectrum',
    role: 'group',
    'aria-label': 'Displayed wavelengths only',
    hidden: true,
  });
  const axisText = h('span', {});
  const projection = selectInput(
    [
      ['z,y', 'Z across, Y up'],
      ['z,x', 'Z across, X up'],
      ['x,z', 'X across, Z up'],
      ['y,z', 'Y across, Z up'],
      ['x,y', 'X across, Y up'],
    ],
    settings.axes.NSC,
    value => {
      settings.axes.NSC = value;
      updateProjection();
      syncOptions();
      if (scene) scene = project(scene.frame, scene.preview);
      fit();
    },
    {'aria-label': 'Projection'},
  );
  const chevron = icon('chevronDown', 13);
  const axes = h('div', {class: 'vp-axes'}, axisText, chevron, projection);
  const updateProjection = () => {
    const sequential = mode() === 'SEQ';
    projection.hidden = sequential;
    chevron.style.display = sequential ? 'none' : '';
    axes.classList.toggle('selectable', !sequential);
    const [x, y] = activeAxes().map(a => a.toUpperCase());
    setText(axisText, `${x} →  ${y} ↑`);
    axes.title = sequential ? 'Meridional plane · Z across, Y up' : 'Change projection';
  };

  const samples = h(
    'label',
    {},
    'Live rays',
    selectInput(
      [
        ['2000', '2k'],
        ['10000', '10k'],
        ['25000', '25k'],
      ],
      settings.nscRays,
      value => {
        settings.nscRays = Number(value);
        syncOptions();
        requestLiveFrame();
      },
    ),
  );
  const optionsButton = action('more', 'Layout options', () => toggleOptions(options.hidden));
  const options = h(
    'div',
    {class: 'vp-menu', hidden: true},
    samples,
    action(
      'refresh',
      'Redraw',
      () => {
        toggleOptions(false);
        requestLiveFrame();
      },
      'Redraw',
    ),
    action(
      'download',
      'Save SVG',
      () => {
        toggleOptions(false);
        saveSvg();
      },
      'Save SVG',
    ),
    h(
      'div',
      {class: 'vp-hints'},
      'Drag a part to move it. Hold Shift to lock the axis. Drag the canvas to pan, scroll or pinch to zoom, and double-click to fit.',
    ),
    h(
      'div',
      {class: 'vp-hints'},
      'Wavelength filters affect only the preview. SVG export uses the full spectrum when rays are on.',
    ),
  );
  const toggleOptions = (open, focus = true) => {
    options.hidden = !open;
    optionsButton.setAttribute('aria-expanded', String(open));
    if (!open && focus) optionsButton.focus();
  };
  const more = h('div', {class: 'vp-more'}, optionsButton, options);
  toggleOptions(false, false);
  more.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !options.hidden) {
      e.stopPropagation();
      toggleOptions(false);
    }
  });
  more.addEventListener('focusout', e => {
    if (e.relatedTarget && !more.contains(e.relatedTarget)) toggleOptions(false, false);
  });
  document.addEventListener('pointerdown', e => {
    if (!options.hidden && !more.contains(e.target)) toggleOptions(false, false);
  });
  const layers = h(
    'div',
    {class: 'vp-tools vp-layers', role: 'group', 'aria-label': 'Layout visibility'},
    layer('rays', 'rays', 'Rays'),
    layer('labels', 'tag', 'Labels'),
    layer('grid', 'grid', 'Grid', false),
    more,
  );
  const zooms = h(
    'div',
    {class: 'vp-tools vp-zoom', role: 'group', 'aria-label': 'Zoom'},
    action('minus', 'Zoom out', () => zoom(0.8)),
    action('plus', 'Zoom in', () => zoom(1.25)),
    action('fit', 'Fit to view', fit),
  );
  const holder = h(
    'div',
    {class: 'viewport'},
    canvas,
    h('div', {class: 'vp-header'}, status, axes, layers),
    spectrum,
    zooms,
    notice,
  );
  resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(holder);
  window.addEventListener('resize', resize);
  return {holder, connection, count, status, notice, spectrum, samples, updateProjection};
}

export const viewportPanel = {
  id: 'viewport',
  title: 'Layout',
  flush: true,
  on: ['design'],
  update(body, kind) {
    if (kind === 'design') this.render(body);
    return true;
  },
  render(body) {
    controls ??= makeControls();
    if (controls.holder.parentElement !== body) body.replaceChildren(controls.holder);
    if (dragState && dragState.baseDesignId !== state.designId) finishDrag(true);
    if (view.doc !== state.document) {
      view.doc = state.document;
      view.autoFit = true;
      scene = null;
      hoveredId = null;
      hoveredFace = null;
      settings.wavelength = null;
      controls.spectrum.dataset.key = '';
      controls.holder.classList.remove('hover-el');
      schedulePaint();
    }
    controls.samples.hidden = mode() !== 'NSC';
    controls.updateProjection();
    syncOptions();
    connectLive();
    const cached = getLastLiveFrame();
    const meta = getLastLiveMeta();
    if (cached && getLastLiveDesignId() === state.designId && cached.mode === mode() && !meta?.isPreview) {
      showFrame(cached, meta);
    } else {
      currentError = null;
      updateStatus();
      if (!scene) updateWaves();
      requestLiveFrame();
    }
  },
};
