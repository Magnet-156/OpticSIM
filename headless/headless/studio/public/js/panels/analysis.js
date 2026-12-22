// Results belong to a particular design and set of controls. Only spot and
// detector previews use the interactive frame stream. Full runs remain inspectable.
import {ramanPanel} from './raman.js';
import {state, call, emit, setResult} from '../store.js';
import {h, put, clear, fmt, pct, table, kv, numberInput, selectInput, toast} from '../ui.js';
import {icon} from '../icons.js';
import {preferences} from '../preferences.js';
import {
  chart,
  plotLegend,
  plotColour,
  heatScale,
  renderHeatmapInto,
  renderSpotInto,
  COLOURS,
} from '../plot.js';
import {
  getLastLiveFrame,
  getLastLiveDesignId,
  getLiveOptions,
  isLiveConnected,
  onLiveFrame,
  onLiveStatus,
  onLiveError,
  requestLiveFrame,
  setLiveOptions,
} from '../live-client.js';

const settings = preferences.get('analysis', {});
function opt(id, key, fallback) {
  const v = settings[id]?.[key];
  return v != null && typeof v === typeof fallback && !Array.isArray(v) ? v : fallback;
}
function setOpt(id, key, value) {
  settings[id] = {...settings[id], [key]: value};
  preferences.set('analysis', settings);
}
const rerender = () => emit('result');
const running = new Set();

const note = text => (text ? h('div', {class: 'analysis-note'}, text) : null);
const message = (text, level = 'warn') =>
  h(
    'div',
    {class: `analysis-message ${level}`},
    icon(level === 'ok' ? 'check' : 'alert', 15),
    h('div', {}, text),
  );
const failure = (error, label) =>
  error &&
  message(
    [label ? h('strong', {}, label + ' · ') : null, error.message || String(error), note(error.hint)],
    'error',
  );
const warnings = list => [...new Set(list ?? [])].map(w => message(w.message ?? String(w)));
const section = (title, ...content) =>
  h('section', {class: 'analysis-section'}, h('h3', {}, title), ...content);
const measure = (value, unit, digits = 6) => (Number.isFinite(value) ? `${fmt(value, digits)} ${unit}` : '—');
const microns = v => (Number.isFinite(v) ? measure(v * 1000, 'µm', 4) : '—');
const coordinates = xy => (xy?.every(Number.isFinite) ? `${fmt(xy[0])}, ${fmt(xy[1])} mm` : '—');
const losses = (lost, launched) =>
  h(
    'span',
    {class: lost > 0 ? 'warn' : ''},
    fmt(lost),
    Number.isFinite(launched) ? ` / ${fmt(launched)}` : '',
  );
function metricStrip(label, pairs) {
  return h(
    'dl',
    {class: 'metrics-strip', 'aria-label': label},
    pairs
      .filter(Boolean)
      .map(([name, value, level]) =>
        h('div', {}, h('dt', {}, name), h('dd', {class: level ?? ''}, value ?? '—')),
      ),
  );
}
function dataTable(title, headers, rows, kind = '') {
  const t = table(headers, rows, `results ${kind}`);
  t.setAttribute('aria-label', title);
  return h(
    'div',
    {class: 'analysis-table', 'data-scroll': title, tabindex: 0, role: 'group', 'aria-label': title},
    t,
  );
}

function numberControl(label, value, commit, changed, {width = '80px', title} = {}) {
  const input = numberInput(
    value,
    v => {
      input.value = fmt(commit(v), 10);
      changed();
    },
    {key: 'analysis-' + label, width},
  );
  return h('label', {title}, label, input);
}

// Reuse canvases, legends and value cells during a drag. A late frame must never
// replace the readout for a different design, or a full run the user requested.
let mountedPreview = null;
onLiveFrame((frame, meta) => {
  if (!mountedPreview?.body.isConnected || meta.designId !== state.designId) return;
  mountedPreview.paint?.(frame);
});
onLiveError(error => {
  if (mountedPreview?.body.isConnected && mountedPreview.paint)
    clear(mountedPreview.body, failure(error, 'Live preview failed'));
});
onLiveStatus(() => {
  if (mountedPreview?.body.isConnected) rerender();
});

function showPreview(body, preview) {
  const view = (preview.view ??= preview.create());
  const paint = frame => {
    if (frame.mode !== preview.mode) return;
    if (body.firstChild !== view.root) clear(body, view.root);
    view.update(frame);
  };
  mountedPreview = {body, paint};
  const frame = getLastLiveFrame();
  const reset = preview.configure?.();
  if (!reset && getLastLiveDesignId() === state.designId && frame?.mode === preview.mode) paint(frame);
  else {
    put(body, note('Waiting for live data…'));
    requestLiveFrame({designId: state.designId});
  }
}

