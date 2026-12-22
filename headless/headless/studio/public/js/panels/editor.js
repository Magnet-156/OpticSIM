// Prescription sheets, system settings and non-sequential source settings.
// Keep references to optical IDs. Row indices change as surfaces are inserted.
import {state, edit, select, call, mode, log, emit} from '../store.js';
import {h, put, fmt, numberInput, textInput, selectInput, toast} from '../ui.js';
import {icon} from '../icons.js';
import {waveColour} from '../plot.js';

let catalogCache = null;
export async function catalog() {
  return (catalogCache ??= await call('catalog', {}, 'catalog'));
}
const guard = p =>
  p.catch(error => {
    // Restore the accepted prescription after a rejected edit, never leave a
    // failed value on screen as though it had changed the optical model.
    emit('editor-error');
    toast(`${error.message}${error.hint ? ` — ${error.hint}` : ''}`, true);
  });

const surfaceTypes = {
  STANDARD: 'Standard',
  EVENASPH: 'Even asphere',
  ODDASPHE: 'Odd asphere',
  COORDBRK: 'Coordinate break',
  TOROIDAL: 'Toroidal',
  BICONICX: 'Biconic',
  PARAXIAL: 'Paraxial',
  IRREGULA: 'Irregular',
};
const objectTypes = {
  NSC_SLEN: 'Standard lens',
  NSC_EVAS: 'Even asphere lens',
  NSC_RBLK: 'Rectangular volume',
  NSC_CBLK: 'Cylinder volume',
  NSC_SPHE: 'Sphere',
  NSC_CYLENS: 'Cylindrical lens',
  NSC_DETE: 'Detector rectangle',
  NSC_SR2A: 'Source two angle',
  NSC_NULL: 'Null object',
  NSC_ELLI: 'Ellipse',
};
export const typeName = code =>
  surfaceTypes[code] ??
  objectTypes[code] ??
  (code === 'NSC_GRIN9' ? 'Gradient-index rod' : code === 'NSC_POBJ' ? 'Polygon object' : code);
export const lengthUnit = () =>
  (state.description?.units?.length ?? '').toLowerCase().replace(/^inch$/, 'in');
export const surfaceName = s =>
  s.index === 0
    ? 'Object'
    : s.index === state.description.surfaces.length - 1
      ? 'Image'
      : `Surface ${s.index}`;

/** The system edit that removes wavelength i (counted from 0) and keeps the primary on the same
 * wavelength: its index moves down when an earlier one goes. When the primary itself is removed,
 * the first remaining wavelength becomes the primary (replaced: true). */
export function withoutWavelength(wavelengths, primary, i) {
  return {
    patch: {
      wavelengths: wavelengths.filter((_, k) => k !== i),
      primary: i < primary ? primary - 1 : i === primary ? 0 : primary,
    },
    replaced: i === primary,
  };
}

const groupBadges = (d, id) => [
  d.mounts?.some(m => m.objects.includes(id))
    ? h('span', {class: 'pill', title: 'Held by a mount'}, 'M')
    : null,
  d.fibers?.some(f => f.anchor === id || f.cores.some(c => c.object === id))
    ? h('span', {class: 'pill', title: 'Fibre bundle'}, 'F')
    : null,
];

// Position is a six-value patch. Build it from the latest design when
// the edit reaches the queue so fast edits to adjacent axes are cumulative.
export function positionEdit(d, id, axis, value) {
  const object = d.objects.find(o => o.id === id);
  if (!object) throw new Error(`Object ${id} no longer exists.`);
  const position = object.position.map((v, k) => (k === axis ? value : v));
  return [{target: 'object', id, position}];
}

// Keep the focused control, the in-progress text and horizontal scroll position
// intact when another row is selected from the canvas, navigator or grid.
const selections = new WeakMap();
function updateSheet(body, kind) {
  if (kind !== 'select') return false;
  const refresh = selections.get(body.firstElementChild);
  if (!refresh) return false;
  refresh();
  return true;
}

