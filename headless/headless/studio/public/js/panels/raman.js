import {state, call, edit, emit} from '../store.js';
import {ramanInputs, ramanSpec} from '../raman-settings.js';
import {h, put, clear, numberInput, textInput, selectInput, fmt, pct, table, toast, download} from '../ui.js';
import {chart, COLOURS} from '../plot.js';
import {glassBudget, insertionReadout, watts} from './raman-background.js';

const label = (name, control) => h('label', {}, name, control);
const button = (text, onClick, attrs = {}) => h('button', {type: 'button', onClick, ...attrs}, text);
const note = text => h('div', {class: 'analysis-note'}, text);
const parameter = (object, key, name, width = '66px') =>
  Array.isArray(object[key])
    ? h('span', {title: JSON.stringify(object[key])}, 'Table · ' + object[key].length)
    : numberInput(
        object[key],
        v => {
          object[key] = v;
        },
        {title: name, width},
      );
const row = (...children) => h('div', {class: 'raman-row'}, children);

async function sampleEditor() {
  const designId = state.designId;
  let presets;
  try {
    presets = (await call('catalog')).ramanSamples;
  } catch (e) {
    toast(e.message, true);
    return;
  }
  if (designId !== state.designId) return;
  const original = state.description.raman;
  let sample = structuredClone(original ?? presets.oral);
  const fields = h('div', {class: 'raman-editor'});
  const error = h('div', {class: 'analysis-message warn', role: 'alert', hidden: true});
  const modal = h('dialog', {class: 'raman-dialog', 'aria-label': 'Raman sample'});
  const choose = selectInput(
    [
      ...(original ? [['current', 'Current sample']] : []),
      ...Object.entries(presets).map(([id, s]) => [id, s.name]),
    ],
    original ? 'current' : 'oral',
    key => {
      const {origin, normal, width} = sample;
      sample =
        key === 'current'
          ? structuredClone(original)
          : {...structuredClone(presets[key]), origin, normal, width};
      render();
    },
    {'aria-label': 'Sample template'},
  );
  const render = () => {
    const {layers, peaks} = sample;
    const triples = (name, values) =>
      row(
        h('strong', {}, name),
        ['X', 'Y', 'Z'].map((a, i) => label(a, parameter(values, i, name + ' ' + a, '80px'))),
      );
    const remove = (a, i, extra) =>
      button(
        'Remove',
        () => {
          a.splice(i, 1);
          extra?.();
          render();
        },
        {disabled: a.length === 1},
      );
    clear(
      fields,
      row(
        label(
          'Name',
          textInput(sample.name, v => (sample.name = v)),
        ),
        label('Width (mm)', parameter(sample, 'width', 'Square width in mm')),
      ),
      triples('Front centre (mm)', sample.origin),
      triples('Inward normal', sample.normal),
      h('h4', {}, 'Layers from front to back'),
      note(
        'All lengths in mm. Absorption μa and reduced scattering μs′ in mm⁻¹. The exponent b sets μs′(λ) = μs′(785) × (785 / λ)ᵇ.',
      ),
      table(
        ['Layer', 'Thickness', 'n', 'μa', 'μs′', 'g', 'b', ''],
        layers.map((l, i) => [
          textInput(l.name, v => (l.name = v), {title: 'Layer name'}),
          ...['thickness', 'n', 'muA', 'muSp', 'g', 'power'].map(k => parameter(l, k, l.name + ' ' + k)),
          remove(layers, i),
        ]),
      ),
      button(
        '+ Layer',
        () => {
          layers.push({...structuredClone(layers.at(-1)), name: 'Layer ' + (layers.length + 1)});
          render();
        },
        {disabled: layers.length >= 8},
      ),
      h(
        'h4',
        {},
        sample.calibrated
          ? 'Stokes lines · calibrated coefficients (mm⁻¹)'
          : 'Stokes lines · relative strength by layer',
      ),
      table(
        ['Shift (cm⁻¹)', 'FWHM (cm⁻¹)', ...layers.map(l => l.name), ''],
        peaks.map((p, i) => [
          parameter(p, 'shift', 'Raman shift'),
          parameter(p, 'fwhm', 'Full width at half maximum'),
          ...layers.map(l => parameter(l.strengths, i, l.name + ' line ' + (i + 1))),
          remove(peaks, i, () => layers.forEach(l => l.strengths.splice(i, 1))),
        ]),
      ),
      button(
        '+ Peak',
        () => {
          peaks.push({shift: Math.max(...peaks.map(p => p.shift)) + 100, fwhm: 20});
          layers.forEach(l => l.strengths.push(1));
          render();
        },
        {disabled: peaks.length >= 16},
      ),
      row(
        button('Edit optical data as JSON', () => editData()),
        button('Save sample', () =>
          download('sample.json', JSON.stringify(sample, null, 2), 'application/json'),
        ),
      ),
      note(
        'Widths shape the displayed spectrum. Transport uses each line centre. Leave an air gap between the sample and optics. Sample paths appear after a Raman run.',
      ),
    );
  };
  function editData() {
    const area = h('textarea', {
      rows: 18,
      'aria-label': 'Sample JSON',
      spellcheck: 'false',
      value: JSON.stringify(sample, null, 2),
    });
    const message = h('p', {role: 'alert'});
    const editor = h(
      'dialog',
      {class: 'raman-dialog', 'aria-label': 'Optical data'},
      h('h3', {}, 'Sample data'),
      note(
        'Use numbers or increasing [nm, value] pairs for n, muA, muSp and g. For tabulated muSp, set power to 0. Only use calibrated with measured peak probabilities per mm.',
      ),
      area,
      message,
      h(
        'div',
        {class: 'actions'},
        button('Cancel', () => editor.close()),
        button(
          'Apply data',
          async () => {
            try {
              const data = JSON.parse(area.value);
              // Let the same sample validator used by the headless API check
              // this draft without replacing the open design or its undo history.
              const check = await call(
                'edit',
                {designId, edits: [{target: 'raman', sample: data}]},
                'Check sample',
              );
              sample = check.description.raman;
              await call('release', {designIds: [check.designId]}, 'Release draft');
              render();
              editor.close();
            } catch (e) {
              message.textContent = e.message;
            }
          },
          {class: 'primary'},
        ),
      ),
    );
    editor.addEventListener('close', () => editor.remove());
    document.body.append(editor);
    editor.showModal();
  }
  async function commit(remove = false) {
    try {
      if (designId !== state.designId) throw Error('The design changed. Reopen the sample editor.');
      save.disabled = true;
      await edit(
        [remove ? {target: 'raman', op: 'remove'} : {target: 'raman', sample}],
        remove ? 'Remove Raman sample' : 'Set Raman sample',
      );
      modal.close();
    } catch (e) {
      save.disabled = false;
      error.hidden = false;
      error.textContent = e.message;
      error.scrollIntoView({block: 'nearest'});
    }
  }
  const save = button('Apply sample', () => commit(), {class: 'primary'});
  put(
    modal,
    h('h3', {}, 'Raman sample'),
    row(label('Template', choose), note('Illustrative phantoms for optical design.')),
    fields,
    error,
    h(
      'div',
      {class: 'actions'},
      original ? button('Remove sample', () => commit(true)) : null,
      button('Cancel', () => modal.close()),
      save,
    ),
  );
  modal.addEventListener('close', () => modal.remove());
  render();
  document.body.append(modal);
  modal.showModal();
}

