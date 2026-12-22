// The session log retains the original error hints and import audits.
import {state} from '../store.js';
import {h, clear, selectInput} from '../ui.js';
import {icon} from '../icons.js';

function messageRow(entry) {
  const level = {error: 'Error', warn: 'Warning', info: 'Info'}[entry.level];
  return h(
    'li',
    {class: 'message ' + entry.level},
    h('time', {datetime: entry.time.toISOString()}, entry.time.toLocaleTimeString()),
    h('span', {class: 'message-level'}, level),
    h('span', {class: 'message-text'}, entry.text),
  );
}

export const messagesPanel = {
  id: 'messages',
  title: 'Messages',
  on: ['log'],
  always: true,
  flush: true,
  update(body) {
    this.refresh();
    return true;
  },
  render(body) {
    const list = h('ol', {class: 'messages-list', 'aria-label': 'Session messages', tabindex: 0});
    const filter = h('input', {
      type: 'search',
      placeholder: 'Filter messages…',
      'aria-label': 'Filter messages',
      onInput: () => this.refresh(),
    });
    const levels = selectInput(
      [
        ['all', 'All levels'],
        ['issues', 'Warnings and errors'],
        ['error', 'Errors'],
      ],
      'all',
      () => this.refresh(),
      {'aria-label': 'Message level'},
    );
    const count = h('span', {class: 'muted', role: 'status'});
    body.append(h('div', {class: 'messages-bar'}, icon('search'), filter, levels, count), list);
    const rows = new WeakMap();
    this.refresh = () => {
      const term = filter.value.trim().toLowerCase();
      const matches = state.log.filter(
        m =>
          (levels.value === 'all' ||
            (levels.value === 'issues' ? m.level !== 'info' : m.level === 'error')) &&
          m.text.toLowerCase().includes(term),
      );
      count.textContent = matches.length + ' of ' + state.log.length;
      const previous = list.scrollTop;
      clear(
        list,
        matches.length
          ? matches.reverse().map(m => {
              if (!rows.has(m)) rows.set(m, messageRow(m));
              return rows.get(m);
            })
          : h('li', {class: 'empty'}, state.log.length ? 'No matching messages.' : 'No messages yet.'),
      );
      if (previous) list.scrollTop = previous;
    };
    this.refresh();
  },
};