function analysis({
  id,
  title,
  modes,
  symbol,
  hint,
  live = false,
  ready = () => true,
  preview,
  options = () => null,
  controls = () => [],
  run,
  view,
}) {
  const panel = {
    id,
    title,
    modes,
    flush: true,
    on: ['design', 'result'],
    async execute({automatic = false} = {}) {
      if (!state.designId || running.has(id)) return;
      const designId = state.designId;
      const project = state.document;
      const values = options();
      const signature = JSON.stringify(values);
      // A manual run requests every field or the native detector grid. Keep it
      // visible as a snapshot until the user switches the preview back on.
      if (preview && !automatic) setOpt(id, 'live', false);
      running.add(id);
      rerender();
      try {
        setResult(id, {project, designId, signature, data: await run(designId, values)});
      } catch (error) {
        setResult(id, {project, designId, signature, error});
        toast(`${title}: ${error.message}`, true);
      } finally {
        running.delete(id);
        rerender();
      }
    },
    render(body) {
      // Keep stale results across edits, but never show another project's
      // spectrum or other analysis, including a late response from it.
      const r = state.results[id]?.project === state.document ? state.results[id] : undefined,
        busy = running.has(id);
      const automatic = ready() && opt(id, 'live', live);
      const streaming = preview && automatic && isLiveConnected();
      const stale = h('span', {class: 'analysis-stale', role: 'status'});
      const updateStale = () => {
        const reason =
          !r || streaming
            ? null
            : r.designId !== state.designId
              ? 'Design changed'
              : r.signature !== undefined && r.signature !== JSON.stringify(options())
                ? 'Settings changed'
                : null;
        stale.hidden = !reason;
        if (reason) clear(stale, icon('alert', 14), `Out of date · ${reason}`);
        return Boolean(reason);
      };
      const changed = () => {
        if (updateStale() && automatic) panel.execute({automatic: true});
      };
      const content = h('div', {class: 'analysis-content', 'aria-busy': String(busy)});
      const runLabel = preview?.action ?? (r ? 'Update' : 'Run');
      const toolbar = h(
        'div',
        {class: 'analysis-toolbar'},
        h(
          'button',
          {
            'class': 'primary',
            'data-key': `run-${id}`,
            disabled: busy,
            title: preview?.description ?? `${runLabel} ${title.toLowerCase()}`,
            onClick: () => panel.execute(),
          },
          busy ? h('span', {class: 'spinner'}) : icon(r && !streaming ? 'refresh' : 'play', 14),
          busy ? 'Running…' : runLabel,
        ),
        h(
          'label',
          {
            class: 'analysis-auto',
            title: preview
              ? 'Show the layout’s live preview instead of a full run'
              : 'Recalculate after each design change',
          },
          h('input', {
            type: 'checkbox',
            checked: automatic,
            disabled: !ready(),
            'data-key': `auto-${id}`,
            onChange: e => {
              setOpt(id, 'live', e.target.checked);
              rerender();
            },
          }),
          preview ? 'Live preview' : 'Auto-update',
        ),
        controls(changed, streaming),
        stale,
      );
      put(
        body,
        h('section', {class: `analysis-panel analysis-${id}`, 'aria-label': title}, toolbar, content),
      );
      mountedPreview = null;
      const outOfDate = updateStale();
      if (streaming) {
        showPreview(content, preview);
        return;
      }
      if (preview && automatic) {
        mountedPreview = {body: content};
        put(content, note('Live preview is offline. Showing full runs instead.'));
      }
      if (automatic && !busy && (!r || outOfDate)) {
        panel.execute({automatic: true});
        return;
      }
      if (!r || !ready()) {
        put(
          content,
          h(
            'div',
            {class: 'analysis-empty', role: 'status'},
            icon(symbol, 23),
            h(
              'div',
              {},
              h('strong', {}, busy ? `Running ${title.toLowerCase()}…` : title),
              note(typeof hint === 'function' ? hint() : hint),
            ),
          ),
        );
        return;
      }
      if (r.error) put(content, failure(r.error));
      else {
        view(content, r.data);
        put(content, warnings(r.data.warnings));
      }
    },
  };
  return panel;
}
document.addEventListener('studio-run', () => {
  const p = analysisPanels.find(x => x.id === window.studio?.docks?.bottom?.active);
  p?.execute();
});

