// Small DOM helpers: element builder, committed inputs, tables, downloads,
// toasts and dialogs.

/** h('div', {class, onClick, ...}, children...) */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (key.startsWith('on') && typeof value === 'function')
      el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'class') el.className = value;
    else if (key === 'style') el.style.cssText = value;
    else if (key === 'value') el.value = value;
    else if (key === 'checked' || key === 'disabled' || key === 'selected') el[key] = Boolean(value);
    else if (value !== false && value !== null && value !== undefined)
      el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity))
    if (child !== null && child !== undefined && child !== false)
      el.append(child instanceof Node ? child : String(child));
  return el;
}
/** Append children, skipping null, undefined and false (DOM append would print them). */
export const put = (el, ...children) => {
  for (const c of children.flat(Infinity))
    if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
};
export const clear = (el, ...children) => {
  el.replaceChildren();
  for (const c of children.flat(Infinity))
    if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
};

/** Numbers for display: ∞ for infinities, 6 significant digits. */
export function fmt(value, digits = 6) {
  if (value === 'Infinity' || value === Infinity) return '∞';
  if (value === -Infinity) return '-∞';
  if (typeof value !== 'number') return value === null || value === undefined ? '—' : String(value);
  if (!Number.isFinite(value)) return '—';
  if (value !== 0 && (Math.abs(value) < 1e-4 || Math.abs(value) >= 1e7))
    return value.toExponential(digits - 2);
  return String(Number(value.toPrecision(digits)));
}
export const pct = (value, digits = 2) =>
  typeof value === 'number' && Number.isFinite(value) ? `${(100 * value).toFixed(digits)} %` : '—';

/** A number field that commits on Enter or blur and reverts on Escape. An emptied field, like text
 * that is not a number, goes back to the value it had: empty is not zero. */
export function numberInput(value, onCommit, {infinity = false, cls = 'num', title, width, key} = {}) {
  const show = v => fmt(v, 10);
  const input = h('input', {
    class: cls,
    value: show(value),
    title,
    inputmode: 'decimal',
    style: width ? `width:${width}` : '',
    'data-key': key,
  });
  const commit = () => {
    const text = input.value.trim().toLowerCase();
    if (text === show(value).toLowerCase()) return;
    const next =
      infinity && ['∞', 'inf', 'infinity'].includes(text) ? 'Infinity' : text === '' ? NaN : Number(text);
    if (next !== 'Infinity' && !Number.isFinite(next)) {
      input.value = show(value);
      return;
    }
    const typed = input.value;
    onCommit(next);
    // A settings control may clamp or round its own display without a redraw.
    value = input.value !== typed && Number.isFinite(Number(input.value)) ? Number(input.value) : next;
    input.value = show(value);
  };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') input.blur();
    if (e.key === 'Escape') {
      input.value = show(value);
      input.blur();
    }
  });
  input.addEventListener('blur', commit);
  return input;
}
export function textInput(value, onCommit, {cls = '', title, placeholder, key} = {}) {
  const input = h('input', {class: cls, value: value ?? '', title, placeholder, 'data-key': key});
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') input.blur();
    if (e.key === 'Escape') {
      input.value = value ?? '';
      input.blur();
    }
  });
  input.addEventListener('blur', () => {
    if (input.value !== (value ?? '')) {
      onCommit(input.value);
      value = input.value;
    }
  });
  return input;
}
export function selectInput(options, value, onChange, attrs = {}) {
  const el = h(
    'select',
    attrs,
    options.map(o => {
      const [v, label] = Array.isArray(o) ? o : [o, o];
      return h('option', {value: v, selected: String(v) === String(value)}, label);
    }),
  );
  el.addEventListener('change', () => onChange(el.value));
  return el;
}
export const field = (label, control) => [h('label', {}, label), control];

export function table(headers, rows, cls = 'results') {
  return h(
    'table',
    {class: cls},
    h(
      'thead',
      {},
      h(
        'tr',
        {},
        headers.map(c =>
          h(
            'th',
            {
              class: /^[#\d]|mm|%|µm|W|RMS|EFL|BFL|power|value|rms|min|max|delta|change/i.test(c)
                ? 'num'
                : '',
            },
            c,
          ),
        ),
      ),
    ),
    h(
      'tbody',
      {},
      rows.map(r =>
        h(
          'tr',
          {},
          r.map(c =>
            c instanceof Node
              ? h('td', {}, c)
              : h(
                  'td',
                  {class: typeof c === 'number' ? 'num' : ''},
                  typeof c === 'number' ? fmt(c) : (c ?? '—'),
                ),
          ),
        ),
      ),
    ),
  );
}
export const kv = pairs =>
  h(
    'div',
    {class: 'kv'},
    pairs
      .filter(Boolean)
      .flatMap(([k, v]) => [
        h('div', {}, k),
        h('div', {class: typeof v === 'number' ? 'mono' : ''}, typeof v === 'number' ? fmt(v) : (v ?? '—')),
      ]),
  );

export function download(name, text, type = 'text/plain') {
  const url = URL.createObjectURL(new Blob([text], {type}));
  const a = h('a', {href: url, download: name});
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** Read a picked file as text; UTF-16 files (with a byte-order mark) are decoded as such. */
export async function readText(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  return new TextDecoder('utf-8').decode(bytes);
}
export function pickFile(accept) {
  return new Promise(resolve => {
    const input = h('input', {type: 'file', accept, style: 'display:none'});
    input.addEventListener('cancel', () => {
      resolve(null);
      input.remove();
    });
    input.addEventListener('change', () => {
      resolve(input.files[0] ?? null);
      input.remove();
    });
    document.body.append(input);
    input.click();
  });
}

let toastTimer;
export function toast(message, error = false) {
  document.querySelector('.toast')?.remove();
  const el = h('div', {class: `toast${error ? ' err' : ''}`, role: error ? 'alert' : 'status'}, message);
  document.body.append(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), error ? 9000 : 3500);
}

/** A modal dialog; resolves with the value of the pressed action (null on Escape). */
export function dialog(title, body, actions = [['Close', null]]) {
  return new Promise(resolve => {
    const d = h(
      'dialog',
      {'aria-label': title},
      h('h3', {}, title),
      body,
      h(
        'div',
        {class: 'actions'},
        actions.map(([label, value, primary]) =>
          h(
            'button',
            {
              class: primary ? 'primary' : '',
              onClick: () => {
                d.close();
                resolve(value);
              },
            },
            label,
          ),
        ),
      ),
    );
    d.addEventListener('cancel', () => resolve(null));
    d.addEventListener('close', () => d.remove());
    document.body.append(d);
    d.showModal();
  });
}