function moveBetweenRows(e) {
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.isComposing) return;
  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
  // Do not steal the native keys of a drop-down or aperture-stop radio group.
  if (!e.target.matches('button, input[type="text"], input:not([type])')) return;
  const cell = e.target.closest('td, th');
  const next =
    e.key === 'ArrowUp' ? cell.parentElement.previousElementSibling : cell.parentElement.nextElementSibling;
  const target = next?.cells[cell.cellIndex]?.querySelector('button, input:not(:disabled)');
  if (!target) return;
  e.preventDefault();
  target.focus();
  target.select?.();
}

function sheet(body, {kind, title, columns, items, cells, toolbar, selectionChanged, variant}) {
  const d = state.description;
  const rows = new Map();
  const surface = kind === 'surface';
  const lines = items.map(item => {
    const {id} = item;
    const name = surface ? surfaceName(item) : `Object ${id}`;
    const inspect = () => {
      if (state.selected?.kind !== kind || state.selected.id !== id) select({kind, id});
    };
    const index = h(
      'button',
      {
        class: 'sheet-index',
        'data-name': name,
        'aria-label': `Inspect ${name}`,
        'aria-pressed': 'false',
        title: `${name} · ${id}`,
        'data-key': `${id}:row`,
      },
      surface ? (item.index === 0 || item.index === d.surfaces.length - 1 ? name : item.index) : id,
      surface ? null : groupBadges(d, id),
    );
    const row = h(
      'tr',
      {onClick: inspect, onFocusin: inspect},
      h('th', {scope: 'row', class: 'idx'}, index),
      cells(item).map((child, i) => {
        const [label, , align, unit] = columns[i];
        const caption = unit ? `${label} (${unit})` : label;
        if (child?.tagName === 'INPUT' || child?.tagName === 'SELECT')
          child.setAttribute('aria-label', `${name}, ${caption}`);
        return h('td', {class: align ?? '', 'data-caption': caption}, child);
      }),
    );
    rows.set(id, {row, index, item});
    return row;
  });

  const header = h(
    'thead',
    {},
    h(
      'tr',
      {},
      h('th', {scope: 'col', class: 'idx'}, surface ? 'Surface' : 'ID'),
      columns.map(([label, width, align, unit]) =>
        h(
          'th',
          {scope: 'col', class: align ?? '', style: width ? `width:${width}` : ''},
          label,
          unit ? h('span', {class: 'column-unit'}, ` ${unit}`) : null,
        ),
      ),
    ),
  );
  const scroll = h(
    'div',
    {class: 'sheet-scroll', 'data-scroll': title},
    h(
      'table',
      {class: 'grid prescription', 'aria-label': title, onKeydown: moveBetweenRows},
      header,
      h('tbody', {}, lines),
    ),
  );
  const root = h('div', {class: `sheet ${variant ?? kind}-sheet`}, toolbar, scroll);
  put(body, root);
  let current;
  const update = () => {
    const next = state.selected?.kind === kind ? rows.get(state.selected.id) : null;
    current?.row.classList.remove('sel');
    current?.index.setAttribute('aria-pressed', 'false');
    current = next;
    current?.row.classList.add('sel');
    current?.index.setAttribute('aria-pressed', 'true');
    selectionChanged?.(current?.item);
    // Reveal the row under the sticky header without shifting to the first column.
    if (!current || !scroll.clientHeight) return;
    const top = current.row.offsetTop - header.offsetHeight;
    const bottom = current.row.offsetTop + current.row.offsetHeight - scroll.clientHeight;
    if (bottom > top && current.row.contains(document.activeElement)) return;
    if (top < scroll.scrollTop) scroll.scrollTop = top;
    else if (bottom > scroll.scrollTop) scroll.scrollTop = bottom;
  };
  selections.set(root, update);
  update();
}

const keyHint = () =>
  h(
    'span',
    {class: 'sheet-hint'},
    h('kbd', {}, '↑'),
    h('kbd', {}, '↓'),
    'Rows',
    h('kbd', {}, 'Tab'),
    'Next field',
  );

