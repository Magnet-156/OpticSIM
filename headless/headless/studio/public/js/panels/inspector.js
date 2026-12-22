// Selection inspector. Geometry is in design units; mount dimensions are always mm.
import {state, edit, mode, emit} from '../store.js';
import {h, put, fmt, numberInput, textInput, toast} from '../ui.js';
import {icon} from '../icons.js';
import {isLiveConnected, requestLiveFrame} from '../live-client.js';
import {lengthUnit, typeName, surfaceName, positionEdit} from './editor.js';

const guard = p =>
  p.catch(error => {
    emit('inspector-error');
    toast(`${error.message}${error.hint ? ` — ${error.hint}` : ''}`, true);
  });
const round4 = v => Math.round(v * 1e4) / 1e4;
const key = name => `inspector:${state.selected.kind}:${state.selected.id}:${name}`;
const group = (name, ...children) =>
  h('section', {class: 'prop-group'}, name ? h('h4', {}, name) : null, children);

function heading(symbol, name, type, id, stop) {
  const subtitle = id ? `${typeName(type)} · ${id}` : typeName(type);
  return h(
    'div',
    {class: 'prop-heading'},
    h('span', {class: 'prop-icon'}, icon(symbol, 21)),
    h('div', {class: 'prop-name'}, h('h3', {}, name), h('span', {title: `${subtitle} (${type})`}, subtitle)),
    stop ? h('span', {class: 'stop-badge', title: 'Aperture stop'}, icon('aperture', 14), 'Stop') : null,
  );
}

// Keep the unit beside its value even when an imported design uses inches.
// data-key restores focus after committing with Tab or a slider arrow key.
function field(label, input, unit = '', wide = false) {
  input.setAttribute('data-key', key(label));
  return h(
    'label',
    {class: `prop-field${wide ? ' wide' : ''}`},
    h('span', {}, label),
    h('span', {class: `prop-value${unit ? ' has-unit' : ''}`}, input, unit ? h('span', {}, unit) : null),
  );
}

/** Stream ephemeral previews on input and commit ONE undo step on release. */
function liveSliderField({
  label,
  unit,
  value,
  min,
  max,
  step,
  infinity = false,
  sliderKey,
  makeEdits,
  onCommitNumber,
}) {
  const numInput = numberInput(value, onCommitNumber, {infinity});
  const numeric = field(label, numInput, unit);
  if (!Number.isFinite(value)) return numeric;

  const designId = state.designId;
  const slider = h('input', {
    type: 'range',
    min,
    max,
    step,
    value,
    title: `Drag to preview ${label.toLowerCase()} changes`,
    'aria-label': `${label} slider (${unit})`,
    'data-live-slider': sliderKey,
    'data-key': key(`slider:${sliderKey}`),
  });
  const sync = () => {
    const v = round4(Number(slider.value));
    slider.setAttribute('aria-valuetext', `${v} ${unit}`);
    slider.style.setProperty?.('--progress', `${100 * ((v - min) / (max - min))}%`);
    return v;
  };
  sync();
  slider.addEventListener('input', () => {
    const v = sync();
    numInput.value = fmt(v, 10);
    if (isLiveConnected()) requestLiveFrame({designId, edits: makeEdits(v), commit: false});
  });
  slider.addEventListener('change', async () => {
    const v = sync();
    numInput.value = fmt(v, 10);
    const reply = await requestLiveFrame({designId, edits: before => makeEdits(v, before), commit: true});
    if (reply.ok || reply.skipped || state.designId !== designId) return;
    slider.value = value;
    sync();
    numInput.value = fmt(value, 10);
    toast(reply.error?.message ?? `Could not change ${label.toLowerCase()}.`, true);
    // Replace any earlier successful preview with the last accepted geometry.
    requestLiveFrame();
  });
  return h('div', {class: 'slider-field'}, numeric, slider);
}

