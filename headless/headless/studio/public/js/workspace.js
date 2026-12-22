// The same four docks stay mounted as the workspace changes shape. Resizing
// controls the grid only; it never re-creates an editor or restarts a trace.
import {mode} from './store.js';
import {h, clear} from './ui.js';
import {icon} from './icons.js';
import {preferences} from './preferences.js';
import {menu, iconButton} from './commands.js';
import {Dock} from './dock.js';
import {editorPanels} from './panels/editor.js';
import {inspectorPanel} from './panels/inspector.js';
import {navigatorPanel} from './panels/navigator.js';
import {viewportPanel} from './panels/viewport.js';
import {analysisPanels} from './panels/analysis.js';
import {searchPanels} from './panels/search.js';
import {partsPanels} from './panels/parts.js';
import {messagesPanel} from './panels/messages.js';

const views = [
  ['design', 'Design', 'layout'],
  ['editor', 'Editor', 'table'],
  ['analysis', 'Analysis', 'chart'],
  ['viewport', 'Viewport only', 'maximize'],
];
const keys = ['left', 'right', 'bottom'];
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function splitter(key, name, size, setSize, commit) {
  const horizontal = key === 'bottom';
  const position = horizontal ? 'clientY' : 'clientX';
  const direction = key === 'left' ? 1 : -1;
  const handle = h('div', {
    class: 'split split-' + key,
    role: 'separator',
    tabindex: 0,
    'aria-label': 'Resize ' + name,
    'aria-controls': key + '-content',
    'aria-orientation': horizontal ? 'horizontal' : 'vertical',
    title: 'Drag or use arrow keys to resize. Double-click to reset.',
    onDblclick: () => {
      setSize(key, null);
      commit();
    },
    onKeydown: e => {
      const arrows = horizontal ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
      if (!arrows.includes(e.key) && e.key !== 'Home' && e.key !== 'End') return;
      e.preventDefault();
      const next =
        e.key === 'Home'
          ? -Infinity
          : e.key === 'End'
            ? Infinity
            : size(key) + (e.key === arrows[0] ? -1 : 1) * direction * (e.shiftKey ? 40 : 10);
      setSize(key, next);
      commit();
    },
    onPointerdown: e => {
      if (e.button !== 0 || !e.isPrimary) return;
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      handle.classList.add('drag');
      const start = size(key);
      let delta = 0,
        frame;
      const apply = () => {
        frame = null;
        setSize(key, start + delta);
      };
      handle.onpointermove = move => {
        delta = (move[position] - e[position]) * direction;
        frame ??= requestAnimationFrame(apply);
      };
      handle.onlostpointercapture = () => {
        if (frame != null) {
          cancelAnimationFrame(frame);
          apply();
        }
        handle.onpointermove = null;
        handle.onlostpointercapture = null;
        handle.classList.remove('drag');
        commit();
      };
    },
  });
  return handle;
}

