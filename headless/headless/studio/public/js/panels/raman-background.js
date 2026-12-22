import {h, clear, selectInput, fmt, pct, download} from '../ui.js';

const note = text => h('div', {class: 'analysis-note'}, text);

export function watts(w) {
  if (!Number.isFinite(w)) return '—';
  if (!w) return '0 W';
  for (const [prefix, scale] of [
    ['', 1],
    ['m', 1e-3],
    ['µ', 1e-6],
    ['n', 1e-9],
    ['p', 1e-12],
    ['f', 1e-15],
    ['a', 1e-18],
  ])
    if (w >= scale) return fmt(w / scale, 4) + ' ' + prefix + 'W';
  return fmt(w, 4) + ' W';
}

export function insertionReadout(r, metricStrip, dataTable) {
  const b = r.insertion;
  if (!b) return null;
  const m = b.adjoint ?? b.forward;
  const precision = (value, se, scale, unit) => {
    if (value == null) return 'Unresolved';
    if (se == null) return (scale * value).toFixed(2) + ' ' + unit + ' · SE unresolved';
    const digits = se && se * scale < 0.01 ? 3 : 2;
    return (scale * value).toFixed(digits) + ' ± ' + fmt(scale * se, 2) + ' ' + unit;
  };
  const laser = (r.adjoint ?? r.forward).laserIncidence;
  const stokes = r.forward?.stokesIncidence;
  const incidence = (label, budget) =>
    budget?.p95Deg == null
      ? budget?.bypass > 0
        ? note(label + ' · all accepted light bypassed the selected optic.')
        : null
      : note(
          label +
            ' · 95% of accepted power that encountered the optic first struck it within ' +
            fmt(budget.p95Deg) +
            '° of normal. Bypass ' +
            pct(budget.bypass / (budget.bypass + budget.viaOptic), 5) +
            '.',
        );
  return h(
    'section',
    {class: 'raman-insertion'},
    metricStrip('Optic insertion comparison', [
      ['Laser without → with', watts(m.laserBeforeW) + ' → ' + watts(m.laserAfterW)],
      ['Laser rejection', precision(m.rejectionDb, m.rejectionDbSE, 1, 'dB')],
      ['Sample collection without → with', pct(m.collectionBefore, 5) + ' → ' + pct(m.collectionAfter, 5)],
      ['Sample Raman loss', precision(m.ramanLoss, m.ramanLossSE, 100, '%')],
    ]),
    h(
      'details',
      {},
      h(
        'summary',
        {},
        'Compare with and without ' + b.name + ' · ' + (b.adjoint ? 'adjoint' : 'forward') + ' · peak losses',
      ),
      dataTable(
        'Insertion by Raman shift',
        [
          'Shift (cm⁻¹)',
          'λ (nm)',
          'Without (' + r.unit + ')',
          'With (' + r.unit + ')',
          'Raman loss',
          'SE (pp)',
        ],
        m.peaks.map(p => [
          p.shift,
          fmt(p.wavelengthNm, 6),
          p.before,
          p.after,
          pct(p.loss, 3),
          p.lossSE == null ? null : fmt(p.lossSE * 100, 3),
        ]),
      ),
      note(
        'The control removes object ' +
          b.object +
          ' and keeps the alignment fixed. Uncertainties are one paired sampling SE. The filter model uses the coating tables in the design.',
      ),
      incidence('Laser', laser),
      incidence('Forward Raman', stokes),
      note(
        'Laser sampling SE · without ' +
          watts(m.laserBeforeSE) +
          ' · with ' +
          watts(m.laserAfterSE) +
          ' · control transport ' +
          fmt(b.controlMs, 4) +
          ' ms',
      ),
    ),
  );
}

// Conversion is first-order in the coefficient. A measured line strength
// can be applied to an existing response without another Monte Carlo run.
function coefficientInput(v, p, readout) {
  const refresh = () => {
    readout.textContent = watts(p.detectedW);
  };
  refresh();
  return h('input', {
    class: 'num',
    value: p.coefficient ?? '',
    placeholder: 'Optional',
    'aria-label': v.name + ' conversion per mm at ' + p.shift + ' inverse centimetres',
    title: 'Photon conversion probability per mm, integrated over this band and all directions',
    onChange: e => {
      const text = e.target.value.trim(),
        value = Number(text);
      if (text && (!Number.isFinite(value) || value < 0 || value > 1)) {
        e.target.value = p.coefficient ?? '';
        e.target.setCustomValidity('Enter a conversion coefficient between 0 and 1 per mm.');
        e.target.reportValidity();
        return;
      }
      if (!text) {
        for (const key of ['coefficient', 'generatedW', 'detectedW', 'standardErrorW']) delete p[key];
      } else {
        p.coefficient = value;
        p.generatedW = value * p.generatedPerCoefficient;
        p.detectedW = value * p.detectedPerCoefficient;
        p.standardErrorW =
          p.standardErrorPerCoefficient == null ? null : value * p.standardErrorPerCoefficient;
      }
      refresh();
    },
    onInput: e => e.target.setCustomValidity(''),
  });
}

