// Optical Workbench Studio. Keep document actions, the workspace and engine feedback in sync.
import {state, subscribe, call, change, edit, undo, redo, mode} from './store.js';
import {h, clear, toast, dialog} from './ui.js';
import {guarded, newDesign, openFile, openPath, exportAs} from './files.js';
import {createWorkspace} from './workspace.js';
import {initialSelection, elementActions} from './panels/navigator.js';
import {lengthUnit} from './panels/editor.js';
import {commandPalette, menu, iconButton, shortcut} from './commands.js';
import {icon} from './icons.js';

const presets = [
  ['singlet', 'Sequential singlet', 'lens'],
  ['doublet', 'Sequential doublet', 'layers'],
  ['mirror', 'f/5 paraboloid mirror', 'surface'],
  ['nsc-singlet', 'Non-sequential singlet', 'object'],
  ['raman-probe', 'Raman probe · 785 nm', 'wave'],
  ['raman-focus', 'Focused Raman collection · 785 nm', 'lens'],
  ['raman-dichroic', 'Dichroic Raman probe · 785 nm', 'wave'],
  ['raman-edge', 'Raman probe · 785 nm edge filter', 'wave'],
  ['raman-silica', 'Raman probe · fused silica objective', 'lens'],
  ['empty', 'Empty non-sequential system', 'plus'],
];

function showShortcuts() {
  const keys = [
    ['Search commands', '⌘K'],
    ['Open a design', '⌘O'],
    ['Save project', '⌘S'],
    ['Undo / redo', '⌘Z / ⇧⌘Z'],
    ['Run report or trace', '⌘Enter'],
    ['Commit / cancel a field edit', 'Enter / Esc'],
    ['Previous / next grid row', '↑ / ↓'],
    ['Return to the layout', 'Esc'],
  ];
  dialog(
    'Keyboard shortcuts',
    h(
      'div',
      {class: 'shortcut-list'},
      keys.map(([action, key]) => [h('span', {}, action), h('kbd', {}, shortcut(key))]),
    ),
  );
}

const showInfo = (operation, title) =>
  guarded(async () => {
    const result = await call(operation);
    return dialog(title, h('pre', {class: 'info-text'}, result.text ?? JSON.stringify(result, null, 2)));
  });
const helpActions = [
  {label: 'Keyboard shortcuts', symbol: 'keyboard', run: showShortcuts},
  {label: 'Agent guide and limits', symbol: 'file', run: () => showInfo('guide', 'Optical Workbench guide')},
  {label: 'Engine status', symbol: 'info', run: () => showInfo('status', 'Engine status')},
];

const save = () => guarded(() => exportAs('native', '.optics.json', 'application/json'));
const open = () => guarded(openFile);
async function openPreset(preset) {
  // A remote fiber accepts far fewer forward packets than the bare detector.
  const fiberProbe = ['raman-dichroic', 'raman-edge', 'raman-silica'].includes(preset);
  await newDesign(preset, description => {
    if (!fiberProbe) return {};
    const raman = {rays: 100000, grid: 48, glass: true};
    // Only the explicit edge example opts into a second trace.
    if (preset === 'raman-edge')
      raman.compareWithout = description.objects.find(o => o.coatings?.some(c => c.name === 'EDGE785'))?.id;
    return {raman};
  });
  if (preset.startsWith('raman-')) window.studio.docks.bottom.show('raman');
}

function fileActions() {
  return [
    {label: 'Open design…', symbol: 'folder', hint: '⌘O', keywords: 'import zmx optics json', run: open},
    {label: 'Open from path…', symbol: 'file', run: () => guarded(openPath)},
    {
      label: 'Save project',
      symbol: 'save',
      hint: '⌘S',
      keywords: 'optics json',
      disabled: !state.designId,
      run: save,
    },
    {
      label: 'Export ZMX (.zmx)',
      symbol: 'download',
      disabled: !state.designId,
      run: () => guarded(() => exportAs('zmx', '.zmx')),
    },
    {
      label: 'Export placements (.csv)',
      symbol: 'table',
      disabled: mode() !== 'NSC',
      run: () => guarded(() => exportAs('placements', '-placements.csv', 'text/csv')),
    },
    '-',
    'New design',
    ...presets.map(([preset, label, symbol]) => ({
      label,
      symbol,
      keywords: 'new preset',
      run: () => guarded(() => openPreset(preset)),
    })),
  ];
}