function heatmap(title, values, grid, layers, width, unit, density = false) {
  const {nx, nz, zEdges, xEdges} = grid;
  const canvas = h('canvas', {
    width: 480,
    height: 240,
    role: 'img',
    'aria-label': title + ' projected along local Y',
  });
  const ctx = canvas.getContext('2d');
  const end = zEdges.at(-1);
  // Respect the nonuniform lateral and axial grid. Display detected signal as a projected
  // density so that a thin layer does not look dim just because its bins are small.
  const data = values.map((v, i) => {
    const z = Math.floor(i / nx),
      x = i % nx;
    return density ? v / ((xEdges[x + 1] - xEdges[x]) * (zEdges[z + 1] - zEdges[z])) : v;
  });
  const peak = Math.max(...data);
  const palette = ['#11182f', '#223461', '#245c8d', '#1b8c9a', '#44b999', '#c4dc70', '#ffedac'];
  const scale = v => (peak > 0 ? Math.log1p((999 * v) / peak) / Math.log(1000) : 0);
  if (ctx) {
    const xs = xEdges.map(x => Math.round(canvas.width * (x / width + 0.5)));
    for (let z = 0; z < nz; z++) {
      const y = Math.round((canvas.height * zEdges[z]) / end);
      for (let x = 0; x < nx; x++) {
        const level = scale(data[z * nx + x]) * (palette.length - 1);
        const j = Math.min(palette.length - 2, Math.floor(level));
        const rgb = [1, 3, 5].map(i => {
          const channel = k => parseInt(palette[k].slice(i, i + 2), 16);
          return Math.round(channel(j) + (channel(j + 1) - channel(j)) * (level - j));
        });
        ctx.fillStyle = 'rgb(' + rgb.join(',') + ')';
        ctx.fillRect(xs[x], y, xs[x + 1] - xs[x], Math.round((canvas.height * zEdges[z + 1]) / end) - y);
      }
    }
    // A light/dark dash remains legible over both ends of the colour scale.
    for (const l of layers.slice(1)) {
      const y = Math.round((canvas.height * l.startMm) / end);
      ctx.fillStyle = 'rgba(12,21,40,.55)';
      ctx.fillRect(0, y, canvas.width, 2);
      ctx.fillStyle = 'rgba(255,255,255,.82)';
      for (let x = 0; x < canvas.width; x += 12) ctx.fillRect(x, y, 6, 2);
    }
  }
  const caption = 'Peak ' + fmt(peak, 4) + ' ' + unit;
  const readout = note(caption);
  canvas.addEventListener('pointermove', e => {
    const rect = canvas.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width,
      z = (end * (e.clientY - rect.top)) / rect.height;
    const row = zEdges.findIndex(v => v > z) - 1;
    const column = xEdges.findIndex(v => v > (x - 0.5) * width) - 1;
    if (row >= 0 && column >= 0 && x >= 0 && x < 1)
      readout.textContent =
        (layers.find(l => z < l.endMm)?.name ?? '') +
        ' · x ' +
        fmt((x - 0.5) * width, 3) +
        ' · z ' +
        fmt(z, 3) +
        ' mm · ' +
        fmt(data[row * nx + column], 4) +
        ' ' +
        unit;
  });
  canvas.addEventListener('pointerleave', () => (readout.textContent = caption));
  const ticks = (cls, values) =>
    h(
      'div',
      {class: cls},
      values.map(v => h('span', {}, v)),
    );
  return h(
    'figure',
    {},
    h('figcaption', {}, title),
    h(
      'div',
      {class: 'raman-axes'},
      ticks('depth-ticks', ['0', fmt(end / 2, 3), fmt(end, 3)]),
      canvas,
      ticks('lateral-ticks', [fmt(-width / 2, 3), 'X (mm)', fmt(width / 2, 3)]),
    ),
    readout,
  );
}

