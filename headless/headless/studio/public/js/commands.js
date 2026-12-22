// Menus and the command palette consume the same actions, including their enabled state.
import {h, clear} from './ui.js';
import {icon} from './icons.js';

export const shortcut = keys =>
  /Mac|iPhone|iPad/.test(navigator.platform) ? keys : keys.replaceAll('⇧', 'Shift+').replaceAll('⌘', 'Ctrl+');

export function iconButton(name, label, onClick, attrs = {}) {
  return h(
    'button',
    {class: 'ghost icon-button', title: label, 'aria-label': label, onClick, ...attrs},
    icon(name, 17),
  );
}

function itemContent({symbol, label, hint, selected}) {
  return [
    symbol ? icon(symbol) : null,
    h('span', {class: 'item-label'}, label),
    selected ? icon('check') : hint ? h('kbd', {}, shortcut(hint)) : null,
  ];
}

let closeMenu;
export function menu(button, getItems) {
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-expanded', 'false');
  function open(last = false) {
    if (button.getAttribute('aria-expanded') === 'true') return closeMenu();
    closeMenu?.();
    const list = h('div', {
      class: 'menu-list',
      role: 'menu',
      'aria-label': button.getAttribute('aria-label') || button.textContent,
    });
    const buttons = [];
    function close(refocus = true) {
      list.remove();
      button.setAttribute('aria-expanded', 'false');
      window.removeEventListener('resize', dismiss);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside);
      closeMenu = null;
      if (refocus) button.focus({preventScroll: true});
    }
    function dismiss() {
      close(false);
    }
    function outside(e) {
      if (!button.contains(e.target) && !list.contains(e.target)) dismiss();
    }
    for (const item of getItems()) {
      if (typeof item === 'string') {
        list.append(
          item === '-'
            ? h('hr', {role: 'separator'})
            : h('div', {class: 'section-label', role: 'presentation'}, item),
        );
        continue;
      }
      const entry = h(
        'button',
        {
          role: 'menuitem',
          tabindex: -1,
          disabled: item.disabled,
          class: item.selected ? 'current' : '',
          onClick: () => {
            close();
            item.run();
          },
        },
        itemContent(item),
      );
      list.append(entry);
      if (!item.disabled) buttons.push(entry);
    }
    list.addEventListener('keydown', e => {
      const current = buttons.indexOf(document.activeElement);
      if (e.key === 'Tab') {
        close();
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Escape'].includes(e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') return close();
      const next =
        e.key === 'Home'
          ? 0
          : e.key === 'End'
            ? buttons.length - 1
            : (current + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    });
    button.setAttribute('aria-expanded', 'true');
    closeMenu = close;
    document.body.append(list);
    const r = button.getBoundingClientRect();
    const above = r.top > innerHeight - r.bottom && list.offsetHeight > innerHeight - r.bottom - 12;
    const available = above ? r.top : innerHeight - r.bottom;
    list.style.maxHeight = Math.max(100, available - 12) + 'px';
    list.style.left = Math.max(6, Math.min(r.left, innerWidth - list.offsetWidth - 6)) + 'px';
    list.style.top =
      Math.max(
        6,
        Math.min(above ? r.top - list.offsetHeight - 5 : r.bottom + 5, innerHeight - list.offsetHeight - 6),
      ) + 'px';
    window.addEventListener('resize', dismiss);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside);
    (last ? buttons.at(-1) : buttons[0])?.focus({preventScroll: true});
  }
  button.addEventListener('click', () => open());
  button.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      open(e.key === 'ArrowUp');
    }
  });
  return button;
}

export function commandPalette(actions) {
  closeMenu?.();
  const list = h('div', {
    class: 'command-list',
    id: 'command-list',
    role: 'listbox',
    'aria-label': 'Matching commands',
  });
  const input = h('input', {
    type: 'search',
    placeholder: 'Search commands, panels or elements…',
    'aria-label': 'Search commands',
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-expanded': 'true',
    'aria-controls': list.id,
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const popup = h(
    'dialog',
    {class: 'command-palette', 'aria-label': 'Commands'},
    h(
      'div',
      {class: 'command-search'},
      icon('search', 19),
      input,
      iconButton('close', 'Close commands', () => popup.close()),
    ),
    list,
  );
  let matches, current;
  function choose(index) {
    if (index < 0 || !matches.length) return;
    list.children[current]?.setAttribute('aria-selected', 'false');
    current = index;
    const selected = list.children[current];
    input.setAttribute('aria-activedescendant', selected.id);
    selected.setAttribute('aria-selected', 'true');
    selected.scrollIntoView({block: 'nearest'});
  }
  function execute(item) {
    if (!item) return;
    popup.close();
    item.run();
  }
  function search() {
    const terms = input.value.toLowerCase().trim().split(/\s+/);
    matches = actions
      .filter(item => {
        const words = [item.group, item.label, item.keywords].join(' ').toLowerCase();
        return !item.disabled && terms.every(t => words.includes(t));
      })
      .slice(0, 60);
    current = -1;
    input.removeAttribute('aria-activedescendant');
    clear(
      list,
      matches.map((item, index) =>
        h(
          'div',
          {
            id: 'command-' + index,
            role: 'option',
            'aria-selected': 'false',
            onClick: () => execute(item),
          },
          itemContent(item),
          h('span', {class: 'command-group'}, item.group),
        ),
      ),
    );
    if (!matches.length)
      list.append(
        h('div', {class: 'empty', role: 'option', 'aria-disabled': 'true'}, 'No matching commands'),
      );
    list.scrollTop = 0;
    choose(0);
  }
  input.addEventListener('input', search);
  input.addEventListener('keydown', e => {
    if (e.isComposing) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      execute(matches[current]);
    } else if (['ArrowDown', 'ArrowUp'].includes(e.key) && matches.length) {
      e.preventDefault();
      choose((current + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      popup.close();
    }
  });
  popup.addEventListener('click', e => {
    if (e.target === popup) popup.close();
  });
  popup.addEventListener('close', () => popup.remove());
  document.body.append(popup);
  popup.showModal();
  input.focus();
  search();
}
