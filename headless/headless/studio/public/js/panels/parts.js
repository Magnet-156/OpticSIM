// Bottom dock: catalogue parts (search the vendor stock library or open a
// vendor .zmx, extract the part, insert it into a sequential design or place it
// with an optional mount in a non-sequential one) and fibre bundles.
import {state, call, edit, change, release, emit, mode, setDesign, select} from '../store.js';
import {h, put, fmt, table, kv, numberInput, selectInput, toast, pickFile, readText} from '../ui.js';
import {icon} from '../icons.js';

const form = {directory: '', efl: ['', ''], diameter: ['', ''], type: '', text: ''};
let search = null,
  part = null,
  busy = false;
const rerender = () => emit('result');
const guard = async fn => {
  busy = true;
  rerender();
  try {
    await fn();
  } catch (error) {
    toast(`${error.message}${error.hint ? ` — ${error.hint}` : ''}`, true);
  } finally {
    busy = false;
    rerender();
  }
};
/** A [min, max] filter from two boxes. An empty box leaves that end open (the library wants two
 * finite numbers, so the open end is the largest one); two empty boxes are no filter. */
export function range(pair, name) {
  const [min, max] = pair.map(v => String(v).trim());
  for (const text of [min, max])
    if (text !== '' && !Number.isFinite(Number(text))) throw new Error(`${name}: "${text}" is not a number.`);
  if (min === '' && max === '') return undefined;
  return [min === '' ? -Number.MAX_VALUE : Number(min), max === '' ? Number.MAX_VALUE : Number(max)];
}
/** The library request of the search form. */
export function libraryRequest(form) {
  const efl = range(form.efl, 'EFL'),
    diameter = range(form.diameter, 'Diameter');
  return {
    ...(form.directory ? {directory: form.directory} : {}),
    ...(efl ? {efl} : {}),
    ...(diameter ? {diameter} : {}),
    ...(form.type ? {type: form.type} : {}),
    ...(form.text ? {text: form.text} : {}),
    limit: 40,
  };
}
const WHY = {
  'glass-missing': 'glass not found',
  'blocked': 'records or glass data the engine does not model',
  'trace-failed': 'could not be traced',
  'unreadable': 'could not be read',
};
/** The parts a search did not consider and why (the reply's unavailable block). */
function unavailableParts(unavailable) {
  if (!unavailable?.count) return null;
  return h(
    'div',
    {class: 'card', style: 'margin-top:8px'},
    h(
      'h3',
      {class: 'warn'},
      `${unavailable.count} ${unavailable.count === 1 ? 'part' : 'parts'} not considered`,
    ),
    table(
      ['Reason', 'Parts'],
      Object.entries(unavailable.byStatus ?? {}).map(([status, parts]) => [
        WHY[status] ?? status,
        parts.join(', '),
      ]),
    ),
    unavailable.missingGlasses?.length
      ? h('div', {}, `Missing glasses: ${unavailable.missingGlasses.join(', ')}`)
      : null,
    h('div', {class: 'note'}, unavailable.note ?? ''),
  );
}
/** The anchor of a part just placed: the first object the edit added. */
export const placedAnchor = (before, after) => {
  const known = new Set((before?.objects ?? []).map(o => o.id));
  return after.objects.find(o => !known.has(o.id))?.id;
};
/** Take an extracted part; the handle of the one it replaces goes back to the server. */
function usePart(next) {
  const replaced = part?.component?.designId;
  part = next;
  release([replaced]);
}
const input = (obj, key, width = '70px', idx) =>
  h('input', {
    value: idx === undefined ? obj[key] : obj[key][idx],
    ...(idx === undefined
      ? {}
      : {
          placeholder: idx ? 'Max' : 'Min',
          'aria-label': (idx ? 'Maximum ' : 'Minimum ') + (key === 'efl' ? 'EFL mm' : 'diameter mm'),
        }),
    style: `width:${width}`,
    onChange: e => {
      if (idx === undefined) obj[key] = e.target.value;
      else obj[key][idx] = e.target.value;
    },
  });