function collisions(r) {
  if (!r.boxOverlaps?.length) return null;
  return section(
    'Possible collisions',
    dataTable(
      'Possible collisions',
      ['Parts', 'Names', 'Depth (mm)'],
      r.boxOverlaps.map(o => [
        [...o.objects.map(x => `object ${x}`), ...o.mounts.map(x => `mount ${x}`)].join(', '),
        o.names.join(' / '),
        o.depth,
      ]),
      'names',
    ),
    note(r.boxOverlapsNote),
  );
}
function envelope(e) {
  if (!e) return null;
  const xyz = v => v.map(x => fmt(x, 5)).join(', ') + ' mm';
  return [
    metricStrip('Size', [
      ['Envelope (x × y × z)', e.size.map(v => fmt(v, 4)).join(' × ') + ' mm'],
      ['From', xyz(e.min)],
      ['To', xyz(e.max)],
      ['Drawn objects', fmt(e.objects)],
      ['Mounts', fmt(e.mounts)],
    ]),
    note(e.note),
  ];
}

// The engine reports RMS in native detector pixels, even if a preview grid is reduced.
function traceSummary(r, {report = false} = {}) {
  const m = r.metrics,
    detectors = r.detectors ?? [];
  const lowResolution = detectors.filter(d => Number.isFinite(d.rmsInPixels) && d.rmsInPixels < 2);
  return [
    metricStrip('Ray trace', [
      ['Launched rays', m.launched],
      ['Input', measure(m.inputPower, 'W')],
      ['Absorbed', measure(m.absorbedPower, 'W')],
      ['Escaped', measure(m.escapedPower, 'W')],
      ['Truncated', measure(m.truncatedPower, 'W'), m.truncatedPower > 0 ? 'warn' : ''],
      ['Unresolved', measure(m.unresolvedPower, 'W'), m.unresolvedRays > 0 ? 'warn' : ''],
      ['Energy residual', fmt(m.energyResidual)],
    ]),
    section(
      report ? 'Detectors · 10,000 rays, all sources' : 'Detectors',
      detectors.length
        ? dataTable(
            'Detector measurements',
            [
              'Detector',
              'Name',
              'Power (W)',
              'Share of input',
              'Hits',
              'RMS (mm)',
              'RMS (px)',
              'Fibre accepted (W)',
              'Fibre share',
            ],
            detectors.map(d => [
              d.object,
              d.name,
              d.power,
              pct(d.power / m.inputPower),
              d.hits,
              d.rmsRadius,
              lowResolution.includes(d)
                ? h('span', {class: 'warn', title: 'Resolution-limited RMS'}, fmt(d.rmsInPixels))
                : d.rmsInPixels,
              d.fiber?.acceptedPower,
              d.fiber ? pct(d.fiber.acceptedPower / m.inputPower) : null,
            ]),
            'names',
          )
        : note('No detector data.'),
      lowResolution.length && !report
        ? message(
            `RMS below 2 pixels on detector ${lowResolution.map(d => d.object).join(', ')}. Use a finer grid to check the spot size.`,
          )
        : null,
      note(`Unresolved rays ${m.unresolvedRays ?? '—'}${r.preparation ? ' · Scene ' + r.preparation : ''}`),
    ),
    r.unresolved?.length
      ? section(
          'Rays the engine could not resolve',
          dataTable(
            'Unresolved rays',
            ['Source', 'Ray', 'Bounce', 'Position (mm)', 'Reason'],
            r.unresolved.map(u => [
              u.source,
              u.rayId,
              u.bounce,
              u.position.map(v => fmt(v, 5)).join(', '),
              u.reason,
            ]),
            'reasons',
          ),
        )
      : null,
  ];
}

function nscReport(body, r) {
  const trace = r.trace10k;
  put(
    body,
    failure(trace?.error, 'Trace'),
    failure(r.layoutError, 'Layout'),
    trace?.metrics ? traceSummary(trace, {report: true}) : null,
    warnings(trace?.warnings),
    r.perSource
      ? section(
          'Individual sources',
          r.perSource.map(s => failure(s.error, `Source ${s.source}`)),
          dataTable(
            'Individual sources',
            ['Source', 'Input (W)', 'Detector', 'Power (W)', 'Fibre accepted (W)'],
            r.perSource.flatMap(s =>
              (s.detectors ?? []).map(d => [s.source, s.inputPower, d.object, d.power, d.fiberAcceptedPower]),
            ),
          ),
        )
      : null,
    envelope(r.envelope),
    collisions(r),
  );
}