const lensData = {
  id: 'lens',
  title: 'Lens data',
  modes: ['SEQ'],
  flush: true,
  on: ['design', 'select', 'editor-error'],
  update: updateSheet,
  render(body) {
    const {surfaces} = state.description;
    const last = surfaces.length - 1;
    const unit = lengthUnit();
    let selected;
    const set = (s, patch, label) => guard(edit([{target: 'surface', id: s.id, ...patch}], label));
    const insertLabel = h('span');
    const help = h('span', {class: 'sheet-help', id: 'surface-remove-reason'});
    const insert = h(
      'button',
      {
        class: 'sheet-add',
        onClick: () => {
          const before = selected && selected.index > 0 ? selected.id : surfaces[last].id;
          guard(
            edit([{target: 'surface', op: 'add', before}], 'insert surface').then(({description}) => {
              const index = description.surfaces.findIndex(s => s.id === before);
              select({kind: 'surface', id: description.surfaces[index - 1].id});
            }),
          );
        },
      },
      icon('plus'),
      insertLabel,
    );
    const remove = h(
      'button',
      {
        class: 'sheet-remove',
        'aria-describedby': 'surface-remove-reason',
        onClick: () => {
          const {id, index} = selected;
          guard(
            edit([{target: 'surface', op: 'remove', id}], 'remove surface').then(({description}) => {
              const next = description.surfaces[Math.min(index, description.surfaces.length - 2)];
              select({kind: 'surface', id: next.id});
            }),
          );
        },
      },
      icon('trash'),
      'Remove',
    );
    sheet(body, {
      kind: 'surface',
      title: 'Lens data',
      toolbar: h('div', {class: 'toolbar sheet-toolbar'}, insert, remove, help, keyHint()),
      selectionChanged(s) {
        selected = s;
        const physical = s && s.index > 0 && s.index < last;
        insertLabel.textContent = physical ? `Insert before surface ${s.index}` : 'Insert before image';
        const reason = !physical
          ? 'Select a physical surface to remove it.'
          : last <= 2
            ? 'Keep at least one physical surface.'
            : s.stop
              ? 'Move the aperture stop to remove this surface.'
              : '';
        remove.disabled = Boolean(reason);
        remove.title = reason || `Remove surface ${s.index}`;
        help.textContent = reason;
        help.hidden = !reason;
      },
      columns: [
        ['Comment'],
        ['Type', '15%'],
        ['Radius', '11%', 'num', unit],
        ['Thickness', '12%', 'num', unit],
        ['Material', '10%'],
        ['Semi-diameter', '15%', 'num', unit],
        ['Conic', '8%', 'num'],
        ['Stop', '58px', 'centre'],
      ],
      items: surfaces,
      cells(s) {
        const object = s.index === 0,
          image = s.index === last;
        return [
          textInput(s.comment ?? '', v => set(s, {comment: v}, 'comment'), {
            key: `${s.id}:comment`,
            title: s.comment,
          }),
          object || image
            ? h('span', {class: 'type-name', title: s.type}, typeName(s.type))
            : selectInput(Object.entries(surfaceTypes), s.type, v => set(s, {type: v}, 'surface type'), {
                'data-key': `${s.id}:type`,
                title: s.type,
              }),
          numberInput(
            s.radius === 0 ? 'Infinity' : s.radius,
            v => set(s, {radius: v === 'Infinity' ? 0 : v}, 'radius'),
            {infinity: true, title: 'Radius (∞ = flat)', key: `${s.id}:radius`},
          ),
          image
            ? null
            : numberInput(s.thickness, v => set(s, {thickness: v}, 'thickness'), {
                infinity: object,
                key: `${s.id}:thickness`,
              }),
          image
            ? null
            : textInput(s.material ?? '', v => set(s, {material: v.trim().toUpperCase()}, 'material'), {
                placeholder: 'Air',
                key: `${s.id}:material`,
              }),
          numberInput(s.semiDiameter ?? 0, v => set(s, {semiDiameter: v}, 'semi-diameter'), {
            key: `${s.id}:semi`,
          }),
          numberInput(s.conic ?? 0, v => set(s, {conic: v}, 'conic'), {key: `${s.id}:conic`}),
          object || image
            ? null
            : h('input', {
                type: 'radio',
                name: 'stop',
                checked: s.stop,
                disabled: s.type === 'COORDBRK',
                title: 'Aperture stop',
                'data-key': `${s.id}:stop`,
                onChange: () => set(s, {stop: true}, 'stop'),
              }),
        ];
      },
    });
  },
};

