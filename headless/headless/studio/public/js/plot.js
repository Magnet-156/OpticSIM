// Resolution-independent charts and reusable canvas renderers for Studio.
import {fmt, h} from './ui.js';

const NS = 'http://www.w3.org/2000/svg';
const s = (tag, attrs = {}, ...children) => {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...children);
  return el;
};

const chartColour = name => `var(--chart-${name})`;
export const COLOURS = ['blue', 'teal', 'orange', 'violet', 'red', 'cyan', 'gold', 'green'].map(chartColour);

// Match the layout's spectral bands. Analysis colours follow the panel theme.
const spectrum = [
  // upper bound in nm, layout colour, analysis colour name
  [440, '#8a6cff', 'violet'],
  [490, '#4f8dff', 'blue'],
  [510, '#3cc7c7', 'cyan'],
  [580, '#6fd16f', 'green'],
  [600, '#e6d24f', 'gold'],
  [650, '#f09a3e', 'orange'],
  [750, '#e2554b', 'red'],
  [Infinity, '#b5403a', 'infrared'],
];
function band(um) {
  const nm = um * 1000;
  for (const row of spectrum) if (nm < row[0]) return row;
  return spectrum.at(-1);
}
export const waveColour = um => band(um)[1];
export const plotColour = um => chartColour(band(um)[2]);

// Canvas cannot use var() as a fill. Resolve its palette once per theme.
let palette;
function spotPalette() {
  const root = document.documentElement;
  const theme = root.dataset.theme;
  if (!palette || theme !== palette.theme) {
    const style = getComputedStyle(root);
    const read = name => style.getPropertyValue('--' + name).trim();
    palette = {
      theme,
      background: read('panel'),
      title: read('text'),
      text: read('label'),
      axis: read('chart-axis'),
      grid: read('chart-grid'),
      dots: Object.fromEntries(spectrum.map(([, , name]) => [name, read('chart-' + name)])),
    };
  }
  return palette;
}

function nice(lo, hi, n = 5) {
  const span = hi - lo || Math.abs(hi) || 1,
    step0 = span / n,
    p = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 5, 10].map(m => m * p).find(v => v >= step0);
  const ticks = [];
  const first = Math.ceil(lo / step);
  for (let i = 0; i <= n; i++) {
    const v = (first + i) * step;
    if (v <= hi + 1e-12 * span) ticks.push(+v.toPrecision(12));
  }
  return ticks;
}
const label = v => String(+v.toPrecision(4));

/** Keep labels outside the data rectangle, even with many fields or wavelengths. */
export function plotLegend(series) {
  return h(
    'div',
    {class: 'plot-legend'},
    series
      .filter(sr => sr.label)
      .map(sr =>
        h(
          'span',
          {},
          h('i', {
            'aria-hidden': 'true',
            class: sr.mode === 'line' ? (sr.dash ? 'dashed' : 'solid') : 'dot',
            style: `color:${sr.colour}`,
          }),
          sr.label,
        ),
      ),
  );
}

// A keyboard or pointer selects an actual sample, without interpolating across missing rays.
function addProbe(host, svg, series, X, width, top, bottom, xLabel, yLabel) {
  const byX = new Map();
  for (const sr of series) {
    for (const [x, y] of sr.points) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      if (!byX.has(x)) byX.set(x, []);
      byX.get(x).push(`${sr.label ?? yLabel}  ${fmt(y)}`);
    }
  }
  const xs = [...byX.keys()].sort((a, b) => a - b);
  if (!xs.length) return;
  const guide = s('line', {class: 'plot-cursor', y1: top, y2: bottom, visibility: 'hidden'});
  const readout = h('output', {class: 'plot-readout', hidden: true});
  svg.append(guide);
  host.append(readout);
  host.tabIndex = 0;
  host.setAttribute('role', 'group');
  host.setAttribute('aria-label', `${yLabel} by ${xLabel}. Use the arrow keys to inspect samples.`);
  let sample = -1;
  const show = index => {
    if (index === sample) return;
    sample = index;
    const x = xs[index],
      px = X(x);
    guide.setAttribute('x1', px);
    guide.setAttribute('x2', px);
    guide.setAttribute('visibility', 'visible');
    readout.classList.toggle('at-left', px > width / 2);
    readout.hidden = false;
    readout.textContent = [`${xLabel}  ${fmt(x)}`, ...byX.get(x)].join('\n');
  };
  const hide = () => {
    sample = -1;
    guide.setAttribute('visibility', 'hidden');
    readout.hidden = true;
  };
  host.addEventListener('pointermove', e => {
    const rect = svg.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * width;
    let best = 0;
    for (let i = 1; i < xs.length; i++) if (Math.abs(X(xs[i]) - x) < Math.abs(X(xs[best]) - x)) best = i;
    show(best);
  });
  host.addEventListener('pointerleave', hide);
  host.addEventListener('focus', () => show(0));
  host.addEventListener('blur', hide);
  host.addEventListener('keydown', e => {
    if (e.key === 'Escape' && sample >= 0) {
      e.preventDefault();
      return hide();
    }
    if (e.key === 'ArrowLeft') show(Math.max(0, sample - 1));
    else if (e.key === 'ArrowRight') show(Math.min(xs.length - 1, sample + 1));
    else if (e.key === 'Home') show(0);
    else if (e.key === 'End') show(xs.length - 1);
    else return;
    e.preventDefault();
  });
}