const COATABLE = {
  NSC_CYLENS: [0, 1, 2],
  NSC_SLEN: [0, 1, 2],
  NSC_EVAS: [0, 1, 2],
  NSC_CBLK: [0, 1, 2],
  NSC_RBLK: [0, 1, 2],
  NSC_GRIN9: [0, 1, 2],
  NSC_SPHE: [0],
  NSC_ELLI: [0],
};
const FACE = ['sides', 'front', 'back'];
/** A sphere or an ellipsoid has one face, its surface. */
const faceName = (faces, f) => (faces.length === 1 ? 'surface' : (FACE[f] ?? ''));

/** The edits of "New coating by value": define the coating and put it on the object's optical
 * faces: front and back of a lens or block, the one face of a sphere or ellipsoid. A coating
 * needs a number for its reflectance; an empty box is not a reflectance of 0. */
export function coatingByValue(object, nameText, reflectanceText) {
  const name = nameText.trim().toUpperCase(),
    text = reflectanceText.trim(),
    reflectance = Number(text);
  if (text === '' || !Number.isFinite(reflectance))
    return {error: 'Give the reflectance R of the new coating as a number from 0 to 1, for example 0.005.'};
  const faces = COATABLE[object.type] ?? [],
    optical = faces.length > 1 ? faces.filter(f => f > 0) : faces;
  return {
    edits: [
      {target: 'coating', op: 'add', name, reflectance},
      ...optical.map(f => ({target: 'object', id: object.id, coatings: {[f]: name}})),
    ],
  };
}