function sequentialReport(body, r) {
  const {firstOrder: first, performance: p, system, focus} = r;
  const unit = r.units?.length?.toLowerCase() ?? 'mm';
  const fieldUnit = system.fieldType === 'angle (deg)' ? '°' : unit;
  const aperture = system.aperture;
  put(
    body,
    failure(r.traceError, 'Trace'),
    metricStrip('First order', [
      ['Effective focal length', measure(first?.efl, 'mm')],
      ['Back focal length', measure(first?.bfl, 'mm')],
      ['F-number', fmt(first?.fNumber)],
      ['Airy radius', measure(p?.airyRadius, 'mm')],
      ['Stop', system.stop],
      [
        'Aperture',
        aperture
          ? `${aperture.type} ${fmt(aperture.value)}${aperture.type === 'EPD' ? ' ' + unit : ''}`
          : '—',
      ],
    ]),
    note(first?.note),
    failure(p?.wavefrontError, 'Wavefront'),
    p?.fields
      ? section(
          'Image quality by field',
          dataTable(
            'Image quality by field',
            [
              'Field',
              `X (${fieldUnit})`,
              `Y (${fieldUnit})`,
              'Gaussian RMS (mm)',
              'Hexapolar RMS (mm)',
              'Wavefront RMS (waves)',
              'Strehl',
              'Rays lost',
            ],
            p.fields.map(f => [
              f.field,
              f.x,
              f.y,
              f.gaussianRms,
              f.hexapolarRms,
              f.wavefrontRmsWaves,
              f.strehl,
              losses(f.raysLost, f.raysLaunched),
            ]),
          ),
          p.fields.some(f => f.strehl == null && f.wavefrontRmsWaves > 0.35)
            ? note('Strehl is unavailable above 0.35 waves RMS.')
            : null,
        )
      : null,
    h(
      'div',
      {class: 'report-pair'},
      r.elements?.length
        ? section(
            'Elements',
            dataTable(
              'Elements',
              ['From', 'To', 'Type', 'Glasses', `Clear Ø (${unit})`],
              r.elements.map(e => [e.from, e.to, e.type, e.glasses.join(' / '), e.clearDiameter]),
              'elements',
            ),
          )
        : null,
      focus?.error
        ? failure(focus.error, 'Focus check')
        : focus
          ? section(
              'Focus check',
              dataTable(
                'Focus check',
                ['Variable', 'Current', 'Best'],
                [
                  [`${focus.variable} (${focus.unit?.toLowerCase() ?? unit})`, focus.current, focus.best],
                  ['RMS (mm)', focus.rmsCurrent, focus.rmsBest],
                ],
              ),
            )
          : null,
    ),
  );
}

const report = analysis({
  id: 'report',
  title: 'Report',
  symbol: 'chart',
  hint: () =>
    state.description.mode === 'NSC'
      ? 'Check detector power, object size and possible collisions.'
      : 'Review focal lengths, image quality by field and the best focus check.',
  run: designId => call('report', {designId}, 'report'),
  view(body, r) {
    const issues = r.compatibilityIssues ?? [];
    put(
      body,
      issues.filter(i => i.severity === 'error').map(i => message(i.message, 'error')),
    );
    if (r.mode === 'NSC') nscReport(body, r);
    else sequentialReport(body, r);
    if (r.suggestions?.length)
      put(
        body,
        section(
          'Suggestions',
          h(
            'ul',
            {},
            r.suggestions.map(s => h('li', {}, s)),
          ),
          note(r.suggestionNote),
        ),
      );
    put(
      body,
      issues
        .filter(i => i.severity !== 'error')
        .map(i => (i.severity === 'info' ? note(i.message) : message(i.message ?? String(i)))),
    );
  },
});

const fullTraces = (designId, rings) =>
  Promise.all(
    (state.description.fields ?? [{}]).map((_, field) =>
      call('trace', {designId, full: true, options: {rings, field}}, `trace field ${field}`),
    ),
  );

// Keep frequently updated numbers as text nodes in a stable layout.
function readings(labels) {
  const values = labels.map(() => h('dd', {}, '—'));
  const root = h(
    'dl',
    {class: 'analysis-readings'},
    labels.map((label, i) => h('div', {}, h('dt', {}, label), values[i])),
  );
  return {
    root,
    set(...items) {
      items.forEach((value, i) => {
        if (values[i].textContent !== value) values[i].textContent = value;
      });
    },
  };
}

const wavelength = um => ({colour: plotColour(um), label: measure(um, 'µm', 4)});
const rings = () => Math.min(30, Math.max(2, Math.round(opt('spot', 'rings', 6))));
const syncRings = () => {
  if (getLiveOptions().seqRings === rings()) return false;
  setLiveOptions({seqRings: rings()});
  return true;
};