/** series: [{points: [[x, y]...], colour, mode: 'dots'|'line', label}] */
export function chart(
  series,
  {width = 360, height = 220, xLabel = '', yLabel = '', square = false, xRange, yRange, title} = {},
) {
  let x0 = Infinity,
    x1 = -Infinity,
    y0 = Infinity,
    y1 = -Infinity;
  for (const sr of series) {
    for (const [x, y] of sr.points) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
    }
  }
  if (!Number.isFinite(x0)) return h('div', {class: 'empty'}, title ? `${title} · No samples` : 'No samples');
  if (xRange) [x0, x1] = xRange;
  if (yRange) [y0, y1] = yRange;
  if (square) {
    const cx = (x0 + x1) / 2,
      cy = (y0 + y1) / 2,
      r = (Math.max(x1 - x0, y1 - y0) / 2 || 1) * 1.08;
    [x0, x1, y0, y1] = [cx - r, cx + r, cy - r, cy + r];
  }
  if (x0 === x1) {
    x0 -= 1;
    x1 += 1;
  }
  if (y0 === y1) {
    const pad = Math.abs(y0) * 0.1 || 1;
    y0 -= pad;
    y1 += pad;
  }

  const yt = nice(y0, y1);
  const m = {l: Math.max(43, 21 + Math.max(0, ...yt.map(t => label(t).length)) * 6.5), r: 20, t: 9, b: 35};
  let W = width - m.l - m.r,
    H = height - m.t - m.b;
  // A square data range also needs a square physical area for a true spot shape.
  if (square) {
    const side = Math.min(W, H);
    m.l += (W - side) / 2;
    m.t += (H - side) / 2;
    W = H = side;
  }
  const X = v => m.l + ((v - x0) / (x1 - x0)) * W,
    Y = v => m.t + ((y1 - v) / (y1 - y0)) * H;
  const name = [title, `${yLabel} by ${xLabel}`].filter(Boolean).join(', ');
  const svg = s('svg', {
    class: 'plot',
    viewBox: `0 0 ${width} ${height}`,
    width,
    height,
    role: 'img',
    'aria-label': name,
  });
  for (const t of nice(x0, x1, Math.max(2, Math.floor(W / 52)))) {
    svg.append(
      s('line', {class: t === 0 ? 'axis' : 'grid-line', x1: X(t), x2: X(t), y1: m.t, y2: m.t + H}),
      s('text', {x: X(t), y: m.t + H + 14, 'text-anchor': 'middle'}, label(t)),
    );
  }
  for (const t of yt) {
    svg.append(
      s('line', {class: t === 0 ? 'axis' : 'grid-line', x1: m.l, x2: m.l + W, y1: Y(t), y2: Y(t)}),
      s('text', {x: m.l - 5, y: Y(t) + 3, 'text-anchor': 'end'}, label(t)),
    );
  }
  svg.append(s('rect', {class: 'axis', x: m.l, y: m.t, width: W, height: H, fill: 'none'}));
  if (xLabel)
    svg.append(
      s('text', {class: 'plot-title', x: m.l + W / 2, y: height - 4, 'text-anchor': 'middle'}, xLabel),
    );
  if (yLabel)
    svg.append(
      s(
        'text',
        {
          class: 'plot-title',
          x: 10,
          y: m.t + H / 2,
          'text-anchor': 'middle',
          transform: `rotate(-90 10 ${m.t + H / 2})`,
        },
        yLabel,
      ),
    );

  for (const sr of series) {
    // Batch all hits in each series into one path, including dense spot traces.
    const line = sr.mode === 'line';
    let d = '',
      move = true;
    for (const [x, y] of sr.points) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        move = true;
        continue;
      }
      d += `${move ? 'M' : 'L'}${X(x).toFixed(2)},${Y(y).toFixed(2)}${line ? '' : 'h0'}`;
      move = !line;
    }
    svg.append(
      s('path', {
        d,
        fill: 'none',
        stroke: sr.colour,
        'stroke-width': line ? (sr.width ?? 1.8) : 2 * (sr.radius ?? 1.6),
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        ...(sr.dash ? {'stroke-dasharray': sr.dash} : {}),
      }),
    );
  }
  const host = h('div', {class: 'plot-area'}, svg);
  if (series.some(sr => sr.mode === 'line'))
    addProbe(host, svg, series, X, width, m.t, m.t + H, xLabel, yLabel);
  return h(
    'figure',
    {class: 'plot-frame'},
    title ? h('figcaption', {}, title) : null,
    host,
    series.some(sr => sr.label) ? plotLegend(series) : null,
  );
}

