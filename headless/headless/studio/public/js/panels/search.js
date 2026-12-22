// Bottom dock: Optimise and Tolerance. Variables, tolerances and compensators
// are picked from the current design (surfaces or objects and their
// properties); every value is the user's input. Results keep the best design as
// a handle that can be applied as one undo step.
import {state, call, change, emit, mode, setDesign, setResult} from '../store.js';
import {h, put, fmt, pct, table, kv, numberInput, selectInput, toast} from '../ui.js';
import {chart} from '../plot.js';
import {preferences} from '../preferences.js';
import {ramanInputs} from '../raman-settings.js';
import {icon} from '../icons.js';

const store = preferences.get('search', {});
const save = () => preferences.set('search', store);
// Rows and a detector saved by an earlier version belonged to whichever design was open then.
const record = value => value && typeof value === 'object' && !Array.isArray(value);
for (const [key, saved] of Object.entries(store)) {
  if (!record(saved)) {
    delete store[key];
    continue;
  }
  delete saved.rows;
  if (!record(saved.objective)) delete saved.objective;
  else delete saved.objective.detector;
  if (!record(saved.constraints)) delete saved.constraints;
}
/** Settings that carry over between designs of one mode (algorithm, limits, the objective's
 * metric), kept in localStorage. */
const bucket = name => (store[`${name}:${mode()}`] ??= {});
// Variables, tolerances, compensators and detector IDs belong to one open design.
const ofDesign = () => (state.document.search ??= {rows: {}, detector: {}});
const rowsOf = name => (ofDesign().rows[name] ??= []);
const detectorOf = (name, detectors) => {
  const chosen = ofDesign().detector[name];
  return detectors.some(o => o.id === chosen) ? chosen : detectors[0]?.id;
};
const ramanSelection = name =>
  ramanInputs(state.description, {
    source: ofDesign().source ?? state.document.raman?.source,
    detector: ofDesign().detector['raman-' + name] ?? state.document.raman?.detector,
  });
const running = new Set();
const rerender = () => emit('result');

/** Selectable targets and properties of the current design, with current values. */
function properties() {
  const d = state.description;
  if (mode() === 'SEQ')
    return d.surfaces.slice(1, -1).flatMap(s =>
      [
        ['radius', s.radius],
        ['curvature', s.radius ? 1 / s.radius : 0],
        ['thickness', s.thickness],
        ['conic', s.conic ?? 0],
      ].map(([property, value]) => ({
        target: 'surface',
        id: s.id,
        label: `${s.id} ${property}`,
        property,
        value,
      })),
    );
  return d.objects.flatMap(o =>
    [
      ...['X', 'Y', 'Z', 'Tilt X', 'Tilt Y', 'Tilt Z'].map((name, k) => ({
        target: 'object',
        id: o.id,
        label: `${o.id} ${name}`,
        property: `position.${k}`,
        value: o.position[k],
      })),
      ...o.parameters
        .filter(p => p.units === 'design length units' || /conic|^Front A|^Rear A/.test(p.name))
        .map(p => ({
          target: 'object',
          id: o.id,
          label: `${o.id} ${p.name}`,
          property: `parameter.${p.name}`,
          value: p.value,
        })),
    ].map(x => ({...x, label: `${x.label}${o.name ? ` (${o.name})` : ''}`})),
  );
}
const currentValue = (props, row) =>
  props.find(p => p.target === row.target && String(p.id) === String(row.id) && p.property === row.property)
    ?.value;