function spotPreview() {
  const canvas = h('canvas', {
    class: 'spot-canvas',
    role: 'img',
    'aria-label': 'Spot diagram about the centroid, in micrometres',
  });
  const data = readings([
    'RMS radius',
    'Geometric radius',
    'Centroid (x, y)',
    'Rays lost',
    'Effective focal length',
    'Back focal length',
  ]);
  const legend = h('div'),
    warning = h('div', {class: 'warn'}),
    caption = note('Hexapolar sampling');
  const root = h(
    'div',
    {class: 'analysis-image'},
    canvas,
    h('div', {class: 'image-info'}, data.root, legend, caption, warning),
  );
  // React to splitter and theme changes without making another engine call.
  let width = 258,
    height = 200;
  const draw = frame => {
    const sp = frame.spots;
    renderSpotInto(canvas, sp.coords, sp.offsets, sp.wavelengths, frame.metrics, {
      width,
      height,
      title: '',
      responsive: true,
    });
  };
  const redraw = () => {
    const frame = getLastLiveFrame();
    if (canvas.isConnected && frame?.spots && getLastLiveDesignId() === state.designId) draw(frame);
  };
  new ResizeObserver(([entry]) => {
    if (!entry.contentRect.width) return;
    width = Math.round(entry.contentRect.width);
    height = Math.round(entry.contentRect.height);
    redraw();
  }).observe(canvas);
  document.addEventListener('studio-theme', redraw);
  let lastBands;
  return {
    root,
    update(frame) {
      const sp = frame.spots,
        m = frame.metrics;
      if (!sp) {
        canvas.hidden = true;
        data.set('—', '—', '—', '—', '—', '—');
        warning.textContent = 'Spot data is unavailable.';
        return;
      }
      canvas.hidden = false;
      draw(frame);
      const description = `Field ${sp.field ?? 0} · Hexapolar sampling. The dashed circle marks the RMS radius.`;
      if (caption.textContent !== description) caption.textContent = description;
      data.set(
        microns(m.rms),
        microns(m.geometricRadius),
        coordinates(m.centroid),
        `${fmt(m.lost)} / ${fmt(m.launched)}`,
        measure(m.efl, 'mm', 5),
        measure(m.bfl, 'mm', 5),
      );
      const key = sp.wavelengths.join();
      if (key !== lastBands) {
        lastBands = key;
        clear(legend, plotLegend(Array.from(sp.wavelengths, wavelength)));
      }
      const text = frame.warnings?.join(' ') ?? '';
      if (warning.textContent !== text) warning.textContent = text;
    },
  };
}

function fieldSpot(t, i) {
  const m = t.metrics;
  const [cx, cy] = m.centroid ?? [0, 0];
  const series = t.spots.map(sp => ({
    ...wavelength(sp.wavelength),
    points: sp.points
      .filter(p => Number.isFinite(p?.[0]) && Number.isFinite(p?.[1]))
      .map(p => [(p[0] - cx) * 1000, (p[1] - cy) * 1000]),
  }));
  return h(
    'div',
    {class: 'field-spot'},
    chart(series, {
      width: 265,
      height: 225,
      square: true,
      xLabel: 'x (µm, about the centroid)',
      yLabel: 'y (µm)',
      title: `Field ${t.field ?? i}`,
    }),
    kv([
      ['RMS radius', microns(m.rms)],
      ['Geometric radius', microns(m.geometricRadius)],
      ['Centroid (x, y)', coordinates(m.centroid)],
      ['Rays lost', losses(m.lost, m.launched)],
    ]),
  );
}
const spot = analysis({
  id: 'spot',
  title: 'Spot diagram',
  modes: ['SEQ'],
  symbol: 'spot',
  live: true,
  hint: 'Run all fields to compare spot size, centroid and lost rays.',
  preview: {
    mode: 'SEQ',
    action: 'Run all fields',
    description: 'Pause live preview and trace every field',
    create: spotPreview,
    configure: syncRings,
  },
  options: rings,
  controls: (changed, streaming) =>
    numberControl(
      'Rings',
      rings(),
      v => {
        setOpt('spot', 'rings', Math.min(30, Math.max(2, Math.round(v))));
        if (streaming && syncRings()) requestLiveFrame();
        return rings();
      },
      changed,
      {width: '53px', title: 'Hexapolar sampling, 2 to 30 rings'},
    ),
  run: fullTraces,
  view(body, traces) {
    put(
      body,
      h('div', {class: 'field-spots'}, traces.map(fieldSpot)),
      note('Hexapolar sampling. The report also includes Gaussian-quadrature RMS for each field.'),
      warnings(traces.flatMap(t => t.warnings ?? [])),
    );
  },
});