/** Heat map of a 2D grid as the engine stores detector rows: row 0 is the most negative y and
 * column 0 the most negative x. Drawn with +y at the top and +x to the right. */
const HEAT_STOPS = [
  [0, [13, 8, 135]],
  [0.25, [126, 3, 168]],
  [0.5, [204, 71, 120]],
  [0.75, [248, 149, 64]],
  [1, [240, 249, 33]],
];
export function heatScale() {
  const colours = HEAT_STOPS.map(([v, rgb]) => `rgb(${rgb}) ${v * 100}%`);
  return h(
    'div',
    {class: 'heat-scale'},
    '0',
    h('i', {'aria-hidden': 'true', style: `background:linear-gradient(to right,${colours})`}),
    'Grid peak',
  );
}
const IS_LE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const packRGBA = (r, g, b, a = 255) =>
  IS_LE
    ? ((a & 255) << 24) | ((b & 255) << 16) | ((g & 255) << 8) | (r & 255)
    : ((r & 255) << 24) | ((g & 255) << 16) | ((b & 255) << 8) | (a & 255);

const BG_PIXEL = packRGBA(10, 12, 16, 255);
const HEAT_LUT = (() => {
  const lut = new Uint32Array(256);
  for (let idx = 0; idx < 256; idx++) {
    const t = idx / 255;
    let rgb = HEAT_STOPS[HEAT_STOPS.length - 1][1];
    for (let i = 1; i < HEAT_STOPS.length; i++) {
      if (t <= HEAT_STOPS[i][0]) {
        const [a, ca] = HEAT_STOPS[i - 1],
          [b, cb] = HEAT_STOPS[i],
          f = (t - a) / (b - a);
        rgb = [
          Math.round(ca[0] + f * (cb[0] - ca[0])),
          Math.round(ca[1] + f * (cb[1] - ca[1])),
          Math.round(ca[2] + f * (cb[2] - ca[2])),
        ];
        break;
      }
    }
    lut[idx] = packRGBA(rgb[0], rgb[1], rgb[2], 255);
  }
  return lut;
})();

/** Fast reusable detector heatmap renderer: accepts either a flat Float32Array (with nx, ny)
 * or a 2D number[][] grid. Reuses ImageData + Uint32Array view across frames (no per-pixel
 * allocations). Row 0 is most negative y (drawn at the bottom). */