const objectEditor = {
  id: 'objects',
  title: 'Objects',
  modes: ['NSC'],
  flush: true,
  on: ['design', 'select', 'editor-error'],
  update: updateSheet,
  render(body) {
    const objects = state.description.objects ?? [];
    const unit = lengthUnit();
    const set = (o, patch, label) => guard(edit([{target: 'object', id: o.id, ...patch}], label));
    const typeSelect = h(
      'select',
      {'aria-label': 'New object type'},
      Object.entries(objectTypes).map(([type, name]) =>
        h('option', {value: type}, `${name} (${type.slice(4)})`),
      ),
    );
    const lastId = objects.at(-1)?.id;
    const add = h(
      'button',
      {
        class: 'sheet-add',
        onClick: () =>
          guard(
            edit([{target: 'object', op: 'add', type: typeSelect.value}], 'add object').then(
              ({description}) => select({kind: 'object', id: description.objects.at(-1).id}),
            ),
          ),
      },
      icon('plus'),
      'Add object',
    );
    const remove = h(
      'button',
      {
        class: 'sheet-remove',
        disabled: objects.length < 2,
        title:
          objects.length < 2
            ? 'Keep at least one object.'
            : 'Only the last object can be removed to preserve object references.',
        onClick: () => {
          const removingSelection = state.selected?.id === lastId;
          guard(
            edit([{target: 'object', op: 'remove', id: lastId}], 'remove object').then(({description}) => {
              if (removingSelection) select({kind: 'object', id: description.objects.at(-1).id});
            }),
          );
        },
      },
      icon('trash'),
      `Remove last (${lastId ?? '—'})`,
    );
    sheet(body, {
      kind: 'object',
      title: 'Objects',
      toolbar: h('div', {class: 'toolbar sheet-toolbar'}, typeSelect, add, remove, keyHint()),
      columns: [
        ['Type', '15%'],
        ['Comment'],
        ['Ref', '6%', 'num'],
        ...['X', 'Y', 'Z', 'Tilt X', 'Tilt Y', 'Tilt Z'].map((label, k) => [
          label,
          '7.5%',
          'num',
          k < 3 ? unit : '°',
        ]),
        ['Material', '10%'],
      ],
      items: objects,
      cells(o) {
        return [
          h('span', {class: 'type-name', title: o.type}, typeName(o.type)),
          textInput(o.name ?? '', v => set(o, {comment: v}, 'comment'), {
            key: `${o.id}:comment`,
            title: o.name,
          }),
          numberInput(o.reference, v => set(o, {reference: Math.round(v)}, 'reference'), {
            key: `${o.id}:ref`,
          }),
          ...o.position.map((value, k) =>
            numberInput(
              value,
              v => guard(edit(before => positionEdit(before, o.id, k, v), `object ${o.id} position`)),
              {key: `${o.id}:p${k}`},
            ),
          ),
          textInput(o.material ?? '', v => set(o, {material: v.trim().toUpperCase()}, 'material'), {
            key: `${o.id}:material`,
          }),
        ];
      },
    });
  },
};

function systemNumber(label, value, commit) {
  const input = numberInput(value, commit, {key: `system:${label}`});
  input.setAttribute('aria-label', label);
  return input;
}

function removeButton(label, action) {
  return h(
    'button',
    {class: 'ghost sheet-remove', title: 'Remove', 'aria-label': label, onClick: action},
    icon('trash', 14),
  );
}