async function extract(entry) {
  const r = await call(
    'component',
    {file: `${search.directory}/${entry.file}`, ...(entry.part ? {part: entry.part} : {})},
    `extract ${entry.part ?? entry.file}`,
  );
  usePart({...r, label: entry.part ?? entry.name ?? entry.file});
}
async function openVendorFile() {
  const file = await pickFile('.zmx,.ZMX');
  if (!file) return;
  const r = await call(
    'component',
    {text: await readText(file), filename: file.name},
    `extract ${file.name}`,
  );
  usePart({...r, label: file.name});
}

const place = {
  position: [0, 0, 0, 0, 0, 0],
  flip: false,
  coating: '',
  clearRadius: '',
  mount: {outerDiameter: '', bore: '', length: '', offset: ''},
  before: '',
  gapBefore: 1,
  gapAfter: 10,
};

function placementForm() {
  if (!part) return null;
  const seq = mode() === 'SEQ',
    p = part.properties ?? {};
  const head = h(
    'div',
    {class: 'card'},
    h('h3', {}, `Part: ${part.label}`),
    kv([
      ['EFL', `${fmt(p.efl)} mm`],
      ['BFL', `${fmt(p.bfl)} mm`],
      ['Elements', (part.elements ?? []).map(e => e.type).join(', ')],
      ['Catalogue check', p.catalogueCheck ? (p.catalogueCheck.agrees ? 'agrees' : 'DISAGREES') : '—'],
      ['Vendor records dropped', part.audit?.dropped?.length ?? 0],
    ]),
  );
  if (seq) {
    const surfaces = state.description.surfaces.slice(1).map(s => [s.id, s.id]);
    if (!surfaces.some(([id]) => id === place.before)) place.before = '';
    return [
      head,
      h(
        'div',
        {class: 'row'},
        h(
          'label',
          {},
          'Insert before',
          selectInput(surfaces, place.before || surfaces.at(-1)[0], v => {
            place.before = v;
          }),
        ),
        h(
          'label',
          {},
          'Gap before',
          numberInput(
            place.gapBefore,
            v => {
              place.gapBefore = v;
            },
            {width: '60px'},
          ),
        ),
        h(
          'label',
          {},
          'Gap after',
          numberInput(
            place.gapAfter,
            v => {
              place.gapAfter = v;
            },
            {width: '60px'},
          ),
        ),
        h(
          'label',
          {},
          h('input', {
            type: 'checkbox',
            checked: place.flip,
            onChange: e => {
              place.flip = e.target.checked;
            },
          }),
          'Flip',
        ),
        h(
          'button',
          {
            class: 'primary',
            disabled: busy,
            onClick: () =>
              guard(() =>
                // After any edit still on its way, like an edit.
                change(async () => {
                  const r = await call(
                    'insert',
                    {
                      designId: state.designId,
                      componentId: part.component.designId,
                      before: place.before || state.description.surfaces.at(-1).id,
                      gapBefore: place.gapBefore,
                      gapAfter: place.gapAfter,
                      flip: place.flip,
                    },
                    'insert part',
                  );
                  setDesign(r.design);
                }),
              ),
          },
          'Insert',
        ),
      ),
    ];
  }
  const m = place.mount;
  return [
    head,
    h(
      'div',
      {class: 'row'},
      h('span', {class: 'muted'}, 'Anchor position'),
      ['X', 'Y', 'Z', 'Tilt X', 'Tilt Y', 'Tilt Z'].map((label, k) =>
        h(
          'label',
          {},
          label,
          numberInput(
            place.position[k],
            v => {
              place.position[k] = v;
            },
            {width: '60px'},
          ),
        ),
      ),
      h(
        'label',
        {},
        h('input', {
          type: 'checkbox',
          checked: place.flip,
          onChange: e => {
            place.flip = e.target.checked;
          },
        }),
        'Flip',
      ),
    ),
    h(
      'div',
      {class: 'row'},
      h('label', {}, 'Coating on air–glass faces', input(place, 'coating', '80px')),
      h('label', {}, 'Clear radius cap', input(place, 'clearRadius', '60px')),
    ),
    h(
      'div',
      {class: 'row'},
      h('span', {class: 'muted'}, 'Mount (mm, optional)'),
      [
        ['outerDiameter', 'Outer Ø'],
        ['bore', 'Bore'],
        ['length', 'Length'],
        ['offset', 'Offset'],
      ].map(([k, label]) => h('label', {}, label, input(m, k, '60px'))),
      h(
        'button',
        {
          class: 'primary',
          disabled: busy,
          onClick: () =>
            guard(async () => {
              const mountGiven = ['outerDiameter', 'bore', 'length'].every(k => String(m[k]).trim() !== '');
              const handle = await edit(
                [
                  {
                    target: 'component',
                    op: 'add',
                    componentId: part.component.designId,
                    position: place.position.map(Number),
                    flip: place.flip,
                    ...(place.coating ? {coating: place.coating.toUpperCase()} : {}),
                    ...(place.clearRadius !== '' ? {clearRadius: Number(place.clearRadius)} : {}),
                    ...(mountGiven
                      ? {
                          mount: {
                            outerDiameter: Number(m.outerDiameter),
                            bore: Number(m.bore),
                            length: Number(m.length),
                            offset: Number(m.offset || 0),
                          },
                        }
                      : {}),
                  },
                ],
                'place part',
              );
              const anchor = placedAnchor(handle.before, handle.description);
              if (anchor !== undefined) select({kind: 'object', id: anchor});
            }),
        },
        'Place part',
      ),
    ),
  ];
}