function surfaceInspector(body, s) {
  const set = (patch, label) => guard(edit([{target: 'surface', id: s.id, ...patch}], label));
  const unit = lengthUnit();
  const r = s.radius;
  const t = s.thickness;
  const setRadius = v => set({radius: v === 'Infinity' ? 0 : v}, 'radius');
  const setThickness = v => set({thickness: v}, 'thickness');
  const radius =
    s.index === 0 || !r
      ? field(
          'Radius',
          numberInput(r || 'Infinity', setRadius, {infinity: true, title: 'Enter ∞ for a flat surface'}),
          unit,
        )
      : liveSliderField({
          label: 'Radius',
          unit,
          value: r,
          min: r > 0 ? Math.min(r, Math.max(5, round4(r * 0.4))) : round4(Math.min(r * 2.2, r - 50)),
          max: r > 0 ? round4(Math.max(r * 2.2, r + 50)) : Math.max(r, Math.min(-5, round4(r * 0.4))),
          step: 0.1,
          infinity: true,
          sliderKey: 'radius',
          makeEdits: v => [{target: 'surface', id: s.id, radius: v}],
          onCommitNumber: setRadius,
        });
  const thickness =
    s.index === 0 || !Number.isFinite(t)
      ? field('Thickness', numberInput(t, setThickness, {infinity: s.index === 0}), unit)
      : liveSliderField({
          label: 'Thickness',
          unit,
          value: t,
          min: t < 0 ? round4(Math.min(t * 2, t - 30)) : Math.min(t, 0.1),
          max: t < 0 ? Math.max(t, -0.1) : round4(Math.max(t * 2, t + 30, 60)),
          step: 0.05,
          sliderKey: 'thickness',
          makeEdits: v => [{target: 'surface', id: s.id, thickness: v}],
          onCommitNumber: setThickness,
        });
  const name = surfaceName(s);
  put(
    body,
    heading(
      name === 'Object' ? 'source' : name === 'Image' ? 'image' : 'surface',
      name,
      s.type,
      s.id,
      s.stop,
    ),
    group(
      null,
      field(
        'Comment',
        textInput(s.comment ?? '', v => set({comment: v}, 'comment')),
        '',
        true,
      ),
      field(
        'Material',
        textInput(s.material ?? '', v => set({material: v.trim().toUpperCase()}, 'material'), {
          placeholder: 'Air',
        }),
      ),
    ),
    group(
      'Geometry',
      radius,
      thickness,
      field(
        'Semi-diameter',
        numberInput(s.semiDiameter ?? 0, v => set({semiDiameter: v}, 'semi-diameter')),
        unit,
      ),
      field(
        'Conic',
        numberInput(s.conic ?? 0, v => set({conic: v}, 'conic')),
      ),
    ),
  );
  if (Array.isArray(s.params) && s.params.length && s.type !== 'STANDARD') {
    const label = i =>
      s.type === 'COORDBRK'
        ? (['Decenter X', 'Decenter Y', 'Tilt X', 'Tilt Y', 'Tilt Z', 'Order'][i] ?? `Parameter ${i + 1}`)
        : s.type === 'TOROIDAL'
          ? i === 0
            ? 'Radius of rotation (0 = cylinder)'
            : `Parameter ${i + 1} (y^${2 * i})`
          : s.type === 'BICONICX'
            ? (['X radius (0 = flat)', 'X conic'][i] ?? `Parameter ${i + 1}`)
            : s.type === 'PARAXIAL'
              ? (['Focal length', 'OPD mode'][i] ?? `Parameter ${i + 1}`)
              : s.type === 'IRREGULA'
                ? ([
                    'Decenter X',
                    'Decenter Y',
                    'Tilt about X (deg)',
                    'Tilt about Y (deg)',
                    'Spherical Zs',
                    'Astigmatism Za',
                    'Coma Zc',
                    'Angle (deg)',
                  ][i] ?? `Parameter ${i + 1}`)
                : `Parameter ${i + 1}${s.type === 'EVENASPH' ? ` (r^${2 * (i + 1)})` : ''}`;
    put(
      body,
      group(
        'Parameters',
        s.params.map((v, i) =>
          field(
            label(i),
            numberInput(v, x =>
              guard(
                edit(({surfaces}) => {
                  const current = surfaces.find(item => item.id === s.id);
                  if (!current || current.type !== s.type)
                    throw new Error('Surface type changed. Check the selected surface.');
                  const params = current.params.map((p, k) => (k === i ? x : p));
                  return [{target: 'surface', id: s.id, params}];
                }, 'parameter'),
              ),
            ),
          ),
        ),
      ),
    );
  }
  if (s.aperture) {
    const {type, ...dimensions} = s.aperture;
    put(
      body,
      group(
        'Clear aperture',
        h('div', {class: 'aperture-type'}, h('span', {}, 'Type'), h('strong', {}, type)),
        type === 'none'
          ? h('p', {class: 'note'}, 'No clipping here. Semi-diameter sets the drawing size.')
          : null,
        h(
          'details',
          {class: 'aperture-dimensions', open: type !== 'none'},
          h(
            'summary',
            {},
            icon('chevronRight', 14),
            `${type === 'none' ? 'Stored dimensions' : 'Dimensions'} (${unit})`,
          ),
          h(
            'dl',
            {},
            Object.entries(dimensions).map(([k, v]) => h('div', {}, h('dt', {}, k), h('dd', {}, fmt(v)))),
          ),
        ),
      ),
    );
  }
}

