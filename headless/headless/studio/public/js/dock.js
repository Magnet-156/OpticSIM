import {state, mode, emit} from './store.js';
import {h, clear} from './ui.js';
import {preferences} from './preferences.js';
import {icon} from './icons.js';
import {menu} from './commands.js';

const symbols = {
  lens: 'table',
  objects: 'object',
  system: 'settings',
  sources: 'source',
  report: 'file',
  trace: 'rays',
  spot: 'spot',
  detector: 'scan',
  raman: 'wave',
  inspect: 'crosshair',
  fans: 'rays',
  wavefront: 'wave',
  mtf: 'chart',
  optimize: 'sliders',
  tolerance: 'crosshair',
  parts: 'layers',
  fibres: 'rays',
  messages: 'messages',
};

export class Dock {
  constructor(name, panels, controls = []) {
    this.name = name;
    this.panels = panels;
    this.body = h('div', {class: 'dock-body', id: name + '-content'});
    // A reply to the previous cell can arrive while the user is already
    // typing in the next. Preserve that draft until an intentional blur.
    this.body.addEventListener('input', ({target}) => {
      if (target.matches('input[type=text],input:not([type]),textarea') && target.dataset.key)
        this.draft = target;
    });
    this.body.addEventListener('focusout', () => {
      this.draft = null;
    });
    const title = name === 'bottom' ? 'Editors and analyses' : panels[0].title;
    this.el = h('section', {class: 'dock dock-' + name, 'aria-label': title});
    if (name === 'bottom') {
      this.initTabs(controls);
    } else if (name !== 'centre') {
      this.el.append(
        h(
          'div',
          {class: 'dock-heading'},
          icon(name === 'left' ? 'layers' : 'sliders', 17),
          h('h2', {}, title),
          controls,
        ),
      );
    }
    this.el.append(this.body);
  }

  visible() {
    return this.panels.filter(p => !p.modes || p.modes.includes(mode()));
  }

  actions() {
    return this.visible().map(({id, title}) => ({
      label: title,
      group: 'Panels',
      symbol: symbols[id],
      selected: this.active === id,
      run: () => this.show(id),
    }));
  }

  initTabs(controls) {
    this.slots = 1;
    this.tabs = h('div', {
      class: 'tabs',
      role: 'tablist',
      'aria-label': 'Workbench panels',
      onKeydown: e => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
        e.preventDefault();
        const tabs = [...this.tabs.children];
        const i = tabs.indexOf(e.target);
        const j =
          e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? tabs.length - 1
              : (i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
        tabs[j]?.focus();
      },
    });
    this.body.setAttribute('role', 'tabpanel');
    this.body.tabIndex = 0;
    this.more = menu(
      h(
        'button',
        {class: 'ghost panel-menu', title: 'All panels', 'aria-label': 'More panels'},
        'More',
        icon('chevronDown', 14),
      ),
      () => this.actions(),
    );
    const header = h(
      'div',
      {class: 'panel-header'},
      this.tabs,
      this.more,
      h('div', {class: 'panel-controls'}, controls),
    );
    this.el.append(header);
    // Keep the active panel visible. All tools remain in the menu even when a
    // splitter, a small display or page zoom leaves room for just one tab.
    new ResizeObserver(([entry]) => {
      const slots = Math.max(1, Math.floor((entry.contentRect.width - 166) / 116));
      if (slots !== this.slots) {
        this.slots = slots;
        this.renderTabs();
      }
    }).observe(header);
  }

  renderTabs() {
    if (!this.tabs || !this.active) return;
    const visible = this.visible().slice(0, this.slots);
    const current = this.visible().find(p => p.id === this.active);
    if (!current) return;
    if (!visible.includes(current)) visible[visible.length - 1] = current;
    const focused = this.tabs.contains(document.activeElement);
    clear(
      this.tabs,
      visible.map(p => {
        const active = this.active === p.id;
        return h(
          'button',
          {
            id: 'tab-' + p.id,
            role: 'tab',
            'aria-controls': this.body.id,
            'aria-selected': String(active),
            tabindex: active ? 0 : -1,
            title: p.title,
            onClick: () => this.show(p.id),
          },
          icon(symbols[p.id], 16),
          h('span', {}, p.title),
        );
      }),
    );
    this.body.setAttribute('aria-labelledby', 'tab-' + this.active);
    if (focused) this.tabs.querySelector('[aria-selected="true"]').focus({preventScroll: true});
  }

  show(id) {
    if (!this.visible().some(p => p.id === id)) return;
    this.reveal?.();
    if (id === this.active) return;
    this.active = id;
    if (this.tabs) preferences.set('panel:' + mode(), id);
    this.render();
    if (this.tabs) emit('panel');
  }

  refresh(kind) {
    const panel = this.visible().find(p => p.id === this.active);
    if (!panel || this.mode !== mode() || this.document !== state.document) return this.render();
    if (panel.on && !panel.on.includes(kind)) return;
    if (!panel.update?.(this.body, kind)) this.render(kind);
  }

  render(kind) {
    const panels = this.visible();
    if (this.mode !== mode() && this.tabs) this.active = preferences.get('panel:' + mode(), panels[0].id);
    const panel = panels.find(p => p.id === this.active) ?? panels[0];
    const changed = this.lastPanel !== panel || this.mode !== mode();
    this.active = panel.id;
    this.lastPanel = panel;
    this.mode = mode();
    if (changed) this.renderTabs();

    const body = this.body;
    const keep =
      !changed && this.document === state.document && !(kind === 'select' && this.name === 'right');
    this.document = state.document;
    const active = keep && body.contains(document.activeElement) ? document.activeElement : null;
    const key = active?.dataset.key;
    const draft = key && this.draft === active;
    const range = draft ? [active.selectionStart, active.selectionEnd, active.selectionDirection] : null;
    // Chromium can fire blur while removing a focused node. A redraw is not a commit.
    if (draft)
      active.addEventListener('blur', e => e.stopImmediatePropagation(), {capture: true, once: true});
    // Only the scroll containers marked by the panel need to be measured.
    const top = keep ? body.scrollTop : 0;
    const left = keep ? body.scrollLeft : 0;
    const positions = keep
      ? [...body.querySelectorAll('[data-scroll]')].map(el => [el.scrollLeft, el.scrollTop])
      : [];
    body.className = 'dock-body' + (panel.flush ? ' flush' : '');
    body.dataset.panel = panel.id;
    body.replaceChildren();
    if (!state.designId && !panel.always) {
      body.append(h('div', {class: 'empty'}, 'Opening design…'));
      return;
    }
    try {
      panel.render(body, {dock: this});
    } catch (error) {
      body.append(
        h('div', {class: 'error', role: 'alert'}, 'Could not display ' + panel.title + '. ' + error.message),
      );
      console.error(error);
    }
    if (key) {
      const target = body.querySelector('[data-key="' + CSS.escape(key) + '"]');
      target?.focus({preventScroll: true});
      if (draft && target) {
        target.value = active.value;
        target.setSelectionRange(...range);
        this.draft = target;
      } else target?.select?.();
    }
    if (positions.length)
      body.querySelectorAll('[data-scroll]').forEach((el, i) => {
        if (positions[i]) [el.scrollLeft, el.scrollTop] = positions[i];
      });
    if (top || !keep) body.scrollTop = top;
    if (left || !keep) body.scrollLeft = left;
  }
}