/** Editable rows of {target, id, property, ...extra}, with an "Add" picker. */
function rowsEditor(name, columns, defaults) {
  const rows = rowsOf(name),
    props = properties();
  const picker = selectInput(
    props.map((p, i) => [i, p.label]),
    0,
    () => {},
    {
      'aria-label':
        {optimize: 'Variable', tolerance: 'Tolerance', compensators: 'Compensator'}[name] + ' property',
    },
  );
  return h(
    'div',
    {class: 'study-rows'},
    h(
      'div',
      {class: 'study-table', hidden: !rows.length, 'data-scroll': ''},
      h(
        'table',
        {class: 'grid'},
        h(
          'thead',
          {},
          h(
            'tr',
            {},
            h('th', {}, 'Property'),
            h('th', {class: 'num'}, 'Current'),
            columns.map(([, label]) => h('th', {class: 'num'}, label)),
            h('th', {}),
          ),
        ),
        h(
          'tbody',
          {},
          rows.map((row, i) =>
            h(
              'tr',
              {},
              h(
                'td',
                {style: 'padding:0 5px'},
                `${row.target === 'surface' ? '' : 'object '}${row.id} ${row.property}`,
              ),
              h('td', {class: 'num'}, fmt(currentValue(props, row))),
              columns.map(([key, label]) =>
                h(
                  'td',
                  {},
                  numberInput(
                    row[key],
                    v => {
                      row[key] = v;
                    },
                    {title: row.id + ' ' + row.property + ' · ' + label},
                  ),
                ),
              ),
              h(
                'td',
                {},
                h(
                  'button',
                  {
                    class: 'ghost',
                    'aria-label': 'Remove ' + row.id + ' ' + row.property,
                    onClick: () => {
                      rows.splice(i, 1);
                      rerender();
                    },
                  },
                  '×',
                ),
              ),
            ),
          ),
        ),
      ),
    ),
    h(
      'div',
      {class: 'row property-picker'},
      picker,
      h(
        'button',
        {
          disabled: !props.length,
          onClick: () => {
            const p = props[Number(picker.value)];
            if (!p) return;
            rows.push({target: p.target, id: p.id, property: p.property, ...defaults(p.value, p.property)});
            rerender();
          },
        },
        icon('plus', 14),
        'Add',
      ),
    ),
  );
}

function objectiveEditor(name) {
  const b = bucket(name),
    seq = mode() === 'SEQ';
  b.objective ??= seq ? {metric: 'rms'} : {metric: 'detectorPower'};
  const dets = (state.description.objects ?? []).filter(o => o.type === 'NSC_DETE');
  const metrics = seq
    ? [
        ['rms', 'RMS spot radius (all fields)'],
        ['wavefront', 'RMS wavefront error'],
      ]
    : [
        ['detectorPower', 'Detector power'],
        ['fiberPower', 'Fibre accepted power'],
        ...(state.description.raman ? [['ramanSignal', 'Raman signal']] : []),
        ['detectorRms', 'Detector RMS radius'],
      ];
  if (!metrics.some(m => m[0] === b.objective.metric)) b.objective.metric = metrics[0][0];
  const raman = b.objective.metric === 'ramanSignal' ? ramanSelection(name) : null;
  return h(
    'div',
    {class: 'row'},
    h(
      'label',
      {},
      'Objective',
      selectInput(metrics, b.objective.metric, v => {
        b.objective.metric = v;
        save();
        rerender();
      }),
    ),
    seq
      ? null
      : h(
          'label',
          {},
          'Detector',
          selectInput(
            raman?.receiverMenu ?? dets.map(o => [o.id, o.id + ' ' + (o.name ?? '')]),
            raman ? (raman.detector ?? '') : detectorOf(name, dets),
            v => {
              ofDesign().detector[raman ? 'raman-' + name : name] = v === 'all' ? v : Number(v);
            },
          ),
        ),
    seq
      ? null
      : h(
          'label',
          {},
          'Rays per source',
          numberInput(
            b.rays ?? 20000,
            v => {
              b.rays = Math.max(b.objective.metric === 'ramanSignal' ? 128 : 100, Math.round(v));
              save();
            },
            {width: '80px'},
          ),
        ),
    !seq && b.objective.metric === 'ramanSignal'
      ? h(
          'label',
          {},
          'Laser',
          selectInput(raman.sourceMenu, raman.source ?? '', v => {
            ofDesign().source = Number(v);
          }),
        )
      : null,
    !seq && b.objective.metric === 'ramanSignal'
      ? h(
          'label',
          {},
          'Elastic limit (W)',
          h('input', {
            type: 'number',
            step: 'any',
            min: 0,
            style: 'width:86px',
            placeholder: 'None',
            value: ofDesign().limit ?? '',
            onChange: e => {
              ofDesign().limit = e.target.value === '' ? undefined : Number(e.target.value);
            },
          }),
        )
      : null,
    !seq && b.objective.metric === 'ramanSignal'
      ? h(
          'label',
          {},
          'Depth (mm)',
          numberInput(
            ofDesign().depthMm ?? state.description.raman.layers.reduce((n, l) => n + l.thickness, 0),
            v => {
              ofDesign().depthMm = v;
            },
            {width: '68px'},
          ),
        )
      : null,
    seq
      ? null
      : h(
          'label',
          {},
          'Seed',
          numberInput(
            b.seed ?? 1,
            v => {
              b.seed = Math.round(v);
              save();
            },
            {width: '50px'},
          ),
        ),
  );
}
function objectiveRequest(name) {
  const b = bucket(name),
    seq = mode() === 'SEQ',
    dets = (state.description.objects ?? []).filter(o => o.type === 'NSC_DETE');
  if (seq)
    return {objective: {metric: b.objective.metric, fields: 'all'}, options: {pupilSampling: 'gaussian'}};
  if (b.objective.metric === 'ramanSignal') {
    const pref = state.document.raman ?? {};
    const {source, detector, detectors, problem} = ramanSelection(name);
    if (problem) throw new Error(problem);
    return {
      objective: {
        metric: 'ramanSignal',
        ...(detector === 'all' ? {detectors} : {detector}),
        depthMm: ofDesign().depthMm,
        maxElasticPower: ofDesign().limit,
        source,
        grid: pref.grid,
      },
      options: {
        seed: b.seed ?? 1,
        rays: b.rays ?? 20000,
        ...(pref.maxDepth ? {maxDepth: pref.maxDepth} : {}),
      },
    };
  }
  const sources = (state.description.objects ?? []).filter(
    o => o.type === 'NSC_SR2A' && (o.parameters.find(p => p.name === 'Analysis rays')?.value ?? 0) > 0,
  );
  return {
    objective: {
      metric: b.objective.metric,
      detector: detectorOf(name, dets),
      ...(b.objective.metric !== 'detectorRms' ? {minThroughput: 0} : {}),
    },
    options: {
      seed: b.seed ?? 1,
      ...(sources.length ? {sources: sources.map(o => ({object: o.id, rays: b.rays ?? 20000}))} : {}),
    },
  };
}