export function renderHeatmapInto(
  canvas,
  grid,
  nx,
  ny,
  {scale = 3, maxWidth = 340, maxHeight = 176, responsive = false} = {},
) {
  const isFlat = ArrayBuffer.isView(grid);
  const cols = isFlat ? (nx ?? 0) : (grid?.[0]?.length ?? 0);
  const rows = isFlat ? (ny ?? 0) : (grid?.length ?? 0);
  if (!cols || !rows) return canvas;

  if (canvas.width !== cols) canvas.width = cols;
  if (canvas.height !== rows) canvas.height = rows;
  if (!canvas.className) canvas.className = 'heat';
  if (!responsive) {
    const fit = Math.min(scale, maxWidth / cols, maxHeight / rows);
    canvas.style.width = `${Math.max(1, Math.round(cols * fit))}px`;
    canvas.style.height = 'auto';
  }

  let cache = canvas._owbHeat;
  if (!cache || cache.nx !== cols || cache.ny !== rows) {
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(cols, rows);
    const u32 = new Uint32Array(img.data.buffer, img.data.byteOffset, cols * rows);
    cache = {ctx, img, u32, nx: cols, ny: rows};
    canvas._owbHeat = cache;
  }
  const {ctx, img, u32} = cache;

  let peak = 0;
  if (isFlat) {
    const n = Math.min(grid.length, cols * rows);
    for (let k = 0; k < n; k++) if (grid[k] > peak) peak = grid[k];
    if (peak <= 0) {
      u32.fill(BG_PIXEL);
    } else {
      const inv = 255 / peak;
      for (let j = 0; j < rows; j++) {
        const srcRow = j * cols;
        const dstRow = (rows - 1 - j) * cols;
        for (let i = 0; i < cols; i++) {
          const v = grid[srcRow + i];
          u32[dstRow + i] = v > 0 ? HEAT_LUT[(v * inv + 0.5) | 0] : BG_PIXEL;
        }
      }
    }
  } else {
    for (let j = 0; j < rows; j++) {
      const row = grid[j];
      for (let i = 0; i < cols; i++) if (row[i] > peak) peak = row[i];
    }
    if (peak <= 0) {
      u32.fill(BG_PIXEL);
    } else {
      const inv = 255 / peak;
      for (let j = 0; j < rows; j++) {
        const row = grid[j];
        const dstRow = (rows - 1 - j) * cols;
        for (let i = 0; i < cols; i++) {
          const v = row[i];
          u32[dstRow + i] = v > 0 ? HEAT_LUT[(v * inv + 0.5) | 0] : BG_PIXEL;
        }
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

export function heatmap(grid, {scale = 3} = {}) {
  const canvas = document.createElement('canvas');
  canvas.className = 'heat';
  return renderHeatmapInto(canvas, grid, undefined, undefined, {scale});
}

/** Fast reusable canvas spot diagram renderer for live frames.
 * coords: Float32Array [x0, y0, x1, y1, ...] in mm
 * offsets: Uint32Array of length nWavelengths + 1 (point index per wavelength, or float index)
 * wavelengths: Float32Array | number[] in µm
 * metrics: { rms, geometricRadius, centroid: [cx, cy] } in mm */
export function renderSpotInto(
  canvas,
  coords,
  offsets,
  wavelengths,
  metrics,
  {width = 258, height = 200, title = 'Field 0', responsive = false} = {},
) {
  const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
  const pw = Math.round(width * dpr);
  const ph = Math.round(height * dpr);
  if (canvas.width !== pw) canvas.width = pw;
  if (canvas.height !== ph) canvas.height = ph;
  if (!responsive) {
    canvas.style.width = `${width}px`;
    canvas.style.height = 'auto';
  }

  const ctx = canvas.getContext('2d');
  if (!ctx || typeof ctx.fillRect !== 'function') return canvas;

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const colours = spotPalette();
  ctx.fillStyle = colours.background;
  ctx.fillRect(0, 0, width, height);

  const m = {l: 52, r: 13, t: title ? 20 : 8, b: 30};
  const W = width - m.l - m.r;
  const H = height - m.t - m.b;
  const cx = metrics?.centroid?.[0] ?? 0;
  const cy = metrics?.centroid?.[1] ?? 0;

  const totalPoints = coords ? coords.length >> 1 : 0;
  let maxAbs = 0;
  for (let i = 0; i < totalPoints; i++) {
    const dx = Math.abs((coords[i * 2] - cx) * 1000);
    const dy = Math.abs((coords[i * 2 + 1] - cy) * 1000);
    if (Number.isFinite(dx) && dx > maxAbs) maxAbs = dx;
    if (Number.isFinite(dy) && dy > maxAbs) maxAbs = dy;
  }
  const rmsUm = (metrics?.rms ?? 0) * 1000;
  if (Number.isFinite(rmsUm) && rmsUm > maxAbs) maxAbs = rmsUm;
  const halfSpan = (maxAbs > 0 ? maxAbs : 1) * 1.12;
  const x0 = -halfSpan,
    x1 = halfSpan,
    y0 = -halfSpan,
    y1 = halfSpan;

  // Square plot area centered inside (W, H)
  const side = Math.min(W, H);
  const ox = m.l + (W - side) / 2;
  const oy = m.t + (H - side) / 2;
  const X = v => ox + ((v - x0) / (x1 - x0)) * side;
  const Y = v => oy + ((y1 - v) / (y1 - y0)) * side;

  // Grid lines & tick labels
  ctx.font = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif';
  const ticks = nice(x0, x1, 4);
  ctx.strokeStyle = colours.grid;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (const t of ticks) {
    const px = Math.round(X(t)) + 0.5;
    const py = Math.round(Y(t)) + 0.5;
    ctx.moveTo(px, oy);
    ctx.lineTo(px, oy + side);
    ctx.moveTo(ox, py);
    ctx.lineTo(ox + side, py);
  }
  ctx.stroke();

  // Centroid crosshair
  ctx.strokeStyle = colours.axis;
  ctx.beginPath();
  const cpx = Math.round(X(0)) + 0.5;
  const cpy = Math.round(Y(0)) + 0.5;
  ctx.moveTo(cpx, oy);
  ctx.lineTo(cpx, oy + side);
  ctx.moveTo(ox, cpy);
  ctx.lineTo(ox + side, cpy);
  ctx.stroke();

  // Tick text
  ctx.fillStyle = colours.text;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (const t of ticks) ctx.fillText(label(t), X(t), oy + side + 4);
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (const t of ticks) ctx.fillText(label(t), ox - 5, Y(t));

  // Axis border
  ctx.strokeStyle = colours.axis;
  ctx.strokeRect(ox + 0.5, oy + 0.5, side - 1, side - 1);

  // Title & axis labels
  if (title) {
    ctx.fillStyle = colours.title;
    ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(title, ox, 4);
  }
  ctx.fillStyle = colours.text;
  ctx.font = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.fillText('x (µm, about centroid)', ox + side / 2, height - 3);
  ctx.save();
  ctx.translate(8, oy + side / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.textBaseline = 'top';
  ctx.fillText('y (µm)', 0, 0);
  ctx.restore();

  // Clip plot region for dots & RMS circle
  ctx.save();
  ctx.beginPath();
  ctx.rect(ox, oy, side, side);
  ctx.clip();

  // Spot dots batched by wavelength
  const nGroups = wavelengths ? wavelengths.length : 0;
  // offsets may index points (max == totalPoints) or floats (max == coords.length)
  const lastOff = offsets && offsets.length ? offsets[offsets.length - 1] : 0;
  const offScale = lastOff === coords?.length && totalPoints > 0 && lastOff === totalPoints * 2 ? 0.5 : 1;

  if (nGroups > 0 && offsets && offsets.length > nGroups) {
    for (let g = 0; g < nGroups; g++) {
      const start = Math.round(offsets[g] * offScale);
      const end = Math.round(offsets[g + 1] * offScale);
      if (end <= start) continue;
      ctx.fillStyle = colours.dots[band(wavelengths[g])[2]];
      ctx.beginPath();
      for (let i = start; i < end; i++) {
        const x = (coords[i * 2] - cx) * 1000;
        const y = (coords[i * 2 + 1] - cy) * 1000;
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        const px = X(x);
        const py = Y(y);
        ctx.moveTo(px + 1.8, py);
        ctx.arc(px, py, 1.8, 0, Math.PI * 2);
      }
      ctx.fill();
    }
  } else if (totalPoints > 0) {
    ctx.fillStyle = colours.dots[band(wavelengths?.[0] ?? 0.55)[2]];
    ctx.beginPath();
    for (let i = 0; i < totalPoints; i++) {
      const x = (coords[i * 2] - cx) * 1000;
      const y = (coords[i * 2 + 1] - cy) * 1000;
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      const px = X(x);
      const py = Y(y);
      ctx.moveTo(px + 1.8, py);
      ctx.arc(px, py, 1.8, 0, Math.PI * 2);
    }
    ctx.fill();
  }

  // RMS circle
  if (Number.isFinite(rmsUm) && rmsUm > 0) {
    const rPx = (rmsUm / (2 * halfSpan)) * side;
    ctx.strokeStyle = colours.text;
    ctx.lineWidth = 1.25;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.arc(X(0), Y(0), rPx, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.restore();

  ctx.restore();
  return canvas;
}