function samplingVolume(m, grid, unit) {
  const maps = h('div', {class: 'raman-maps'});
  const render = width =>
    clear(
      maps,
      heatmap('Excitation fluence rate', m.maps.excitation, grid, m.layers, width, 'W/mm²'),
      m.maps.collection
        ? heatmap('Mean collection probability', m.maps.collection, grid, m.layers, width, '')
        : null,
      heatmap('Detected origins', m.maps.origin, grid, m.layers, width, unit + '/mm²', true),
    );
  render(grid.width);
  const widths = [grid.width, ...[4, 2].filter(w => w < grid.width)];
  const picker =
    widths.length > 1
      ? label(
          'View',
          selectInput(
            widths.map((w, i) => [w, (i ? 'Central ' : 'Full ') + fmt(w) + ' mm']),
            grid.width,
            v => render(Number(v)),
            {'aria-label': 'Sampling map width'},
          ),
        )
      : null;
  return h(
    'div',
    {},
    row(
      picker,
      note(
        'Depth increases downward in mm. ' +
          (m.layers.length > 1 ? 'Dashed lines mark layer boundaries. ' : '') +
          'Projections along Y use independent log scales. Hover for values.',
      ),
    ),
    maps,
  );
}

function spectrum(r) {
  const rows = (r.adjoint ?? r.forward).peaks;
  const min = Math.max(0, Math.min(...rows.map(p => p.shift - Math.max(4 * p.fwhm, 35))));
  const max = Math.max(...rows.map(p => p.shift + Math.max(4 * p.fwhm, 35)));
  const shifts = Array.from(
    new Set([
      ...rows.map(p => p.shift),
      ...Array.from({length: 601}, (_, i) => min + (i * (max - min)) / 600),
    ]),
  ).sort((a, b) => a - b);
  const lines = (label, peaks, key, colour) => {
    const y = shifts.map(x =>
      peaks.reduce(
        (s, p) => s + (p[key] / p.fwhm) * Math.exp(-4 * Math.LN2 * ((x - p.shift) / p.fwhm) ** 2),
        0,
      ),
    );
    const peak = Math.max(...y) || 1;
    return {label, colour, mode: 'line', points: shifts.map((x, i) => [x, y[i] / peak])};
  };
  const series = [lines('Generated', rows, 'generated', COLOURS[2])];
  if (r.adjoint) series.push(lines('Adjoint', r.adjoint.peaks, 'detected', COLOURS[0]));
  if (r.forward) series.push(lines('Forward', r.forward.peaks, 'detected', COLOURS[1]));
  return chart(series, {
    width: 550,
    height: 218,
    xLabel: 'Raman shift (cm⁻¹)',
    yLabel: 'Normalized signal',
    yRange: [0, 1.05],
    xRange: [min, max],
  });
}