const partsPanel = {
  id: 'parts',
  title: 'Parts',
  on: ['design', 'result'],
  render(body) {
    put(
      body,
      h(
        'div',
        {class: 'row library-location'},
        h(
          'label',
          {},
          'Folder',
          h('input', {
            value: form.directory,
            placeholder: 'Local path or default stock catalogue',
            title: 'Leave blank to search the stock catalogue under OWB_CATALOG_DIR.',
            onChange: e => {
              form.directory = e.target.value;
            },
          }),
        ),
        h(
          'button',
          {
            class: 'primary',
            disabled: busy,
            onClick: () =>
              guard(async () => {
                search = await call('library', libraryRequest(form), 'library search');
              }),
          },
          icon('search', 15),
          busy ? 'Working…' : 'Search',
        ),
        h(
          'button',
          {disabled: busy, onClick: () => guard(openVendorFile)},
          icon('folder', 15),
          'Open vendor .zmx…',
        ),
      ),
      h(
        'div',
        {class: 'row library-filters'},
        h('label', {}, 'EFL mm', input(form, 'efl', '64px', 0), '–', input(form, 'efl', '64px', 1)),
        h('label', {}, 'Ø mm', input(form, 'diameter', '64px', 0), '–', input(form, 'diameter', '64px', 1)),
        h('label', {}, 'Type', input(form, 'type', '108px')),
        h('label', {}, 'Text', input(form, 'text', '150px')),
      ),
      !search && !part
        ? h(
            'p',
            {class: 'note'},
            'Search a local catalogue by focal length, diameter or description, or open a single .zmx file. Leave filters blank to include all parts.',
          )
        : null,
    );
    if (search)
      put(
        body,
        h(
          'div',
          {class: 'note'},
          `${search.matches ?? search.entries.length} matches in ${search.directory}`,
        ),
        h(
          'div',
          {style: 'max-height:220px;overflow:auto'},
          table(
            ['Part', 'Type', 'EFL mm', 'Ø mm', 'Length mm', 'Glasses', 'Status', ''],
            search.entries.map(e => [
              e.part ?? e.name,
              e.type,
              e.efl,
              e.diameterMm,
              e.lengthMm,
              (e.glasses ?? []).join(' / '),
              e.status,
              h(
                'button',
                {disabled: busy || e.status !== 'ok', onClick: () => guard(() => extract(e))},
                'Use',
              ),
            ]),
          ),
        ),
        unavailableParts(search.unavailable),
      );
    const placement = placementForm();
    if (placement) put(body, h('div', {style: 'margin-top:10px'}, placement));
  },
};

