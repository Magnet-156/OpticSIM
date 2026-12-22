// A compact optical inventory. The grid, layout and Inspector share the same selection.
import {state, mode, select} from '../store.js';
import {h, fmt} from '../ui.js';
import {icon} from '../icons.js';
import {typeName, lengthUnit, surfaceName} from './editor.js';

function entries() {
  const d = state.description;
  if (!d) return [];
  if (mode() === 'NSC')
    return d.objects.map(o => ({
      id: o.id,
      kind: 'object',
      symbol: o.type.startsWith('NSC_SR')
        ? 'source'
        : o.type.startsWith('NSC_DET')
          ? 'image'
          : o.type.endsWith('LEN')
            ? 'lens'
            : 'object',
      label: o.name || typeName(o.type),
      detail: ['Object ' + o.id, o.material || typeName(o.type)].join(' · '),
    }));
  return d.surfaces.map((s, i, all) => {
    const end = i === 0 || i === all.length - 1;
    return {
      id: s.id,
      kind: 'surface',
      stop: s.stop,
      symbol: !i ? 'source' : end ? 'image' : 'surface',
      reverse: s.radius < 0,
      label: s.comment || surfaceName(s),
      detail: [
        end ? (i === 0 ? 'Object plane' : 'Image plane') : s.comment ? surfaceName(s) : typeName(s.type),
        !end && (s.material === 'AIR' ? 'Air' : s.material),
      ]
        .filter(Boolean)
        .join(' · '),
    };
  });
}

// Select the first working surface or lens for a newly opened design. Keep the
// user's selection during edits and never silently reselect after deselection.
export function initialSelection() {
  const d = state.description;
  if (mode() === 'SEQ') {
    const s = d.surfaces[1] ?? d.surfaces[0];
    return s ? {kind: 'surface', id: s.id} : null;
  }
  const o = d.objects.find(obj => obj.type.endsWith('LEN')) ?? d.objects[0];
  return o ? {kind: 'object', id: o.id} : null;
}

export function elementActions(inspect) {
  return entries().map(({kind, id, label, detail, symbol}) => ({
    label: label + ' — ' + detail,
    group: 'Elements',
    symbol,
    keywords: String(id),
    run: () => {
      select({kind, id});
      inspect();
    },
  }));
}

function summary(openSystem) {
  const d = state.description;
  const primary = d.wavelengths?.[d.primary]?.value;
  const facts =
    mode() === 'NSC'
      ? [
          ['Objects', d.objects.length],
          ['Mounts', d.mounts?.length ?? 0],
          d.raman && ['Raman sample', d.raman.name],
        ]
      : [
          d.aperture && [
            d.aperture.type,
            fmt(d.aperture.value) + (d.aperture.type === 'EPD' ? ' ' + lengthUnit() : ''),
          ],
          ['Fields', d.fields?.length ?? 0],
        ];
  facts.push(['Wavelengths', d.wavelengths?.length ?? 0]);
  if (Number.isFinite(primary)) facts.push(['Primary λ', fmt(primary * 1000, 5) + ' nm']);
  return h(
    'div',
    {class: 'system-summary'},
    h(
      'button',
      {class: 'ghost settings-link', onClick: openSystem},
      icon('settings'),
      'System settings',
      icon('chevronRight', 15),
    ),
    h(
      'dl',
      {},
      facts.filter(Boolean).map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]),
    ),
  );
}

function syncSelection(body, reveal) {
  const list = body.querySelector('.element-list');
  const previous = list.querySelector('[aria-pressed="true"]');
  const active =
    state.selected && list.querySelector('[data-id="' + CSS.escape(String(state.selected.id)) + '"]');
  if (previous === active) return;
  previous?.setAttribute('aria-pressed', 'false');
  active?.setAttribute('aria-pressed', 'true');
  if (active && reveal) active.scrollIntoView({block: 'nearest'});
}

export function navigatorPanel({openSystem, inspect}) {
  return {
    id: 'elements',
    title: 'Optical system',
    on: ['design', 'select'],
    flush: true,
    update(body, kind) {
      if (kind !== 'select') return false;
      syncSelection(body, true);
      return true;
    },
    render(body) {
      const items = entries();
      const list = h(
        'div',
        {
          class: 'element-list',
          'data-scroll': 'elements',
          role: 'group',
          'aria-label': mode() === 'SEQ' ? 'Surfaces' : 'Objects',
          onKeydown: e => {
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
            e.preventDefault();
            const next =
              e.key === 'Home'
                ? list.firstElementChild
                : e.key === 'End'
                  ? list.lastElementChild
                  : e.key === 'ArrowDown'
                    ? e.target.nextElementSibling
                    : e.target.previousElementSibling;
            next?.focus();
          },
        },
        items.map(({id, kind, symbol, label, detail, reverse, stop}) =>
          h(
            'button',
            {
              class: 'element-row',
              'data-key': 'element-' + id,
              'data-id': id,
              'aria-pressed': 'false',
              title: label + ' · ' + detail,
              onClick: () => {
                select({kind, id});
                inspect();
              },
            },
            h('span', {class: 'element-glyph' + (reverse ? ' reverse' : '')}, icon(symbol, 20)),
            h('span', {class: 'element-copy'}, h('span', {}, label), h('small', {}, detail)),
            stop ? h('span', {class: 'stop-badge', title: 'Aperture stop'}, 'Stop') : null,
          ),
        ),
      );
      body.append(list, summary(openSystem));
      syncSelection(body, false);
    },
  };
}