const fans = analysis({
  id: 'fans',
  title: 'Ray fans',
  modes: ['SEQ'],
  symbol: 'rays',
  live: true,
  hint: 'Compare transverse ray error relative to the chief ray for each field and wavelength.',
  run: designId => fullTraces(designId, 6),
  view(body, traces) {
    put(
      body,
      h(
        'div',
        {class: 'fan-charts'},
        traces.flatMap((t, i) =>
          ['y', 'x'].map(axis =>
            chart(
              t.fans
                .filter(f => f.axis === axis)
                .map(f => ({
                  ...wavelength(f.wavelength),
                  points: f.pupil.map((p, k) => [
                    p,
                    Number.isFinite(f.values[k]) ? 1000 * f.values[k] : null,
                  ]),
                  mode: 'line',
                })),
              {
                width: 400,
                height: 160,
                xLabel: `Pupil ${axis}`,
                yLabel: `e${axis} (µm)`,
                title: `Field ${t.field ?? i} · ${axis.toUpperCase()} fan`,
              },
            ),
          ),
        ),
      ),
      note('Transverse ray error relative to the chief ray. Hover or use the arrow keys to inspect samples.'),
      warnings(traces.flatMap(t => t.warnings ?? [])),
    );
  },
});

const wavefront = analysis({
  id: 'wavefront',
  title: 'Wavefront',
  modes: ['SEQ'],
  symbol: 'wave',
  hint: 'Compare RMS and peak-to-valley errors, Strehl and lost rays at each wavelength.',
  run: designId => call('wavefront', {designId}, 'wavefront'),
  view(body, r) {
    put(
      body,
      dataTable(
        'Wavefront by field and wavelength',
        [
          'Field',
          'Wavelength (µm)',
          'Centroid RMS (waves)',
          'Chief RMS (waves)',
          'P–V (waves)',
          'Strehl',
          'Transmission',
          'Rays lost',
        ],
        r.fields.flatMap(f =>
          f.wavelengths.map(w => [
            f.field,
            h(
              'span',
              {class: 'wavelength-value'},
              h('i', {'aria-hidden': 'true', style: `background:${plotColour(w.wavelength)}`}),
              fmt(w.wavelength),
            ),
            w.rmsCentroid,
            w.rmsChief,
            w.peakToValley,
            w.strehl,
            pct(w.pupilTransmission),
            losses(w.lost, w.launched),
          ]),
        ),
      ),
      note(
        'Strehl is unavailable above 0.35 waves RMS. Centroid RMS removes piston and tilt. Chief RMS removes piston only.',
      ),
    );
  },
});

const maxFrequency = () => Math.max(1, opt('mtf', 'max', 100));
const mtf = analysis({
  id: 'mtf',
  title: 'MTF',
  modes: ['SEQ'],
  symbol: 'chart',
  hint: 'Plot tangential and sagittal modulation at 20 spatial frequencies against the diffraction limit.',
  options: maxFrequency,
  controls: changed =>
    numberControl(
      'Max frequency (cycles/mm)',
      maxFrequency(),
      v => {
        setOpt('mtf', 'max', Math.max(1, v));
        return maxFrequency();
      },
      changed,
    ),
  run(designId, max) {
    const frequencies = Array.from({length: 20}, (_, i) => +((max * (i + 1)) / 20).toPrecision(6));
    return call('mtf', {designId, options: {frequencies}}, 'mtf');
  },
  view(body, r) {
    const series = [];
    const curve = (label, values, colour, dash) => {
      if (values)
        series.push({
          label,
          colour,
          dash,
          mode: 'line',
          points: r.frequencies.map((v, k) => [v, values[k]]),
        });
    };
    r.fields.forEach((f, i) => {
      const colour = COLOURS[i % COLOURS.length];
      curve(`Field ${f.field} T`, f.tangential, colour);
      curve(`Field ${f.field} S`, f.sagittal, colour, '4 3');
    });
    const first = r.fields[0];
    if (first) {
      curve(`Field ${first.field} limit`, first.diffractionLimit, 'var(--subtle)');
      curve(`Field ${first.field} limit S`, first.diffractionLimitSagittal, 'var(--subtle)', '4 3');
    }
    put(
      body,
      h(
        'div',
        {class: 'mtf-pair'},
        chart(series, {
          width: 420,
          height: 168,
          xLabel: `Spatial frequency (${r.unit})`,
          yLabel: 'Modulation',
          yRange: [0, 1],
        }),
        dataTable(
          'MTF samples',
          [r.unit, ...series.map(s => s.label)],
          r.frequencies.map((v, k) => [v, ...series.map(s => s.points[k][1])]),
        ),
      ),
      note(
        'Polychromatic MTF is a weighted upper bound. T is tangential (solid) and S is sagittal (dashed).',
      ),
    );
  },
});

