// Studio state: the current design handle and its description, undo/redo of
// handles, the selection, analysis results and the message log. Every engine
// call goes through call(), which tracks busy state and logs timings and errors.
// The server keeps the designs: handles the page drops are released to it.
const token = document.querySelector('meta[name=studio-token]')?.content ?? '';
export const getToken = () => token;
const UNDO_STEPS = 150;

export class EngineError extends Error {
  constructor(error) {
    super(error?.message ?? String(error));
    this.code = error?.code;
    this.hint = error?.hint;
    this.details = error?.details;
  }
}

export const state = {
  designId: null,
  description: null,
  // All revisions of one open design share the same panel settings. History keeps the object
  // alive across undo and redo, then lets it go along with the last revision.
  document: {},
  undo: [],
  redo: [],
  selected: null,
  results: {},
  log: [],
  busy: 0,
  busyLabel: '',
  lastMs: null,
};
const listeners = new Set();
export const subscribe = fn => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
export const emit = (kind, detail) => {
  for (const fn of listeners) fn(kind, detail);
};

export function log(text, level = 'info') {
  state.log.push({time: new Date(), text, level});
  if (state.log.length > 500) state.log.shift();
  emit('log');
}

const post = (operation, args) =>
  fetch('api/run', {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-studio-token': token},
    body: JSON.stringify({operation, args}),
  }).then(response => response.json());

/** One engine operation through the studio server. */
export async function call(operation, args = {}, label = operation) {
  state.busy++;
  state.busyLabel = label;
  emit('busy');
  try {
    const reply = await post(operation, args);
    state.lastMs = reply.ms;
    if (!reply.ok) {
      log(
        `${label}: ${reply.error?.code ?? 'ERROR'} ${reply.error?.message ?? ''}${reply.error?.hint ? `\n  hint: ${reply.error.hint}` : ''}`,
        'error',
      );
      throw new EngineError(reply.error);
    }
    log(`${label}: ${reply.ms.toFixed(0)} ms`);
    for (const w of reply.result?.warnings ?? []) if (typeof w === 'string') log(`${label}: ${w}`, 'warn');
    return reply.result;
  } catch (error) {
    if (!(error instanceof EngineError)) log(`${label}: ${error.message}`, 'error');
    throw error;
  } finally {
    state.busy--;
    emit('busy');
  }
}

export const mode = () => (state.description?.mode === 'NSC' ? 'NSC' : 'SEQ');

/** The design handles in a result: the server returns a result's designs as {designId, description}. */
const handlesIn = data =>
  data && typeof data === 'object'
    ? Object.values(data)
        .filter(value => value && typeof value === 'object' && typeof value.designId === 'string')
        .map(value => value.designId)
    : [];

/** Give design handles back to the server. Those the page still refers to (the current design, undo
 * and redo steps, results) are kept, so the server never has to drop a design the page can still
 * reach. Nothing waits for the reply: a handle that is not released only takes up room there. */
export function release(ids) {
  const kept = new Set([
    state.designId,
    ...[...state.undo, ...state.redo].map(step => step.designId),
    ...Object.values(state.results).flatMap(result => handlesIn(result?.data)),
  ]);
  const dropped = [...new Set(ids)].filter(id => id && !kept.has(id));
  if (dropped.length) post('release', {designIds: dropped}).catch(() => {});
}

/** Keep an analysis or search result; design handles of the result it replaces are released. */
export function setResult(id, result) {
  const replaced = handlesIn(state.results[id]?.data);
  state.results[id] = result;
  release(replaced);
}

const step = () => ({designId: state.designId, description: state.description, document: state.document});

/** Make a design handle current. record: keep the previous one for undo. opened: the handle is
 * another design (new, opened or imported), not a later version of the current one. */
export function setDesign(handle, {record = true, opened = false} = {}) {
  const dropped = [];
  if (record && state.designId) {
    state.undo.push(step());
    dropped.push(...state.redo.map(next => next.designId));
    state.redo = [];
    while (state.undo.length > UNDO_STEPS) dropped.push(state.undo.shift().designId);
  }
  const modeChanged = state.description?.mode !== handle.description?.mode;
  state.designId = handle.designId;
  state.description = handle.description;
  if (opened) state.document = handle.document ?? {};
  else if (handle.document !== undefined) state.document = handle.document; // an undo or redo step
  if (modeChanged) state.selected = null;
  release(dropped);
  emit('design');
}

let changes = Promise.resolve();
/** Run a change of the current design after the ones already under way. A change made before the
 * reply to an earlier one then starts from that one's result, not from the design both began with. */
export function change(make) {
  const made = changes.then(make);
  changes = made.catch(() => {});
  return made;
}

/** Apply an edit list to the current design (one undo step). Use a function for edits that
 * replace an entire array, so it is read after earlier queued cell changes have landed.
 * Resolves with the new handle and the description the edit was applied to. */
export const edit = (edits, label = 'edit') => change(() => applyEdit(edits, label));

/** HTTP fallback shared with live commits. Only call inside change(). */
export async function applyEdit(edits, label) {
  const before = state.description;
  const updates = typeof edits === 'function' ? edits(before) : edits;
  const handle = await call('edit', {designId: state.designId, edits: updates}, label);
  setDesign(handle);
  return {...handle, before};
}

export function undo() {
  const previous = state.undo.pop();
  if (!previous) return;
  state.redo.push(step());
  setDesign(previous, {record: false});
}
export function redo() {
  const next = state.redo.pop();
  if (!next) return;
  state.undo.push(step());
  setDesign(next, {record: false});
}

export function select(selection) {
  state.selected = selection;
  emit('select');
}