const removable = o => ['NSC_RBLK', 'NSC_CBLK', 'NSC_SLEN', 'NSC_EVAS', 'NSC_CYLENS'].includes(o.type);
const settings = () => (state.document.raman ??= {});
function options() {
  const pref = settings(),
    objects = state.description.objects ?? [];
  const {source, detectors} = ramanInputs(state.description, pref);
  const compareWithout = pref.compareWithout;
  return {
    ...(objects.some(o => o.id === compareWithout && removable(o)) ? {compareWithout} : {}),
    glass: pref.method !== 'forward' && (pref.glass ?? false),
    paths: true,
    method: pref.method ?? 'combined',
    source,
    detectors,
    rays: pref.rays ?? 20000,
    grid: pref.grid ?? 32,
    seed: pref.seed ?? 42,
    maxDepth: pref.maxDepth ?? 256,
  };
}

// The forward simulation follows the light that misses the acceptance cone
// as well as the light that couples. The adjoint launch already lies inside it.
function fiberBudget(f) {
  if (!f?.frontIncident)
    return f ? note('No forward Stokes packets hit the front of a selected fiber core.') : null;
  const parts = [
    ['Coupled', f.accepted, 'var(--chart-teal)'],
    ['Transmitted outside NA', f.outsideNaTransmission, 'var(--chart-gold)'],
    ['Facet reflection', f.facetReflection, 'var(--chart-violet)'],
  ];
  return h(
    'div',
    {class: 'raman-fiber'},
    row(
      h('strong', {}, 'Fiber coupling'),
      parts.map(([label, amount, color]) =>
        h('span', {}, h('i', {style: 'background:' + color}), label + ' ' + pct(amount / f.frontIncident, 2)),
      ),
    ),
    h(
      'div',
      {class: 'raman-budget-bar', 'aria-hidden': 'true'},
      parts.map(([, amount, color]) =>
        h('span', {style: 'background:' + color + ';width:' + (100 * amount) / f.frontIncident + '%'}),
      ),
    ),
    note(
      'Shares of forward Stokes power incident on the front of the selected cores · ' +
        fmt(f.frontHits) +
        ' hits' +
        (f.couplingStandardError != null
          ? ' · Coupling SE ' + fmt(100 * f.couplingStandardError, 3) + ' percentage points'
          : ''),
    ),
  );
}