function setupDrop(app) {
  const target = h(
    'div',
    {class: 'drop-target', hidden: true},
    icon('folder', 36),
    h('strong', {}, 'Drop a design to open it'),
    h('span', {}, '.optics.json or .zmx'),
  );
  app.append(target);
  document.addEventListener('dragover', e => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    target.hidden = false;
  });
  document.addEventListener('dragleave', e => {
    if (!e.relatedTarget) target.hidden = true;
  });
  document.addEventListener('drop', e => {
    target.hidden = true;
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    if (document.querySelector('dialog[open]')) return;
    const files = e.dataTransfer.files;
    if (files.length !== 1 || !/\.(zmx|json)$/i.test(files[0].name))
      return toast('Drop one .optics.json or .zmx file.', true);
    guarded(() => openFile(files[0]));
  });
}

function boot() {
  const app = document.getElementById('app');
  const layout = createWorkspace();
  const {docks} = layout;
  window.studio = {state, docks};
  const run = () =>
    change(() => {
      if (!state.designId) return;
      if (docks.bottom.active !== 'raman') docks.bottom.show(mode() === 'NSC' ? 'trace' : 'report');
      document.dispatchEvent(new CustomEvent('studio-run'));
    });
  const docName = h('input', {
    class: 'docname',
    'aria-label': 'Design name',
    placeholder: 'Untitled',
    autocomplete: 'off',
    spellcheck: 'false',
    disabled: true,
    onKeydown: e => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        docName.value = state.description?.name ?? '';
        docName.blur();
      } else if (e.key === 'Enter' && !e.isComposing) docName.blur();
    },
    onChange: () =>
      guarded(async () => {
        const current = state.description.name;
        if (current === docName.value) return;
        if (!docName.value.trim()) {
          docName.value = current;
          return;
        }
        try {
          await edit([{target: 'system', name: docName.value.trim()}], 'rename');
        } catch (error) {
          docName.value = state.description.name;
          throw error;
        }
      }),
  });
  const modeChip = h('span', {class: 'mode-chip'});
  const runButton = h(
    'button',
    {class: 'primary run-button', disabled: true, onClick: run},
    icon('play', 15),
    'Run',
    h('span', {}, 'report'),
  );
  const saveButton = h(
    'button',
    {
      class: 'save-button',
      title: shortcut('Save project (.optics.json) · ⌘S'),
      'aria-label': 'Save project',
      disabled: true,
      onClick: save,
    },
    icon('save'),
    h('span', {}, 'Save'),
  );
  const undoButton = iconButton('undo', shortcut('Undo (⌘Z)'), () => change(undo), {disabled: true});
  const redoButton = iconButton('redo', shortcut('Redo (⇧⌘Z)'), () => change(redo), {disabled: true});
  const editActions = () => [
    {label: 'Undo', symbol: 'undo', hint: '⌘Z', disabled: !state.undo.length, run: () => change(undo)},
    {label: 'Redo', symbol: 'redo', hint: '⇧⌘Z', disabled: !state.redo.length, run: () => change(redo)},
  ];
  const commands = () =>
    commandPalette([
      {
        label: docks.bottom.active === 'raman' ? 'Run Raman' : mode() === 'NSC' ? 'Run trace' : 'Run report',
        symbol: 'play',
        group: 'Analysis',
        hint: '⌘Enter',
        disabled: !state.designId,
        run,
      },
      ...fileActions()
        .filter(item => item.run)
        .map(item => ({...item, group: item.keywords === 'new preset' ? 'New design' : 'File'})),
      ...editActions().map(item => ({...item, group: 'Edit'})),
      ...docks.bottom.actions(),
      ...layout.viewActions().filter(item => item.run),
      ...helpActions.map(item => ({...item, group: 'Help'})),
      ...elementActions(layout.inspect),
    ]);
  const fileButton = menu(
    h(
      'button',
      {class: 'ghost file-button', 'aria-label': 'File'},
      h('span', {}, 'File'),
      icon('chevronDown', 14),
      icon('menu', 19),
    ),
    () => [
      ...fileActions(),
      ...(matchMedia('(max-width: 760px)').matches
        ? ['-', ...editActions(), '-', layout.themeAction(), ...helpActions]
        : []),
    ],
  );
  const header = h(
    'header',
    {class: 'topbar'},
    h(
      'div',
      {class: 'brand', title: 'Optical Workbench Studio'},
      h('img', {src: 'mark.svg', alt: '', width: 33, height: 33}),
      h('span', {}, 'Optical Workbench', h('strong', {}, ' Studio')),
    ),
    fileButton,
    h('div', {class: 'document'}, docName, modeChip),
    h('div', {class: 'history'}, undoButton, redoButton),
    h('div', {class: 'spacer'}),
    h(
      'button',
      {
        class: 'command-button',
        onClick: commands,
        title: shortcut('Search commands (⌘K)'),
        'aria-label': shortcut('Search commands ⌘K'),
      },
      icon('search', 17),
      h('kbd', {'aria-hidden': 'true'}, shortcut('⌘K')),
    ),
    menu(iconButton('help', 'Help', null), () => helpActions),
    layout.viewButton,
    saveButton,
    runButton,
  );

  const busy = h(
    'span',
    {class: 'busy', role: 'status', hidden: true},
    h('span', {class: 'spinner'}),
    h('span'),
  );
  const details = h('div', {class: 'status-details'});
  const timing = h('span', {class: 'timing'});
  const messages = h(
    'button',
    {class: 'ghost message-link', onClick: () => docks.bottom.show('messages')},
    icon('messages', 15),
    'Messages',
    h('span'),
  );
  const status = h('footer', {class: 'status'}, details, h('div', {class: 'spacer'}), timing, messages);
  app.append(header, layout.workspace, status, layout.mobile, busy);
  setupDrop(app);

  let lastDocument;
  function refreshDesign() {
    const d = state.description;
    const nsc = mode() === 'NSC';
    if (lastDocument !== state.document) {
      state.selected = initialSelection();
      lastDocument = state.document;
    } else if (state.selected && !(nsc ? d.objects : d.surfaces).some(o => o.id === state.selected.id)) {
      state.selected = null;
    }
    docName.disabled = saveButton.disabled = runButton.disabled = false;
    undoButton.disabled = !state.undo.length;
    redoButton.disabled = !state.redo.length;
    if (document.activeElement !== docName) docName.value = d.name ?? '';
    docName.title = (d.name || 'Design name') + ' · Click to rename';
    docName.size = Math.min(28, Math.max(9, (d.name || '').length + 1));
    document.title = (d.name || 'Untitled') + ' · Optical Workbench Studio';
    modeChip.textContent = nsc ? 'Non-sequential' : 'Sequential';
    const count = nsc ? d.objects.length : Math.max(0, d.surfaces.length - 2);
    const noun = nsc ? 'object' : 'surface';
    clear(
      details,
      h('span', {class: 'engine'}, 'Local engine'),
      h('span', {}, count + ' ' + noun + (count === 1 ? '' : 's')),
      h('span', {}, 'Units · ' + lengthUnit()),
    );
  }

  subscribe(kind => {
    if (kind === 'busy') {
      busy.hidden = state.busy === 0;
      busy.lastChild.textContent = state.busyLabel;
      if (state.lastMs !== null) timing.textContent = 'Last call ' + state.lastMs.toFixed(0) + ' ms';
      return;
    }
    if (kind === 'design' || kind === 'panel') refreshDesign();
    if (kind === 'log') {
      const issues = state.log.filter(entry => entry.level !== 'info').length;
      messages.lastChild.textContent = issues ? String(issues) : '';
    }
    for (const dock of Object.values(docks)) dock.refresh(kind);
    // On a fresh load the dock restores the last active tab during refresh.
    if (kind === 'design' || kind === 'panel') {
      const action = mode() === 'NSC' ? (docks.bottom.active === 'raman' ? 'Raman' : 'trace') : 'report';
      runButton.lastChild.textContent = action;
      runButton.title = shortcut('Run ' + action + ' (⌘Enter)');
    }
  });
  for (const dock of Object.values(docks)) dock.render();
  document.addEventListener('keydown', e => {
    if (e.defaultPrevented || e.isComposing || document.querySelector('dialog[open]')) return;
    const typing = e.target.matches('input,select,textarea,[contenteditable]');
    if (e.key === 'Escape' && !typing) layout.escape();
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key === 'z' && !typing) {
      e.preventDefault();
      change(e.shiftKey ? redo : undo);
    } else if (['s', 'o', 'k', 'enter'].includes(key) && !e.shiftKey) {
      e.preventDefault();
      if (typing && (key === 's' || key === 'enter')) e.target.blur();
      if (key === 's') save();
      if (key === 'o') open();
      if (key === 'k') commands();
      if (key === 'enter') run();
    }
  });
  guarded(async () => {
    const example = new URLSearchParams(window.location?.search).get('example');
    if (example === 'raman' || presets.some(([id]) => id === example && id.startsWith('raman-'))) {
      await openPreset(example === 'raman' ? 'raman-probe' : example);
      run();
    } else await newDesign('singlet');
  });
}

boot();