const sourcesOf = () => (state.description.objects ?? []).filter(o => o.type === 'NSC_SR2A');
// Two unrelated designs can use the same object number for very different sources.
const rayOverrides = () => (state.document.rays ??= {});
const hasOverride = id => Number.isInteger(rayOverrides()[id]) && rayOverrides()[id] >= 0;
const designRays = o => o.parameters.find(p => p.name === 'Analysis rays')?.value ?? 0;
const sourceRays = o => (hasOverride(o.id) ? rayOverrides()[o.id] : designRays(o));
const seed = () => Math.round(opt('trace', 'seed', 1));

function traceOptions() {
  const options = {seed: seed()},
    sources = sourcesOf();
  if (sources.some(o => hasOverride(o.id)))
    options.sources = sources.map(o => ({object: o.id, rays: sourceRays(o)}));
  return options;
}
function traceControls(changed, streaming) {
  const sources = sourcesOf();
  const reset = h(
    'button',
    {
      class: 'ghost',
      hidden: !sources.some(o => hasOverride(o.id)),
      title: 'Clear source overrides for full traces',
      onClick: () => {
        state.document.rays = {};
        rerender();
      },
    },
    icon('refresh', 14),
    'Use design rays',
  );
  return h(
    'div',
    {class: 'trace-options', role: 'group', 'aria-label': 'Full trace settings'},
    streaming
      ? h('span', {class: 'trace-scope', title: 'Live preview uses the layout ray count.'}, 'Full trace')
      : null,
    numberControl(
      'Seed',
      seed(),
      v => {
        setOpt('trace', 'seed', Math.round(v));
        return seed();
      },
      changed,
    ),
    sources.map(o =>
      numberControl(
        `Source ${o.id} rays`,
        sourceRays(o),
        v => {
          const rays = Math.max(0, Math.round(v));
          if (rays === designRays(o)) delete rayOverrides()[o.id];
          else rayOverrides()[o.id] = rays;
          reset.hidden = !sources.some(o => hasOverride(o.id));
          return sourceRays(o);
        },
        changed,
        {title: o.name, width: '90px'},
      ),
    ),
    reset,
  );
}

const trace = analysis({
  id: 'trace',
  title: 'Trace',
  modes: ['NSC'],
  symbol: 'rays',
  hint: 'Trace the enabled sources to inspect detector power, spot size and unresolved rays.',
  options: traceOptions,
  controls: traceControls,
  run: (designId, options) => call('trace', {designId, options}, 'trace'),
  view(body, r) {
    put(body, traceSummary(r));
  },
});

const chooseDetector = (list, key) => list.find(d => d[key] === state.document.detector) ?? list[0];