async function execute(id, request) {
  const designId = state.designId;
  running.add(id);
  rerender();
  try {
    setResult(id, {designId, data: await request(designId)});
  } catch (error) {
    setResult(id, {designId, error});
    toast(`${error.message}${error.hint ? ` — ${error.hint}` : ''}`, true);
  } finally {
    running.delete(id);
    rerender();
  }
}
const header = (id, run, label) => {
  const r = state.results[id];
  return h(
    'div',
    {class: 'row', style: 'margin-top:0'},
    h(
      'button',
      {class: 'primary', disabled: running.has(id), onClick: run},
      running.has(id) ? null : icon('play', 14),
      running.has(id) ? 'Running…' : label,
    ),
    r && !running.has(id)
      ? h(
          'button',
          {
            class: 'ghost',
            onClick: e =>
              e.currentTarget
                .closest('.dock-body')
                .querySelector('.study-grid + *')
                ?.scrollIntoView({block: 'start'}),
          },
          r.error ? 'View error' : 'View result',
          icon('arrowDown', 14),
        )
      : null,
    r && r.designId !== state.designId
      ? h('span', {class: 'stale'}, 'This result is for an earlier version of the design.')
      : null,
  );
};

const optimizePanel = {
  id: 'optimize',
  title: 'Optimise',
  on: ['design', 'result'],
  render(body) {
    const b = bucket('optimize'),
      seq = mode() === 'SEQ';
    b.algorithm ??= seq ? 'dls' : 'pattern';
    b.maxEvaluations ??= 60;
    b.constraints ??= {};
    const algorithms = seq
      ? [
          ['dls', 'Damped least squares'],
          ['pattern', 'Pattern search'],
          ['coordinate', 'Coordinate search'],
        ]
      : [
          ['pattern', 'Pattern search'],
          ['coordinate', 'Coordinate search'],
        ];
    const constraintFields = seq
      ? [
          ['minCenterThickness', 'Min centre thickness'],
          ['minEdgeThickness', 'Min edge thickness'],
          ['minEdgeAirGap', 'Min edge air gap'],
          ['maxTotalTrack', 'Max total track'],
        ]
      : [];
    const run = () => {
      const variables = rowsOf('optimize').map(({target, id, property, min, max}) => ({
        target,
        id,
        property,
        min,
        max,
      }));
      if (!variables.length) {
        toast('Add at least one variable.', true);
        return;
      }
      const constraints = {};
      for (const [key] of constraintFields)
        if (Number.isFinite(b.constraints[key])) constraints[key] = b.constraints[key];
      if (!seq) {
        const env = ['x', 'y', 'z'].map(k =>
          Number.isFinite(b.constraints[`env${k}`]) ? b.constraints[`env${k}`] : null,
        );
        if (env.some(v => v !== null)) constraints.maxEnvelope = env;
        if (b.constraints.noNewOverlaps) constraints.noNewOverlaps = true;
      }
      execute('optimize', designId =>
        call(
          'optimize',
          {
            designId,
            variables,
            ...objectiveRequest('optimize'),
            algorithm: b.algorithm,
            maxEvaluations: b.maxEvaluations,
            ...(Object.keys(constraints).length ? {constraints} : {}),
          },
          'optimise',
        ),
      );
    };
    put(
      body,
      header('optimize', run, 'Optimise'),
      h(
        'div',
        {class: 'study-grid'},
        h(
          'section',
          {},
          h('h3', {}, 'Variables'),
          rowsEditor(
            'optimize',
            [
              ['min', 'Min'],
              ['max', 'Max'],
            ],
            (v, property) => {
              const span = Math.max(Math.abs(v) * 0.2, property.startsWith('position.') ? 1 : 0.5);
              return {min: +(v - span).toPrecision(6), max: +(v + span).toPrecision(6)};
            },
          ),
          h('p', {class: 'note'}, 'Add a property, then set the lower and upper bounds for the search.'),
        ),
        h(
          'section',
          {},
          h('h3', {}, 'Objective and search'),
          objectiveEditor('optimize'),
          h(
            'div',
            {class: 'row'},
            h(
              'label',
              {},
              'Algorithm',
              selectInput(algorithms, b.algorithm, v => {
                b.algorithm = v;
                save();
              }),
            ),
            h(
              'label',
              {},
              'Max evaluations',
              numberInput(
                b.maxEvaluations,
                v => {
                  b.maxEvaluations = Math.max(2, Math.min(1000, Math.round(v)));
                  save();
                },
                {width: '60px'},
              ),
            ),
          ),
        ),
        h(
          'section',
          {},
          h('h3', {}, 'Constraints'),
          h(
            'div',
            {class: 'row'},
            constraintFields.map(([key, label]) =>
              h(
                'label',
                {},
                label,
                h('input', {
                  value: b.constraints[key] ?? '',
                  style: 'width:60px',
                  onChange: e => {
                    b.constraints[key] = e.target.value === '' ? undefined : Number(e.target.value);
                    save();
                  },
                }),
              ),
            ),
            seq
              ? null
              : [
                  ['x', 'Max size x'],
                  ['y', 'Max size y'],
                  ['z', 'Max size z'],
                ].map(([k, label]) =>
                  h(
                    'label',
                    {},
                    `${label} (mm)`,
                    h('input', {
                      value: b.constraints[`env${k}`] ?? '',
                      style: 'width:60px',
                      onChange: e => {
                        b.constraints[`env${k}`] = e.target.value === '' ? undefined : Number(e.target.value);
                        save();
                      },
                    }),
                  ),
                ),
            seq
              ? null
              : h(
                  'label',
                  {},
                  h('input', {
                    type: 'checkbox',
                    checked: b.constraints.noNewOverlaps,
                    onChange: e => {
                      b.constraints.noNewOverlaps = e.target.checked;
                      save();
                    },
                  }),
                  'No new collisions',
                ),
          ),
          h('p', {class: 'note'}, 'Leave a field blank to omit that constraint.'),
        ),
      ),
    );
    const r = state.results.optimize;
    if (r?.error)
      put(
        body,
        h('div', {class: 'error'}, r.error.message),
        r.error.hint ? h('div', {class: 'note'}, r.error.hint) : null,
      );
    if (!r?.data) return;
    const o = r.data,
      unit = o.objective?.unit ?? '',
      stale = r.designId !== state.designId; // the best design continues a design that is no longer current
    put(
      body,
      h('h3', {}, 'Result'),
      h(
        'div',
        {class: 'plots'},
        h(
          'div',
          {},
          kv([
            ['Stopped because', o.reason],
            ['Evaluations', o.evaluations],
            ['Start', `${fmt(o.baseline?.value)} ${unit}`],
            ['Best', `${fmt(o.best?.value)} ${unit}`],
            ['Change', o.baseline?.value ? pct(o.best.value / o.baseline.value - 1, 1) : '—'],
          ]),
          table(
            ['Variable', 'Start', 'Best', 'Min', 'Max'],
            o.variables.map((v, i) => [
              `${v.target === 'surface' ? '' : 'object '}${v.id} ${v.property}`,
              o.baseline?.values?.[i],
              o.best?.values?.[i],
              v.min,
              v.max,
            ]),
          ),
          h(
            'div',
            {class: 'row'},
            h(
              'button',
              {
                class: 'primary',
                disabled: !o.bestDesign || !o.improved || stale,
                onClick: () =>
                  change(() => {
                    if (r.designId !== state.designId || state.results.optimize !== r)
                      return toast('The design or result changed. Review it before applying.', true);
                    setDesign(o.bestDesign);
                    toast('Best design applied. Use Undo to restore the previous design.');
                  }),
              },
              'Apply best design',
            ),
            o.improved ? null : h('span', {class: 'muted'}, 'No improvement found.'),
            o.improved && stale
              ? h('span', {class: 'muted'}, 'The design changed since this result: optimise again to apply.')
              : null,
          ),
        ),
        h(
          'div',
          {},
          chart(
            [
              {
                points: (o.history ?? []).filter(x => x.valid).map(x => [x.evaluation, x.value]),
                colour: 'var(--chart-blue)',
                radius: 2,
              },
            ],
            {xLabel: 'evaluation', yLabel: `objective (${unit})`, title: 'History (feasible evaluations)'},
          ),
        ),
      ),
      h('div', {class: 'note'}, o.method ?? ''),
    );
  },
};