export function createWorkspace() {
  const root = document.documentElement;
  root.dataset.theme = preferences.get('theme', 'light') === 'dark' ? 'dark' : 'light';
  function themeAction() {
    const dark = root.dataset.theme === 'dark';
    return {
      label: dark ? 'Use light theme' : 'Use dark theme',
      group: 'View',
      symbol: dark ? 'sun' : 'moon',
      run: () => {
        root.dataset.theme = dark ? 'light' : 'dark';
        preferences.set('theme', root.dataset.theme);
        document.dispatchEvent(new Event('studio-theme'));
      },
    };
  }
  const compact = matchMedia('(max-width: 760px)');
  const narrow = matchMedia('(max-width: 1020px)');
  const workspace = h('main', {class: 'workspace', 'aria-label': 'Design workspace'});
  const viewButton = menu(
    h('button', {class: 'ghost view-button', 'aria-label': 'Workspace views'}),
    viewActions,
  );
  const mobile = h('nav', {class: 'mobile-nav', 'aria-label': 'Workspace'});
  const sizes = preferences.get('dimensions', {});
  const hidden = preferences.get('hidden', {});
  const saved = preferences.get('view', 'design');
  let view = views.some(([id]) => id === saved) ? saved : 'design';
  let mobilePanel = 'centre',
    narrowLeft = false;
  const expand = iconButton('maximize', 'Expand panel', () => {
    if (view === 'editor' || view === 'analysis') setView('design');
    else setView(editorPanels.some(p => p.id === docks.bottom.active) ? 'editor' : 'analysis', true);
  });
  const docks = {
    left: new Dock(
      'left',
      [navigatorPanel({openSystem: () => docks.bottom.show('system'), inspect})],
      [iconButton('sidebar', 'Hide optical system', () => toggle('left'))],
    ),
    centre: new Dock('centre', [viewportPanel]),
    right: new Dock(
      'right',
      [inspectorPanel],
      [iconButton('inspector', 'Hide inspector', () => toggle('right'))],
    ),
    bottom: new Dock(
      'bottom',
      [...editorPanels, ...analysisPanels, ...searchPanels, ...partsPanels, messagesPanel],
      [expand, iconButton('chevronDown', 'Hide panel', () => toggle('bottom'))],
    ),
  };
  const names = {left: 'Optical system', right: 'Inspector', bottom: 'Editors and analyses'};
  const current = {};
  const limits = {};
  const saveSizes = () => preferences.set('dimensions', sizes);
  function setSize(key, value) {
    if (value === null) delete sizes[key];
    else sizes[key] = clamp(Math.round(value), ...limits[key]);
    measure();
  }
  const split = Object.fromEntries(
    keys.map(key => [key, splitter(key, names[key], k => current[k], setSize, saveSizes)]),
  );
  workspace.append(
    docks.left.el,
    split.left,
    docks.centre.el,
    split.right,
    docks.right.el,
    split.bottom,
    docks.bottom.el,
  );
  const shortViews = [
    ['centre', 'Layout', 'rays'],
    ['left', 'Elements', 'layers'],
    ['right', 'Inspector', 'sliders'],
    ['bottom', 'Panels', 'table'],
  ];
  for (const [key, label, symbol] of shortViews)
    mobile.append(
      h(
        'button',
        {
          class: 'ghost',
          onClick: () => showMobile(key),
        },
        icon(symbol, 18),
        label,
      ),
    );

  function measure() {
    if (!workspace.isConnected || compact.matches) return;
    const w = workspace.clientWidth,
      height = workspace.clientHeight;
    // Leave the canvas enough room for both side panels at any saved size.
    const available = Math.max(0, w - 404);
    limits.right = [268, Math.min(480, available - (docks.left.el.hidden ? 0 : 210))];
    current.right = clamp(Number(sizes.right) || Math.round(w * 0.215), ...limits.right);
    limits.left = [210, Math.min(400, available - (docks.right.el.hidden ? 0 : current.right))];
    current.left = clamp(Number(sizes.left) || Math.round(w * 0.178), ...limits.left);
    limits.bottom = [Math.min(140, Math.round(height * 0.42)), Math.max(140, height - 220)];
    current.bottom = clamp(
      Number(sizes.bottom) || Math.max(256, Math.round(height * 0.355)),
      ...limits.bottom,
    );
    for (const key of keys) {
      workspace.style.setProperty('--' + key, current[key] + 'px');
      split[key].setAttribute('aria-valuenow', current[key]);
      split[key].setAttribute('aria-valuemin', limits[key][0]);
      split[key].setAttribute('aria-valuemax', limits[key][1]);
    }
  }

  function showMobile(key) {
    mobilePanel = key;
    arrange();
  }
  function inspect() {
    if (compact.matches) return showMobile('right');
    if (!docks.right.el.hidden) return;
    hidden.right = false;
    preferences.set('hidden', hidden);
    narrowLeft = false;
    if (view !== 'design') setView('design');
    else arrange();
  }
  function toggle(key) {
    if (key === 'left' && narrow.matches) narrowLeft = docks.left.el.hidden;
    else {
      hidden[key] = !docks[key].el.hidden;
      if (key === 'right') narrowLeft = false;
      preferences.set('hidden', hidden);
    }
    if (view !== 'design' && !(view === 'editor' && key === 'right')) setView('design');
    else arrange();
  }
  function setView(next, preservePanel = false) {
    view = next;
    preferences.set('view', view);
    if (compact.matches) mobilePanel = view === 'viewport' || view === 'design' ? 'centre' : 'bottom';
    if (!preservePanel && view === 'editor') docks.bottom.show(mode() === 'SEQ' ? 'lens' : 'objects');
    if (!preservePanel && view === 'analysis' && !analysisPanels.some(p => p.id === docks.bottom.active))
      docks.bottom.show(mode() === 'SEQ' ? 'report' : 'trace');
    arrange();
  }
  function reset() {
    for (const key of keys) {
      delete sizes[key];
      delete hidden[key];
    }
    narrowLeft = false;
    saveSizes();
    preferences.set('hidden', hidden);
    setView('design');
  }
  function viewActions() {
    if (compact.matches)
      return [
        ...shortViews.map(([key, label, symbol]) => ({
          label,
          symbol,
          group: 'View',
          selected: mobilePanel === key,
          run: () => showMobile(key),
        })),
        themeAction(),
      ];
    return [
      ...views.map(([id, label, symbol]) => ({
        label,
        symbol,
        group: 'View',
        selected: view === id,
        run: () => setView(id),
      })),
      '-',
      ...keys.map((key, i) => ({
        label: (docks[key].el.hidden ? 'Show ' : 'Hide ') + names[key].toLowerCase(),
        group: 'View',
        symbol: ['sidebar', 'inspector', 'table'][i],
        run: () => toggle(key),
      })),
      '-',
      {label: 'Reset workspace', symbol: 'refresh', group: 'View', run: reset},
      themeAction(),
    ];
  }
  function arrange() {
    const small = compact.matches;
    const design = view === 'design';
    const expanded = view === 'editor' || view === 'analysis';
    const show = {
      left: design && (narrow.matches ? narrowLeft : !hidden.left),
      right: (view === 'editor' || (design && !(narrow.matches && narrowLeft))) && !hidden.right,
      centre: !expanded,
      bottom: expanded || (design && !hidden.bottom),
    };
    workspace.dataset.view = view;
    for (const [key, dock] of Object.entries(docks)) {
      dock.el.hidden = small ? key !== mobilePanel : !show[key];
      workspace.classList.toggle('has-' + key, !dock.el.hidden);
    }
    for (const key of keys) split[key].hidden = small || !show[key] || (expanded && key === 'bottom');
    shortViews.forEach(([key], i) =>
      mobile.children[i].setAttribute('aria-pressed', String(mobilePanel === key)),
    );
    const [, label, symbol] = views.find(([id]) => id === view);
    clear(viewButton, icon(symbol, 17), h('span', {}, label), icon('chevronDown', 14));
    viewButton.title = 'Workspace views (' + label + ')';
    viewButton.setAttribute('aria-label', label + ' workspace views');
    clear(expand, icon(expanded ? 'minimize' : 'maximize'));
    expand.title = expanded ? 'Restore workspace' : 'Expand panel';
    expand.setAttribute('aria-label', expand.title);
    measure();
  }
  docks.bottom.reveal = () => {
    if (compact.matches) return showMobile('bottom');
    if (docks.bottom.el.hidden && view !== 'editor' && view !== 'analysis') {
      hidden.bottom = false;
      preferences.set('hidden', hidden);
      setView('design');
    }
  };
  new ResizeObserver(measure).observe(workspace);
  compact.addEventListener('change', arrange);
  narrow.addEventListener('change', arrange);
  arrange();
  return {
    workspace,
    docks,
    mobile,
    viewButton,
    inspect,
    viewActions,
    themeAction,
    setView,
    escape() {
      if (compact.matches && mobilePanel !== 'centre') showMobile('centre');
      else if (view !== 'design') setView('design');
    },
  };
}