export function glassBudget(r, dataTable) {
  const glass = r.glass;
  if (!glass?.optics.length) return null;
  const control = r.insertion?.controlGlass;
  const match = (v, p) =>
    control?.optics.find(o => o.object === v.object)?.peaks.find(row => row.shift === p.shift);
  const rows = glass.optics.flatMap(v => v.peaks.map(p => ({v, p})));
  const shifts = [...new Set(rows.map(({p}) => p.shift))].sort((a, b) => a - b);
  const reference = shifts.filter(shift => rows.some(({p}) => p.shift === shift && p.referenceBand));
  let active = reference.at(-1) ?? shifts[0];
  const body = h('div');
  const render = () => {
    const selected = rows.filter(({p}) => p.shift === active);
    const materials = [...new Set(selected.filter(({p}) => p.referenceBand).map(({v}) => v.material))];
    clear(
      body,
      dataTable(
        'Glass Raman response',
        [
          'Optic',
          'Glass',
          'Pump (W·mm)',
          'Collected',
          ...(control ? ['Without (W·mm)'] : []),
          'Response (W·mm)',
          'Rel. SE',
          'Conversion (mm⁻¹)',
          'Signal',
        ],
        selected.map(({v, p}) => {
          const power = h('span');
          const input = coefficientInput(v, p, power);
          return [
            v.object + ' ' + v.name,
            v.material,
            fmt(v.pumpTrackWmm, 4),
            pct(p.efficiency, 5),
            ...(control ? [fmt(match(v, p)?.detectedPerCoefficient, 4)] : []),
            fmt(p.detectedPerCoefficient, 4),
            p.standardErrorPerCoefficient == null
              ? '—'
              : pct(p.standardErrorPerCoefficient / p.detectedPerCoefficient, 2),
            input,
            power,
          ];
        }),
      ),
      note(
        (materials.length ? 'Reference band for ' + materials.join(', ') + '. ' : 'Sample band. ') +
          'Pump is integrated power along the glass path. Multiply response by the measured conversion per mm to obtain detected watts. Entries apply to this result and are included in exports.',
      ),
    );
  };
  const chooser = selectInput(
    shifts.map(shift => {
      const {p} = rows.find(({p}) => p.shift === shift);
      return [
        shift,
        shift +
          ' cm⁻¹ · ' +
          p.wavelengthNm.toFixed(1) +
          ' nm' +
          (reference.includes(shift) ? ' · glass' : ' · sample'),
      ];
    }),
    active,
    key => {
      active = Number(key);
      render();
    },
    {'aria-label': 'Glass Raman band'},
  );
  const exportRows = () => {
    const header = [
      'object',
      'shift_cm-1',
      'wavelength_nm',
      'reference_band',
      'pump_track_W_mm',
      'generated_per_coefficient_W_mm',
      'response_W_mm',
      'response_se_W_mm',
      'collection_fraction',
      'control_response_W_mm',
      'coefficient_per_mm',
      'generated_W',
      'detected_W',
      'detected_se_W',
    ];
    const values = rows.map(({v, p}) => [
      v.object,
      p.shift,
      p.wavelengthNm,
      p.referenceBand,
      v.pumpTrackWmm,
      p.generatedPerCoefficient,
      p.detectedPerCoefficient,
      p.standardErrorPerCoefficient,
      p.efficiency,
      match(v, p)?.detectedPerCoefficient,
      p.coefficient,
      p.generatedW,
      p.detectedW,
      p.standardErrorW,
    ]);
    download('raman-glass.csv', [header, ...values].map(line => line.join(',')).join('\n'), 'text/csv');
  };
  render();
  return h(
    'section',
    {class: 'raman-glass'},
    h(
      'div',
      {class: 'raman-row'},
      h('h3', {}, 'Glass Raman background'),
      chooser,
      note('Adjoint · separate from sample signal'),
      h('button', {type: 'button', onClick: exportRows}, 'Glass CSV'),
    ),
    body,
  );
}