function objectInspector(body, o) {
  const d = state.description;
  const unit = lengthUnit();
  const set = (patch, label) => guard(edit([{target: 'object', id: o.id, ...patch}], label));
  const fibre = (d.fibers ?? []).find(f => f.anchor === o.id || f.cores.some(c => c.object === o.id));
  const core = fibre?.cores.find(
    c => c.role === 'collector' && (c.object === o.id || (fibre.anchor === o.id && fibre.cores.length === 1)),
  );
  const setCore = patch =>
    guard(edit([{target: 'fiber', op: 'setCore', id: core.object, ...patch}], 'collection fiber'));
  const makeAxis = (label, k) => {
    const value = o.position[k];
    const tilt = k >= 3;
    const span = tilt ? 45 : Math.max(25, Math.abs(value) * 0.8);
    return liveSliderField({
      label,
      unit: tilt ? '°' : unit,
      value,
      min: tilt ? Math.max(-180, round4(value - span)) : round4(value - span),
      max: tilt ? Math.min(180, round4(value + span)) : round4(value + span),
      step: tilt ? 0.1 : 0.05,
      sliderKey: `pos-${k}`,
      makeEdits: (v, before = d) => positionEdit(before, o.id, k, v),
      onCommitNumber: v => guard(edit(before => positionEdit(before, o.id, k, v), label)),
    });
  };
  put(
    body,
    heading('object', `Object ${o.id}`, o.type, o.type.replace(/^NSC_/, '')),
    core &&
      group(
        'Collection fiber · ' + core.object,
        field(
          'Core diameter',
          numberInput(core.diameterUm, v => setCore({diameterUm: v})),
          'µm',
        ),
        core.na !== null
          ? field(
              'Numerical aperture',
              numberInput(core.na, v => setCore({na: v})),
            )
          : h('div', {class: 'note'}, 'NA is set by the core and cladding indices.'),
        h('div', {class: 'note'}, 'Position the fiber with anchor object ' + fibre.anchor + '.'),
      ),
    group(
      null,
      field(
        'Comment',
        textInput(o.name ?? '', v => set({comment: v}, 'comment')),
        '',
        true,
      ),
      field(
        'Reference object',
        numberInput(o.reference, v => set({reference: Math.round(v)}, 'reference')),
      ),
      field(
        'Inside of',
        numberInput(o.inside ?? 0, v => set({inside: Math.round(v)}, 'inside')),
      ),
      field(
        'Material',
        textInput(o.material ?? '', v => set({material: v.trim().toUpperCase()}, 'material')),
      ),
    ),
    group('Position', ['X', 'Y', 'Z'].map(makeAxis)),
    group(
      'Tilt',
      ['Tilt X', 'Tilt Y', 'Tilt Z'].map((name, i) => makeAxis(name, i + 3)),
    ),
  );
  if (o.parameters.length) {
    put(
      body,
      group(
        'Parameters',
        o.parameters.map(p =>
          field(
            p.name,
            numberInput(p.value, v => set({parameters: {[p.name]: v}}, p.name), {title: p.units}),
            p.units === 'design length units' ? unit : '',
          ),
        ),
      ),
    );
  }

  const faces = COATABLE[o.type];
  if (faces) {
    const current = Object.fromEntries((o.coatings ?? []).map(c => [c.face, c.name]));
    const name = h('input', {placeholder: 'AR05'});
    const r = h('input', {placeholder: '0.005', inputmode: 'decimal', class: 'num'});
    put(
      body,
      group(
        'Face coatings',
        faces.map(f =>
          field(
            `${f} ${faceName(faces, f)}`,
            textInput(
              current[f] ?? '',
              v => set({coatings: {[f]: v.trim() ? v.trim().toUpperCase() : null}}, 'coating'),
              {placeholder: 'None'},
            ),
          ),
        ),
      ),
      group(
        'New coating by value',
        field('Name', name),
        field('Reflectance', r),
        h(
          'button',
          {
            onClick: () => {
              const {edits, error} = coatingByValue(o, name.value, r.value);
              if (error) toast(error, true);
              else guard(edit(edits, 'coating by value'));
            },
          },
          faces.length > 1 ? 'Add and apply to front and back' : 'Add and apply to the surface',
        ),
      ),
    );
  }

  if (fibre)
    put(
      body,
      group(
        `Fibre bundle “${fibre.name}”`,
        h('div', {class: 'note'}, `Move anchor object ${fibre.anchor} to move the bundle.`),
        h(
          'div',
          {class: 'fibre-list'},
          h(
            'table',
            {class: 'results', 'aria-label': 'Fibre cores'},
            h(
              'tbody',
              {},
              fibre.cores.map(c =>
                h(
                  'tr',
                  {},
                  h('td', {}, `Object ${c.object}`),
                  h('td', {}, c.role),
                  h('td', {class: 'num'}, `${fmt(c.diameterUm)} µm`),
                  h('td', {class: 'num'}, c.na === null ? c.naMode : `NA ${fmt(c.na)}`),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  const mountGroup = (d.mounts ?? []).find(m => m.objects.includes(o.id));
  const lensLike = [
    'NSC_SLEN',
    'NSC_EVAS',
    'NSC_NULL',
    'NSC_CYLENS',
    'NSC_SPHE',
    'NSC_CBLK',
    'NSC_DETE',
  ].includes(o.type);
  if (mountGroup && mountGroup.frame !== o.id) {
    put(
      body,
      group(
        'Mount',
        h('p', {class: 'note'}, `Held by the mount of “${mountGroup.name}” on object ${mountGroup.frame}.`),
      ),
    );
    return;
  }
  if (!lensLike && !mountGroup) return;
  const m = mountGroup?.mount ?? {outerDiameter: '', bore: '', length: '', offset: 0};
  const inputs = Object.fromEntries(
    ['outerDiameter', 'bore', 'length', 'offset'].map(k => [
      k,
      h('input', {value: m[k], inputmode: 'decimal', class: 'num'}),
    ]),
  );
  const held = h('input', {
    value: mountGroup ? mountGroup.objects.filter(x => x !== o.id).join(', ') : '',
    placeholder: 'e.g. 27',
    disabled: Boolean(mountGroup),
  });
  put(
    body,
    group(
      mountGroup ? 'Mount' : 'Add a mount',
      h(
        'p',
        {class: 'note'},
        'A tube around the local z axis. Offset sets the front face along z. The bore limits lens apertures. Check the layout for rays through the untraced walls.',
      ),
      field('Outer diameter', inputs.outerDiameter, 'mm'),
      field('Bore', inputs.bore, 'mm'),
      field('Length', inputs.length, 'mm'),
      field('Offset', inputs.offset, 'mm'),
      field('Also holds objects', held),
      h(
        'div',
        {class: 'row'},
        h(
          'button',
          {
            class: 'primary',
            onClick: () => {
              const mount = Object.fromEntries(
                Object.entries(inputs).map(([k, el]) => [k, Number(el.value)]),
              );
              const objects = held.value
                .split(/[\s,]+/)
                .filter(Boolean)
                .map(Number);
              guard(
                edit(
                  [{target: 'mount', id: o.id, ...(objects.length && !mountGroup ? {objects} : {}), mount}],
                  'mount',
                ),
              );
            },
          },
          mountGroup ? 'Update mount' : 'Add mount',
        ),
        mountGroup
          ? h(
              'button',
              {onClick: () => guard(edit([{target: 'mount', op: 'remove', id: o.id}], 'remove mount'))},
              'Remove mount',
            )
          : null,
      ),
    ),
  );
}

function compatibility(issues) {
  if (!issues?.length) return null;
  const count = severity => issues.filter(i => i.severity === severity).length;
  const errors = count('error'),
    warnings = count('warning');
  const level = errors ? 'error' : warnings ? 'warn' : 'muted';
  return h(
    'details',
    {class: 'compatibility', open: errors > 0},
    h(
      'summary',
      {},
      icon('chevronRight', 14),
      'Compatibility',
      h('span', {class: level}, icon(errors || warnings ? 'alert' : 'info', 14), issues.length),
    ),
    issues.map(i =>
      h(
        'p',
        {class: i.severity === 'error' ? 'error' : i.severity === 'warning' ? 'warn' : 'muted'},
        typeof i === 'string' ? i : `${i.severity ?? ''} ${i.message ?? JSON.stringify(i)}`,
      ),
    ),
  );
}

export const inspectorPanel = {
  id: 'inspector',
  title: 'Inspector',
  flush: true,
  on: ['design', 'select', 'inspector-error'],
  render(body) {
    const sel = state.selected,
      d = state.description;
    const root = h('div', {class: 'properties'});
    const surface = mode() === 'SEQ' && sel?.kind === 'surface' && d.surfaces.find(x => x.id === sel.id);
    const object = mode() === 'NSC' && sel?.kind === 'object' && d.objects.find(x => x.id === sel.id);
    if (surface) surfaceInspector(root, surface);
    else if (object) objectInspector(root, object);
    else
      put(
        root,
        h(
          'div',
          {class: 'empty'},
          icon('sliders', 24),
          mode() === 'NSC' ? 'Select an object to inspect it.' : 'Select a surface to inspect it.',
        ),
      );
    put(body, root);
    put(root, compatibility(d?.compatibilityIssues));
  },
};