const tolerancePanel = {
  id: 'tolerance',
  title: 'Tolerance',
  on: ['design', 'result'],
  render(body) {
    const b = bucket('tolerance');
    b.trials ??= 20;
    b.seed ??= 1;
    const run = () => {
      const tolerances = rowsOf('tolerance').map(({target, id, property, delta}) => ({
        target,
        id,
        property,
        delta,
      }));
      if (!tolerances.length) {
        toast('Add at least one tolerance.', true);
        return;
      }
      const compensators = rowsOf('compensators').map(({target, id, property, min, max}) => ({
        target,
        id,
        property,
        min,
        max,
      }));
      execute('tolerance', designId =>
        call(
          'tolerance',
          {
            designId,
            tolerances,
            ...objectiveRequest('tolerance'),
            trials: b.trials,
            seed: b.seed,
            ...(compensators.length ? {compensators} : {}),
            ...(Number.isFinite(b.budget) && b.budget > 0 ? {budget: {relative: b.budget / 100}} : {}),
          },
          'tolerance',
        ),
      );
    };
    put(
      body,
      header('tolerance', run, 'Run tolerance analysis'),
      h(
        'div',
        {class: 'study-grid'},
        h(
          'section',
          {},
          h('h3', {}, 'Tolerances'),
          rowsEditor('tolerance', [['delta', '± Delta']], (v, property) => ({
            delta:
              property.startsWith('position.3') ||
              property.startsWith('position.4') ||
              property.startsWith('position.5')
                ? 0.1
                : 0.05,
          })),
          h('p', {class: 'note'}, 'Each property varies uniformly within ± delta.'),
        ),
        h(
          'section',
          {},
          h('h3', {}, 'Compensators'),
          rowsEditor(
            'compensators',
            [
              ['min', 'Min'],
              ['max', 'Max'],
            ],
            v => ({min: +(v - 1).toPrecision(6), max: +(v + 1).toPrecision(6)}),
          ),
          h('p', {class: 'note'}, 'Optional. These properties are re-optimised for every trial.'),
        ),
        h(
          'section',
          {},
          h('h3', {}, 'Objective and trials'),
          objectiveEditor('tolerance'),
          h(
            'div',
            {class: 'row'},
            h(
              'label',
              {},
              'Monte Carlo trials',
              numberInput(
                b.trials,
                v => {
                  b.trials = Math.max(0, Math.min(2000, Math.round(v)));
                  save();
                },
                {width: '60px'},
              ),
            ),
            h(
              'label',
              {},
              'Seed',
              numberInput(
                b.seed,
                v => {
                  b.seed = Math.round(v);
                  save();
                },
                {width: '50px'},
              ),
            ),
            h(
              'label',
              {
                title:
                  'Inverse sensitivity: the largest deviation of each tolerance alone that loses no more than this share of the nominal objective (blank = off).',
              },
              'Allowed loss per tolerance (%)',
              h('input', {
                value: b.budget ?? '',
                style: 'width:50px',
                onChange: e => {
                  b.budget = e.target.value === '' ? undefined : Number(e.target.value);
                  save();
                },
              }),
            ),
          ),
        ),
      ),
    );
    const r = state.results.tolerance;
    if (r?.error)
      put(
        body,
        h('div', {class: 'error'}, r.error.message),
        r.error.hint ? h('div', {class: 'note'}, r.error.hint) : null,
      );
    if (!r?.data) return;
    const t = r.data,
      unit = t.objective?.unit ?? '',
      mc = t.monteCarlo,
      st = mc?.statistics;
    put(
      body,
      h('h3', {}, 'Sensitivity (one at a time)'),
      table(
        ['Tolerance', '± delta', `+ value`, `− value`, 'Worst change'],
        t.sensitivity.map(s => [
          `${s.target ?? ''} ${s.id ?? s.name ?? ''} ${s.property ?? ''}`.trim(),
          s.delta,
          s.plus?.valid ? s.plus.value : (s.plus?.reason ?? 'failed'),
          s.minus?.valid ? s.minus.value : (s.minus?.reason ?? 'failed'),
          s.worstChange ?? '—',
        ]),
      ),
      kv([
        ['Nominal', `${fmt(t.nominal?.value)} ${unit}`],
        t.compensatedNominal ? ['Nominal, compensated', `${fmt(t.compensatedNominal.value)} ${unit}`] : null,
        ['RSS estimate', `${fmt(t.rss?.estimatedValue)} ${unit}`],
      ]),
      t.inverse
        ? [
            h(
              'h3',
              {},
              `Allowed deviation per tolerance (each alone, ≤ ${fmt(100 * (t.inverse.budget.relative ?? 0))} % loss)`,
            ),
            table(
              ['Tolerance', 'Searched up to', 'Allowed ±', 'Share of searched', 'Limited by'],
              t.inverse.rows.map(x => [
                `${x.target ?? ''} ${x.id ?? x.name ?? ''} ${x.property ?? ''}`.trim(),
                x.delta,
                x.allowable ?? `< ${fmt(x.belowSearch)}`,
                x.reachedDelta ? 'within budget' : x.allowable === null ? '—' : pct(x.allowable / x.delta, 0),
                x.infeasible ? `${x.limitedBy}: infeasible (${x.infeasible})` : (x.limitedBy ?? '—'),
              ]),
            ),
            h('div', {class: 'note'}, t.inverse.note),
          ]
        : null,
      mc
        ? [
            h('h3', {}, `Monte Carlo: ${mc.trials} trials, ${mc.failed} failed`),
            st
              ? kv([
                  ['Mean', fmt(st.mean)],
                  ['Std deviation', fmt(st.standardDeviation)],
                  ['Best', fmt(st.best)],
                  ['Worst', fmt(st.worst)],
                  ...Object.entries(st.percentiles ?? {}).map(([p, v]) => [`${p} %`, fmt(v)]),
                ])
              : null,
            h('div', {class: 'note'}, st?.percentileMeaning ?? ''),
          ]
        : null,
      h('div', {class: 'note'}, t.method ?? ''),
    );
  },
};

export const searchPanels = [optimizePanel, tolerancePanel];