const system = {
  id: 'system',
  title: 'System',
  on: ['design', 'editor-error'],
  render(body) {
    const d = state.description,
      seq = mode() === 'SEQ';
    // Wavelengths, fields and aperture are replaced as whole records, so
    // each change must include any queued edits to the other cells.
    const sys = makePatch => guard(edit(before => [{target: 'system', ...makePatch(before)}], 'system'));
    const setWave = (i, patch) =>
      sys(({wavelengths}) => ({
        wavelengths: wavelengths.map((x, k) => (k === i ? {...x, ...patch} : x)),
      }));
    const waves = d.wavelengths;
    const root = h('div', {class: 'system-editor'});
    const removeWave = i => {
      sys(({wavelengths, primary}) => withoutWavelength(wavelengths, primary, i).patch).then(handle => {
        if (!handle || handle.before.primary !== i) return;
        const now = fmt(handle.description.wavelengths[0].value);
        const message = `The primary wavelength was removed. ${now} µm is now the primary.`;
        log(message, 'warn');
        toast(message);
      });
    };
    put(body, root);
    put(
      root,
      h(
        'section',
        {},
        h('h3', {}, 'Wavelengths', h('span', {class: 'column-unit'}, 'µm')),
        h(
          'table',
          {class: 'grid', 'aria-label': 'Wavelengths', onKeydown: moveBetweenRows},
          h(
            'thead',
            {},
            h(
              'tr',
              {},
              h('th', {class: 'idx'}, '#'),
              h('th', {class: 'num'}, 'Wavelength'),
              h('th', {class: 'num'}, 'Weight'),
              seq ? h('th', {class: 'centre'}, 'Primary') : null,
              seq ? h('th', {class: 'remove-column'}, h('span', {}, 'Remove wavelength')) : null,
            ),
          ),
          h(
            'tbody',
            {},
            waves.map((w, i) =>
              h(
                'tr',
                {},
                h(
                  'td',
                  {class: 'idx'},
                  h('span', {class: 'wave-chip', style: `background:${waveColour(w.value)}`}),
                  i + 1,
                ),
                h(
                  'td',
                  {},
                  systemNumber(`Wavelength ${i + 1} (µm)`, w.value, v => setWave(i, {value: v})),
                ),
                h(
                  'td',
                  {},
                  systemNumber(`Wavelength ${i + 1}, weight`, w.weight, v => setWave(i, {weight: v})),
                ),
                seq
                  ? h(
                      'td',
                      {class: 'centre'},
                      h('input', {
                        type: 'radio',
                        name: 'primary',
                        checked: d.primary === i,
                        'aria-label': `Use wavelength ${i + 1} as primary`,
                        'data-key': `wave:${i}:primary`,
                        onChange: () => sys(() => ({primary: i})),
                      }),
                    )
                  : null,
                seq
                  ? h(
                      'td',
                      {class: 'centre'},
                      waves.length > 1
                        ? removeButton(`Remove wavelength ${i + 1}`, () => removeWave(i))
                        : null,
                    )
                  : null,
              ),
            ),
          ),
        ),
        h(
          'button',
          {
            class: 'sheet-add',
            disabled: waves.length >= 24,
            onClick: () =>
              sys(({wavelengths}) => ({
                wavelengths: [...wavelengths, {value: wavelengths.at(-1)?.value ?? 0.5876, weight: 1}],
              })),
          },
          icon('plus', 15),
          'Add wavelength',
        ),
        !seq
          ? h(
              'p',
              {class: 'note'},
              'Sources reference wavelengths by number, so existing wavelengths stay in the list.',
            )
          : null,
      ),
    );
    if (!seq) {
      put(
        root,
        h(
          'section',
          {},
          h('h3', {}, 'Design units'),
          h('div', {}, `Length in ${lengthUnit()}`),
          h('div', {}, 'Tilt in degrees'),
          h('div', {}, 'Power in watts'),
        ),
      );
      return;
    }
    const fields = d.fields;
    const fieldUnits = d.fieldType === 0 ? '°' : lengthUnit();
    const apertureLabel = d.aperture.type === 'EPD' ? `Value (${lengthUnit()})` : 'Value';
    put(
      root,
      h(
        'section',
        {},
        h('h3', {}, 'Aperture'),
        h(
          'label',
          {},
          'Type',
          selectInput(
            [
              ['EPD', 'Entrance pupil diameter'],
              ['imageFNO', 'Image space F/#'],
              ['paraxialImageFNO', 'Paraxial working F/#'],
              ['objectNA', 'Object space NA'],
            ],
            d.aperture.type,
            v => sys(({aperture}) => ({aperture: {type: v, value: aperture.value}})),
            {'data-key': 'aperture:type'},
          ),
        ),
        h(
          'label',
          {},
          apertureLabel,
          systemNumber(`Aperture ${apertureLabel}`, d.aperture.value, v =>
            sys(({aperture}) => ({aperture: {type: aperture.type, value: v}})),
          ),
        ),
        h(
          'label',
          {},
          'Ray aiming',
          selectInput(
            [
              ['paraxial', 'Paraxial'],
              ['robust', 'Robust (real)'],
            ],
            d.aiming ?? 'paraxial',
            v => sys(() => ({aiming: v})),
            {'data-key': 'aperture:aiming'},
          ),
        ),
      ),
      h(
        'section',
        {},
        h('h3', {}, 'Fields', h('span', {class: 'column-unit'}, fieldUnits)),
        h(
          'label',
          {},
          'Field type',
          selectInput(
            [
              [0, 'Angle (degrees)'],
              [1, 'Object height'],
            ],
            d.fieldType,
            v => sys(() => ({fieldType: Number(v)})),
            {'data-key': 'field:type'},
          ),
        ),
        h(
          'table',
          {class: 'grid', 'aria-label': 'Fields', onKeydown: moveBetweenRows},
          h(
            'thead',
            {},
            h(
              'tr',
              {},
              h('th', {class: 'idx'}, '#'),
              ['X', 'Y', 'Weight'].map(k => h('th', {class: 'num'}, k)),
              h('th', {class: 'remove-column'}, h('span', {}, 'Remove field')),
            ),
          ),
          h(
            'tbody',
            {},
            fields.map((f, i) =>
              h(
                'tr',
                {},
                h('td', {class: 'idx'}, i),
                ['x', 'y', 'weight'].map(k =>
                  h(
                    'td',
                    {},
                    systemNumber(`Field ${i}, ${k}${k === 'weight' ? '' : ` (${fieldUnits})`}`, f[k], v =>
                      sys(({fields}) => ({fields: fields.map((x, j) => (j === i ? {...x, [k]: v} : x))})),
                    ),
                  ),
                ),
                h(
                  'td',
                  {class: 'centre'},
                  fields.length > 1
                    ? removeButton(`Remove field ${i}`, () =>
                        sys(({fields}) => ({fields: fields.filter((_, j) => j !== i)})),
                      )
                    : null,
                ),
              ),
            ),
          ),
        ),
        h(
          'button',
          {
            class: 'sheet-add',
            disabled: fields.length >= 25,
            onClick: () =>
              sys(({fields}) => ({fields: [...fields, {x: 0, y: (fields.at(-1)?.y ?? 0) + 1, weight: 1}]})),
          },
          icon('plus', 15),
          'Add field',
        ),
      ),
    );
  },
};