function detectorView() {
  const canvas = h('canvas', {
    class: 'heat',
    role: 'img',
    'aria-label': 'Detector irradiance, positive y at the top and positive x at the right',
  });
  const data = readings([
    'Power',
    'Hits',
    'Peak irradiance',
    'Centroid (x, y)',
    'RMS radius',
    'Launched rays',
  ]);
  const heading = h('h3'),
    caption = h('div', {class: 'analysis-note'});
  const viewport = h('div', {class: 'detector-window'}, canvas);
  let current;
  const zoom = selectInput(
    [
      [1, 'Full grid'],
      [2, '2× crop'],
      [4, '4× crop'],
      [8, '8× crop'],
      [16, '16× crop'],
    ],
    1,
    () => crop(),
    {
      'aria-label': 'Detector zoom around the centroid',
      title: 'Zoom around the centroid. Measurements cover the full detector.',
    },
  );
  // Zoom only changes the view. Preserve +y at the top and keep the crop inside
  // the measured grid even for a spot near the detector edge.
  function crop() {
    const z = Number(zoom.value) || 1;
    const fraction = (v, span) => (Number.isFinite(v) && span > 0 ? v / span : 0);
    const offset = v => -100 * Math.max(0, Math.min(z - 1, (0.5 + v) * z - 0.5));
    const x = offset(fraction(current.centroid?.[0], current.width));
    const y = offset(-fraction(current.centroid?.[1], current.height));
    canvas.style.transform = `translate(${x}%, ${y}%) scale(${z})`;
  }
  const chart = h(
    'div',
    {class: 'analysis-image'},
    h('div', {class: 'detector-map'}, viewport, heatScale()),
    h('div', {class: 'image-info'}, h('div', {class: 'detector-head'}, heading, zoom), data.root, caption),
  );
  const empty = h(
    'div',
    {class: 'analysis-empty'},
    icon('scan', 22),
    h(
      'div',
      {},
      h('strong', {}, 'No detector image'),
      note('Check the detector and source settings, then run a full trace.'),
    ),
  );
  const root = h('div', {}, empty, chart);
  return {
    root,
    update(frame) {
      const d = chooseDetector(frame.detectors ?? [], 'object');
      chart.hidden = !d?.grid;
      empty.hidden = !chart.hidden;
      if (chart.hidden) return;
      const nx = d.gridNx ?? d.nx ?? d.grid[0]?.length,
        ny = d.gridNy ?? d.ny ?? d.grid.length;
      if (current?.object !== d.object) zoom.value = '1';
      current = d;
      const aspect = d.width > 0 && d.height > 0 ? d.width / d.height : nx / ny;
      viewport.style.setProperty('--aspect', String(aspect));
      renderHeatmapInto(canvas, d.grid, nx, ny, {responsive: true});
      crop();
      const peak = Number.isFinite(d.peakIrradiance) ? d.peakIrradiance * (d.displayFactor ?? 1) : null;
      const title = d.name || `Detector ${d.object}`;
      if (heading.textContent !== title) heading.textContent = title;
      data.set(
        measure(d.power, 'W'),
        fmt(d.hits),
        measure(peak, d.displayUnit ?? d.irradianceUnit ?? 'W/mm²'),
        coordinates(d.centroid),
        measure(d.rmsRadius, 'mm'),
        fmt(frame.metrics.launched),
      );
      const nativeNx = d.nativeNx ?? nx,
        nativeNy = d.nativeNy ?? ny;
      const reduced = nx !== nativeNx || ny !== nativeNy;
      const text = `Full grid ${fmt(d.width)} × ${fmt(d.height)} mm · ${nativeNx} × ${nativeNy} pixels${reduced ? ' · Preview ' + nx + ' × ' + ny : ''} · +y at the top`;
      if (caption.textContent !== text) caption.textContent = text;
    },
  };
}

const detector = analysis({
  id: 'detector',
  title: 'Detector viewer',
  modes: ['NSC'],
  symbol: 'scan',
  live: true,
  hint: 'Run a full trace to inspect the irradiance grid at the detector’s native resolution.',
  preview: {
    mode: 'NSC',
    action: 'Run full trace',
    description: 'Pause live preview and trace using the full source settings',
    create: detectorView,
  },
  options: traceOptions,
  controls(changed, streaming) {
    const dets = (state.description.objects ?? []).filter(o => o.type === 'NSC_DETE');
    return [
      h(
        'label',
        {},
        'Detector',
        selectInput(
          dets.map(o => [o.id, `${o.id} ${o.name ?? ''}`]),
          chooseDetector(dets, 'id')?.id,
          v => {
            state.document.detector = Number(v);
            rerender();
          },
          {disabled: !dets.length, 'data-key': 'detector-id'},
        ),
      ),
      traceControls(changed, streaming),
    ];
  },
  run: (designId, options) => call('trace', {designId, full: true, options}, 'trace (full)'),
  view(body, r) {
    const v = detectorView();
    v.update(r);
    put(body, v.root);
  },
});

const layoutCheck = analysis({
  id: 'inspect',
  title: 'Size & collisions',
  modes: ['NSC'],
  symbol: 'layers',
  live: true,
  hint: 'Check the layout envelope, overlapping boxes and engine audit.',
  run: designId => call('inspect', {designId}, 'inspect'),
  view(body, r) {
    const issues = (r.issues ?? []).filter(i => i.severity !== 'info');
    put(
      body,
      envelope(r.envelope),
      collisions(r) ?? message('No intersecting boxes detected.', 'ok'),
      issues.length
        ? section(
            'Audit',
            issues.map(i =>
              message(
                `${i.object ? 'Object ' + i.object + ' · ' : ''}${i.message ?? JSON.stringify(i)}`,
                i.severity === 'error' ? 'error' : 'warn',
              ),
            ),
          )
        : null,
    );
  },
});

const raman = ramanPanel({analysis, numberControl, metricStrip, section, dataTable, measure});
export const analysisPanels = [report, spot, fans, wavefront, mtf, trace, raman, detector, layoutCheck];