const fibre = {
  name: 'fibre',
  layout: 'round',
  count: 1,
  pitchUm: 250,
  role: 'collector',
  diameterUm: 200,
  na: 0.39,
  coreIndex: 1.457,
  powerW: 1,
  rays: 10000,
  wavelength: 1,
  position: [0, 0, 0, 180, 0, 0],
};
const fibresPanel = {
  id: 'fibres',
  title: 'Fibres',
  modes: ['NSC'],
  on: ['design', 'result'],
  render(body) {
    const list = state.description.fibers ?? [];
    if (list.length)
      put(
        body,
        h('h3', {}, 'Fibre bundles'),
        table(
          ['Anchor', 'Name', 'Layout', 'Cores', 'Roles', ''],
          list.map(f => [
            f.anchor,
            f.name,
            f.layout,
            f.cores.length,
            [...new Set(f.cores.map(c => c.role))].join(', '),
            h('button', {onClick: () => select({kind: 'object', id: f.anchor})}, 'Select'),
          ]),
        ),
      );
    const num = (key, width = '70px') =>
      numberInput(
        fibre[key],
        v => {
          fibre[key] = v;
        },
        {width},
      );
    put(
      body,
      h('h3', {}, 'Add a fibre bundle'),
      h(
        'div',
        {class: 'note'},
        "The end face looks along the anchor's +z: a fibre receiving light that travels in +z needs Tilt X = 180.",
      ),
      h(
        'div',
        {class: 'row'},
        h(
          'label',
          {},
          'Name',
          h('input', {
            value: fibre.name,
            style: 'width:90px',
            onChange: e => {
              fibre.name = e.target.value;
            },
          }),
        ),
        h(
          'label',
          {},
          'Layout',
          selectInput(['round', 'hexagonal', 'line', 'rectangle', 'ring'], fibre.layout, v => {
            fibre.layout = v;
          }),
        ),
        h('label', {}, 'Cores', num('count', '50px')),
        h('label', {}, 'Pitch µm', num('pitchUm')),
        h(
          'label',
          {},
          'Role',
          selectInput(['collector', 'emitter'], fibre.role, v => {
            fibre.role = v;
            rerender();
          }),
        ),
      ),
      h(
        'div',
        {class: 'row'},
        h('label', {}, 'Core Ø µm', num('diameterUm')),
        h('label', {}, 'NA', num('na', '55px')),
        h('label', {}, 'Core index', num('coreIndex', '60px')),
        fibre.role === 'emitter'
          ? [
              h('label', {}, 'Power W', num('powerW', '60px')),
              h('label', {}, 'Rays', num('rays')),
              h('label', {}, 'Wavelength #', num('wavelength', '45px')),
            ]
          : null,
      ),
      h(
        'div',
        {class: 'row'},
        h('span', {class: 'muted'}, 'Anchor'),
        ['X', 'Y', 'Z', 'Tilt X', 'Tilt Y', 'Tilt Z'].map((label, k) =>
          h(
            'label',
            {},
            label,
            numberInput(
              fibre.position[k],
              v => {
                fibre.position[k] = v;
              },
              {width: '60px'},
            ),
          ),
        ),
        h(
          'button',
          {
            class: 'primary',
            disabled: busy,
            onClick: () =>
              guard(async () => {
                const core = {
                  role: fibre.role,
                  diameterUm: fibre.diameterUm,
                  coreIndex: fibre.coreIndex,
                  na: fibre.na,
                  ...(fibre.role === 'emitter'
                    ? {
                        powerW: fibre.powerW,
                        rays: Math.round(fibre.rays),
                        wavelength: Math.round(fibre.wavelength),
                      }
                    : {}),
                };
                const handle = await edit(
                  [
                    {
                      target: 'fiber',
                      op: 'add',
                      name: fibre.name,
                      layout: fibre.layout,
                      count: Math.round(fibre.count),
                      ...(fibre.count > 1 ? {pitchUm: fibre.pitchUm} : {}),
                      core,
                      angular: 'uniform-radiance',
                      detectorPixels: 16,
                      position: fibre.position,
                    },
                  ],
                  'add fibre bundle',
                );
                const added = handle.description.fibers?.at(-1);
                if (added) select({kind: 'object', id: added.anchor});
              }),
          },
          'Add fibre bundle',
        ),
      ),
    );
  },
};

export const partsPanels = [partsPanel, fibresPanel];