const sources = {
  id: 'sources',
  title: 'Sources',
  modes: ['NSC'],
  flush: true,
  on: ['design', 'select', 'editor-error'],
  update: updateSheet,
  render(body) {
    const list = (state.description.objects ?? []).filter(o => o.type === 'NSC_SR2A');
    if (!list.length) {
      put(body, h('div', {class: 'empty'}, 'No sources. Add a Source two angle object or a fibre emitter.'));
      return;
    }
    sheet(body, {
      kind: 'object',
      variant: 'sources',
      title: 'Sources',
      toolbar: h(
        'div',
        {class: 'toolbar sheet-toolbar'},
        icon('info'),
        'These settings are saved with the design. Use Trace to override ray counts for a single run.',
      ),
      columns: [
        ['Comment'],
        ['Layout rays', '16%', 'num'],
        ['Analysis rays', '17%', 'num'],
        ['Power', '16%', 'num', 'W'],
        ['Wavelength #', '17%', 'num'],
      ],
      items: list,
      cells(o) {
        return [
          h('span', {class: 'type-name', title: o.name}, o.name ?? ''),
          ...['Layout rays', 'Analysis rays', 'Power (W)', 'Wavelength index'].map(name =>
            numberInput(
              o.parameters.find(p => p.name === name)?.value ?? 0,
              v => guard(edit([{target: 'object', id: o.id, parameters: {[name]: v}}], name)),
              {key: `${o.id}:${name}`},
            ),
          ),
        ];
      },
    });
  },
};

export const editorPanels = [lensData, objectEditor, system, sources];