export function ramanPanel({analysis, numberControl, metricStrip, section, dataTable, measure}) {
  const panel = analysis({
    id: 'raman',
    title: 'Raman',
    modes: ['NSC'],
    symbol: 'wave',
    ready: () => Boolean(state.description?.raman && !ramanInputs(state.description, settings()).problem),
    hint: () =>
      state.description.raman
        ? (ramanInputs(state.description, settings()).problem ??
          'Run combined transport to compare independent estimates, or use Adjoint for fast design iterations.')
        : 'Add a sample at the laser focus. The sample generates Stokes light during Raman runs only.',
    options,
    controls(changed) {
      const o = options(),
        pref = settings(),
        objects = state.description.objects;
      const glassToggle = h('input', {
        type: 'checkbox',
        checked: o.glass,
        disabled: o.method === 'forward',
        'data-key': 'raman-glass',
        onChange: e => {
          pref.glass = e.target.checked;
          changed();
        },
      });
      const menu = (name, key, values, current) =>
        label(
          name,
          selectInput(
            values,
            current,
            v => {
              pref[key] = key === 'method' || v === 'all' ? v : Number(v);
              // Source and receiver choices can change readiness and the empty-state hint.
              if (key === 'source' || key === 'detector') return emit('result');
              if (key === 'method') {
                glassToggle.disabled = v === 'forward';
                glassToggle.checked = options().glass;
              }
              changed();
            },
            {'data-key': 'raman-' + key},
          ),
        );
      const numeric = (name, key, min, max, width) =>
        numberControl(name, o[key], v => (pref[key] = Math.max(min, Math.min(max, Math.round(v)))), changed, {
          width,
        });
      const inputs = ramanInputs(state.description, pref);
      const saveSettings = () => {
        const {problem} = ramanInputs(state.description, settings());
        if (problem) return toast(problem, true);
        download(
          'raman-settings.json',
          JSON.stringify(ramanSpec(state.description, options()), null, 2),
          'application/json',
        );
      };
      return [
        button(state.description.raman?.name ?? '+ Add sample', sampleEditor, {
          title: 'Edit Raman sample',
          'data-key': 'raman-sample',
        }),
        menu(
          'Mode',
          'method',
          [
            ['combined', 'Combined'],
            ['adjoint', 'Adjoint'],
            ['forward', 'Forward'],
          ],
          o.method,
        ),
        menu('Laser', 'source', inputs.sourceMenu, inputs.source ?? ''),
        menu('Receiver', 'detector', inputs.receiverMenu, inputs.detector ?? ''),
        numeric('Histories', 'rays', 128, 1000000, '78px'),
        numeric('Grid', 'grid', 8, 64, '44px'),
        numeric('Seed', 'seed', 0, 4294967295, '62px'),
        numeric('Bounce limit', 'maxDepth', 1, 1000, '54px'),
        objects.some(removable) &&
          menu(
            'Compare without',
            'compareWithout',
            [[0, 'Off'], ...objects.filter(removable).map(o => [o.id, o.id + ' ' + o.name])],
            o.compareWithout ?? 0,
          ),
        objects.some(o => removable(o) || o.type === 'NSC_SPHE') &&
          h(
            'label',
            {class: 'analysis-auto', title: 'Bulk Raman from glass in adjoint and combined runs'},
            glassToggle,
            'Glass Raman',
          ),
        state.description.raman &&
          button('Save settings', saveSettings, {
            title: 'Download the sample and current run settings for owb_raman or CLI --spec',
            'data-key': 'raman-save-settings',
          }),
      ];
    },
    run: (designId, options) => call('raman', {designId, options}, 'Raman transport'),
    view(body, r) {
      const m = r.adjoint ?? r.forward,
        unit = r.unit;
      const core = r.fiberCores?.length === 1 && r.detectors.length === 1 ? r.fiberCores[0] : null;
      const fiber = r.forward?.fiber;
      const insertion = r.insertion?.adjoint ?? r.insertion?.forward;
      const summary = solver => measure(solver.detected, unit, 5);
      const error = solver =>
        solver.standardError === null ? 'Unresolved' : pct(solver.standardError / solver.detected);
      const csv = () =>
        download(
          'raman-peaks.csv',
          [
            [
              'shift_cm-1',
              'wavelength_nm',
              'fwhm_cm-1',
              'generated_' + unit,
              'adjoint_' + unit,
              'adjoint_se',
              'forward_' + unit,
              'forward_se',
              'adjoint_generated_' + unit,
              'adjoint_efficiency_fraction',
              'adjoint_efficiency_se',
              'forward_generated_' + unit,
              'forward_efficiency_fraction',
              'forward_efficiency_se',
              ...(insertion ? ['without_optic_' + unit, 'insertion_loss_fraction', 'insertion_loss_se'] : []),
              ...(fiber
                ? [
                    'fiber_front_incident_' + unit,
                    'fiber_accepted_' + unit,
                    'fiber_outside_na_transmission_' + unit,
                    'fiber_facet_reflection_' + unit,
                    'fiber_coupling_fraction',
                    'fiber_front_hits',
                  ]
                : []),
            ],
            ...m.peaks.map((p, i) => [
              p.shift,
              p.wavelengthNm,
              p.fwhm,
              p.generated,
              r.adjoint?.peaks[i].detected,
              r.adjoint?.peaks[i].standardError,
              r.forward?.peaks[i].detected,
              r.forward?.peaks[i].standardError,
              ...[r.adjoint, r.forward].flatMap(s => [
                s?.peaks[i].generated,
                s?.peaks[i].efficiency,
                s?.peaks[i].efficiencyStandardError,
              ]),
              ...(insertion
                ? [insertion.peaks[i].before, insertion.peaks[i].loss, insertion.peaks[i].lossSE]
                : []),
              ...(fiber
                ? [
                    'frontIncident',
                    'accepted',
                    'outsideNaTransmission',
                    'facetReflection',
                    'coupling',
                    'frontHits',
                  ].map(key => r.forward.peaks[i].fiber[key])
                : []),
            ]),
          ]
            .map(line => line.join(','))
            .join('\n'),
          'text/csv',
        );
      put(
        body,
        insertionReadout(r, metricStrip, dataTable),
        metricStrip('Raman metrics', [
          ['Excitation', measure(r.pumpNm, 'nm')],
          core && ['Core / NA', measure(core.diameterUm, 'µm') + ' / ' + fmt(core.na)],
          ['Collected', pct(m.efficiency, 5)],
          fiber && ['Core coupling', pct(fiber.coupling)],
          r.adjoint && ['Adjoint', summary(r.adjoint)],
          r.forward && ['Forward', summary(r.forward)],
          r.adjoint && ['Adjoint SE', error(r.adjoint)],
          r.forward && ['Forward SE', error(r.forward)],
          ['Median depth', measure(m.medianDepth, 'mm', 4)],
          ['90% depth', measure(m.depth90, 'mm', 4)],
          ['Elastic return', m.elasticPower ? watts(m.elasticPower) : 'Unresolved'],
          ['Transport', measure(r.physicalMs, 'ms', 4)],
        ]),
        row(
          note(
            fmt(r.rays) +
              ' histories per band · ' +
              r.threads +
              ' threads · ' +
              r.grid.nx +
              ' × ' +
              r.grid.nx +
              ' × ' +
              r.grid.nz +
              ' cells · ' +
              (r.adjoint ? 'Adjoint' : 'Forward') +
              ' fractions, maps and depths',
          ),
          note(
            r.forward?.paths?.length
              ? 'Layout · orange pump and cyan collected Stokes paths'
              : r.adjoint?.paths?.length
                ? 'Layout · orange pump and cyan reverse paths'
                : 'No short collected paths to display',
          ),
          button('Peak CSV', csv),
          button('Save results', () => download('raman.json', JSON.stringify(r), 'application/json')),
        ),
        row(
          note('Collected = detected / generated Stokes power'),
          ...[r.adjoint, r.forward]
            .filter(Boolean)
            .map(s =>
              note(
                (s === r.adjoint ? 'Adjoint ' : 'Forward ') +
                  pct(s.efficiency, 5) +
                  (s.efficiencyStandardError != null
                    ? ' ± ' + pct(s.efficiencyStandardError, 5) + ' (1 SE)'
                    : ''),
              ),
            ),
        ),
        fiberBudget(fiber),
        glassBudget(r, dataTable),
        h(
          'div',
          {class: 'raman-charts'},
          section(
            'Spectrum',
            spectrum(r),
            note('Each curve is normalized to its maximum. Gaussian widths are for display.'),
          ),
          section(
            'Detected signal by depth',
            chart(
              ['adjoint', 'forward']
                .filter(k => r[k])
                .map(key => ({
                  label: key === 'adjoint' ? 'Adjoint' : 'Forward',
                  colour: COLOURS[key === 'adjoint' ? 0 : 1],
                  mode: 'line',
                  points: r[key].depth.map((v, z) => [
                    (r.grid.zEdges[z] + r.grid.zEdges[z + 1]) / 2,
                    v / (r.grid.zEdges[z + 1] - r.grid.zEdges[z]),
                  ]),
                })),
              {width: 480, height: 218, xLabel: 'Depth (mm)', yLabel: unit + '/mm'},
            ),
            note('Depth starts at the front surface and increases along the sample normal.'),
          ),
        ),
        section(
          'Stokes peaks',
          dataTable(
            'Raman peaks',
            [
              'Shift (cm⁻¹)',
              'λ (nm)',
              'Generated (' + unit + ')',
              ...(r.adjoint ? ['Adjoint', 'Std. error', 'Collected (adj.)'] : []),
              ...(r.forward ? ['Forward', 'Std. error', 'Collected (fwd.)'] : []),
              ...(fiber ? ['Core coupling'] : []),
              ...(r.comparison ? ['Δ / SE'] : []),
            ],
            m.peaks.map((p, i) => [
              p.shift,
              fmt(p.wavelengthNm, 7),
              p.generated,
              ...[r.adjoint, r.forward]
                .filter(Boolean)
                .flatMap(s => [s.peaks[i].detected, s.peaks[i].standardError, pct(s.peaks[i].efficiency, 5)]),
              ...(fiber ? [pct(r.forward.peaks[i].fiber.coupling)] : []),
              ...(r.comparison ? [fmt(r.comparison[i].sigma, 3)] : []),
            ]),
          ),
          note(
            'Signal in ' +
              unit +
              ' · SE is one estimated standard error. It excludes grid bias and uncertainty in sample properties.',
          ),
        ),
        section('Sampling volume', samplingVolume(m, r.grid, unit)),
        section(
          'Layer contributions',
          dataTable(
            'Layer contributions',
            ['Layer', 'Depth (mm)', 'Signal (' + unit + ')', 'Share'],
            m.layers.map(l => [l.name, fmt(l.startMm) + '–' + fmt(l.endMm), l.detected, pct(l.fraction)]),
          ),
        ),
      );
    },
  });
  const execute = panel.execute;
  panel.execute = async args => {
    if (!state.description?.raman) {
      if (!args?.automatic) await sampleEditor();
      return;
    }
    const {problem} = ramanInputs(state.description, settings());
    if (problem) {
      if (!args?.automatic) toast(problem, true);
      return;
    }
    return execute(args);
  };
  return panel;
}
