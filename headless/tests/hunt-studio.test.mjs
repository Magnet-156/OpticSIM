// Regression tests for the December 2026 bug hunt: the Studio page and its
// server (U1-U9). The page's own modules (store.js, ui.js, plot.js and the
// panels) run here on a small stand-in for the DOM. Unless a test supplies
// canned replies, their requests go to a real Studio server over HTTP.
import test, {after, beforeEach} from 'node:test';
delete process.env.OWB_CATALOG_DIR;
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {Workbench} from '../headless/api.mjs';
import {StudioSession, startStudio} from '../headless/studio/server.mjs';

// ---- A stand-in for the DOM: enough for the page's modules to build and
// ---- re-render their panels, and for a test to press what they built.
class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.style = {};
    this.dataset = {};
    this.listeners = {};
    this.attrs = {};
    this.value = '';
    this.className = '';
    this.classList = {toggle() {}, add() {}, remove() {}};
  }
  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }
  fire(type, key) {
    const event = {target: this, currentTarget: this, key, preventDefault() {}, stopPropagation() {}};
    for (const fn of this.listeners[type] ?? []) fn(event);
  }
  setAttribute(key, value) {
    this.attrs[key] = value;
  }
  append(...children) {
    this.children.push(...children);
  }
  replaceChildren(...children) {
    this.children = children;
  }
  remove() {}
  focus() {}
  blur() {
    this.fire('blur');
  }
  click() {
    if (!this.disabled) this.fire('click');
  }
  /** A canvas keeps the image painted on it. */
  getContext() {
    return {
      createImageData: (width, height) => ({width, height, data: new Uint8ClampedArray(4 * width * height)}),
      putImageData: image => {
        this.image = image;
      },
    };
  }
  get text() {
    return this.children.map(c => (typeof c === 'string' ? c : c.text)).join('');
  }
  /** Descendants that satisfy the test, in document order. */
  all(wanted, found = []) {
    for (const child of this.children)
      if (child instanceof El) {
        if (wanted(child)) found.push(child);
        child.all(wanted, found);
      }
    return found;
  }
}
const toasts = [];
const pageBody = new El('body');
pageBody.append = el => {
  if (el.className.startsWith('toast')) toasts.push(el.text);
};
const stored = new Map();
globalThis.Node = El;
globalThis.window = globalThis;
globalThis.document = {
  createElement: tag => new El(tag),
  createElementNS: (_, tag) => new El(tag),
  querySelector: selector => (selector.startsWith('meta') ? {content: 'replaced per server'} : null),
  querySelectorAll: () => [],
  addEventListener() {},
  dispatchEvent() {},
  body: pageBody,
};
globalThis.localStorage = {
  getItem: key => stored.get(key) ?? null,
  setItem: (key, value) => void stored.set(key, String(value)),
};
// A toast removes itself after some seconds: that must not keep the test process alive.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => {
  const timer = realSetTimeout(fn, ms, ...rest);
  if (ms >= 1000) timer.unref();
  return timer;
};

// ---- The page's fetch: a real Studio server, or canned replies.
const realFetch = globalThis.fetch;
const calls = [];
let backend;
globalThis.fetch = (url, init) => {
  const {operation, args} = JSON.parse(init.body);
  calls.push({operation, args});
  return backend(url, init, operation, args);
};
const wb = new Workbench({pythonWorkers: 1});
const servers = [],
  folders = [];
/** A Studio server on a free port and the page's fetch for it. */
async function serve() {
  const studio = await startStudio(wb, {port: 0});
  servers.push(studio);
  const html = await (await realFetch(studio.url)).text();
  const token = html.match(/name="studio-token" content="([0-9a-f]+)"/)[1];
  return {
    studio,
    fetch: (url, init) =>
      realFetch(studio.url + url, {...init, headers: {...init.headers, 'x-studio-token': token}}),
  };
}
/** Replies from a function (operation, args) => result; an error it throws is the engine's error. */
const canned = reply => async (url, init, operation, args) => {
  let answer;
  try {
    answer = {ok: true, ms: 1, result: await reply(operation, args)};
  } catch (error) {
    answer = {ok: false, ms: 1, error: {code: error.code ?? 'ERROR', message: error.message}};
  }
  return {json: async () => answer};
};
const main = await serve();
after(async () => {
  for (const studio of servers) await studio.close();
  await wb.close();
  for (const folder of folders) await rm(folder, {recursive: true, force: true});
});

const page = name => new URL(`../headless/studio/public/js/${name}`, import.meta.url).href;
const store = await import(page('store.js'));
const {state, call, edit, setDesign, undo} = store;
const {numberInput, textInput} = await import(page('ui.js'));
const {heatmap} = await import(page('plot.js'));
const {editorPanels} = await import(page('panels/editor.js'));
const {inspectorPanel} = await import(page('panels/inspector.js'));
const {analysisPanels} = await import(page('panels/analysis.js'));
const {searchPanels} = await import(page('panels/search.js'));
const {partsPanels} = await import(page('panels/parts.js'));
const panel = (list, id) => list.find(p => p.id === id);
const systemPanel = panel(editorPanels, 'system'),
  spotPanel = panel(analysisPanels, 'spot'),
  optimizePanel = panel(searchPanels, 'optimize'),
  partsPanel = panel(partsPanels, 'parts');

beforeEach(() => {
  Object.assign(state, {
    designId: null,
    description: null,
    undo: [],
    redo: [],
    selected: null,
    results: {},
    log: [],
    busy: 0,
    lastMs: null,
  });
  toasts.length = 0;
  calls.length = 0;
  backend = main.fetch;
});

const render = shown => {
  const body = new El('div');
  shown.render(body, {});
  return body;
};
/** Wait until the page has no engine call running or about to start. */
const settle = async () => {
  for (let quiet = 0; quiet < 3;) {
    await sleep(4);
    quiet = state.busy ? 0 : quiet + 1;
  }
};
const until = async (condition, what) => {
  for (let k = 0; k < 400; k++) {
    if (condition()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${what}`);
};
const button = (root, label) => root.all(e => e.tagName === 'BUTTON' && e.text === label)[0];
const inputNamed = (root, label) =>
  root.all(e => e.tagName === 'INPUT' && e.attrs['aria-label'] === label)[0];
/** The controls inside the label that starts with this text. */
const labelled = (root, label) =>
  root
    .all(e => e.tagName === 'LABEL' && e.children[0] === label)
    .flatMap(l => l.children.filter(c => c instanceof El));
/** Type into a field and leave it. */
const type = (input, text) => {
  input.value = text;
  input.fire(input.listeners.blur ? 'blur' : 'change');
};
const sent = operation => calls.filter(c => c.operation === operation).map(c => c.args);
const open = async preset => setDesign(await call('create', {preset}), {opened: true});

/** A parts folder: a doublet that can be used, and the same part with a glass nobody has. */
let partsFolder;
const library = () =>
  (partsFolder ??= (async () => {
    const folder = await mkdtemp(join(tmpdir(), 'owb-studio-parts-'));
    folders.push(folder);
    const doublet = await call('create', {preset: 'doublet'});
    const zmx = (await call('export', {designId: doublet.designId, format: 'zmx'})).text;
    await writeFile(join(folder, 'good.zmx'), zmx);
    await writeFile(join(folder, 'missing-glass.zmx'), zmx.replace(/N-F2/g, 'ZZGLASS9'));
    return folder;
  })());
/** Fill the parts search form (every field, so no test depends on another) and press Search. */
async function searchParts({folder, efl = ['', ''], diameter = ['', '']}) {
  const form = render(partsPanel);
  type(labelled(form, 'Folder')[0], folder);
  for (const i of [0, 1]) {
    type(labelled(form, 'EFL mm')[i], efl[i]);
    type(labelled(form, 'Ø mm')[i], diameter[i]);
  }
  button(form, 'Search').click();
  await settle();
  return render(partsPanel);
}

test('U1: the detector image has +y at the top, as its caption says', async () => {
  // Row 0 of a detector grid is the most negative y: it belongs at the bottom of the picture.
  const image = grid => heatmap(grid).image;
  // Red channel: 10 for the background, 240 at the peak.
  const lit = ({width, data}, row, column) => data[4 * (row * width + column)] > 100;
  const small = image([
    [1, 0],
    [0, 0],
    [0, 0],
  ]);
  assert.deepEqual([small.width, small.height], [2, 3]);
  assert.equal(lit(small, 2, 0), true, 'grid row 0 is painted on the bottom line');
  assert.equal(lit(small, 0, 0), false);
  assert.equal(lit(small, 2, 1), false);

  // With the engine: a source moved to x = +1.5, y = +3 lights the upper right of the picture.
  const start = await call('create', {preset: 'nsc-singlet'});
  const moved = await call('edit', {
    designId: start.designId,
    edits: [
      {target: 'object', id: 1, position: [1.5, 3, 0, 0, 0, 0]},
      {target: 'object', id: 3, position: [0, 0, 20, 0, 0, 0]},
    ],
  });
  const detector = (await call('trace', {designId: moved.designId, full: true, options: {seed: 1}}))
    .detectors[0];
  assert.ok(detector.centroid[0] > 0.5 && detector.centroid[1] > 1, `centroid ${detector.centroid}`);
  const picture = image(detector.grid);
  let brightest = {value: -1};
  for (let row = 0; row < picture.height; row++)
    for (let column = 0; column < picture.width; column++) {
      const at = 4 * (row * picture.width + column),
        value = picture.data[at] + picture.data[at + 1]; // red + green rises along the colour scale
      if (value > brightest.value) brightest = {value, row, column};
    }
  assert.ok(brightest.row < picture.height / 2, `brightest pixel on line ${brightest.row} from the top`);
  assert.ok(brightest.column > picture.width / 2, `brightest pixel in column ${brightest.column}`);
});

test('U2: removing a wavelength keeps the primary on the same wavelength', async () => {
  const removeWavelength = async row => {
    render(systemPanel)
      .all(e => e.tagName === 'BUTTON' && e.attrs.title === 'Remove')
      [row].click();
    await settle();
  };
  const primary = () => state.description.wavelengths[state.description.primary].value;
  await open('doublet');
  assert.equal(primary(), 0.5875618);
  await removeWavelength(0); // one before the primary: its index moves down with it
  assert.deepEqual(
    state.description.wavelengths.map(w => w.value),
    [0.5875618, 0.6562725],
  );
  assert.equal(primary(), 0.5875618);
  await removeWavelength(1); // one after it
  assert.equal(primary(), 0.5875618);
  assert.deepEqual(toasts, []);

  // The primary itself: the first remaining wavelength takes over and the page says so.
  await open('doublet');
  await removeWavelength(1);
  assert.deepEqual(
    state.description.wavelengths.map(w => w.value),
    [0.4861327, 0.6562725],
  );
  assert.equal(primary(), 0.4861327);
  assert.match(toasts.join('\n'), /primary.*0\.486133/i);
});

test("U3: the ray-aiming selector shows the design's value", async () => {
  const selector = () =>
    render(systemPanel)
      .all(e => e.tagName === 'SELECT')
      .find(s => s.children.some(o => o.value === 'robust'));
  const shown = () => selector().children.find(o => o.selected)?.value;
  const choose = async value => {
    type(selector(), value);
    await settle();
  };
  await open('singlet');
  assert.equal(shown(), 'paraxial');
  await choose('robust');
  assert.equal(state.description.aiming, 'robust');
  assert.equal(shown(), 'robust');
  await choose('paraxial');
  assert.equal(shown(), 'paraxial');
});

test('U4: an emptied number field keeps its value', () => {
  for (const typed of ['', '   ', 'abc']) {
    const committed = [];
    const input = numberInput(46.6333, v => committed.push(v));
    type(input, typed);
    assert.deepEqual(committed, [], `${JSON.stringify(typed)} commits nothing`);
    assert.equal(input.value, '46.6333');
  }
  const committed = [];
  type(
    numberInput(46.6333, v => committed.push(v)),
    ' 0 ',
  );
  assert.deepEqual(committed, [0], 'a typed zero is still a value');
});

test('U4: a reused input remembers its last commit and accepts the original value again', () => {
  for (const [make, original, next] of [
    [numberInput, 0, 3.5],
    [textInput, '', 'Stop'],
  ]) {
    const committed = [];
    const input = make(original, v => committed.push(v));
    type(input, String(next));
    input.blur();
    input.value = '7';
    input.fire('keydown', 'Escape');
    assert.equal(input.value, String(next));
    type(input, String(original));
    assert.deepEqual(committed, [next, original]);
  }
});

test('U4: an invalid entry resets to the number accepted by a settings control', () => {
  const committed = [];
  const input = numberInput(5, v => {
    committed.push(v);
    input.value = String(Math.min(v, 10));
  });
  type(input, '12');
  assert.equal(input.value, '10');
  input.blur();
  type(input, '');
  assert.equal(input.value, '10');
  assert.deepEqual(committed, [12]);
});

test('U4, U9: a coating by value needs a reflectance and goes on the faces the object has', async () => {
  /** Fill the "New coating by value" row of the selected object and press its button. */
  const addCoating = async (id, name, reflectance) => {
    store.select({kind: 'object', id});
    const body = render(inspectorPanel);
    type(body.all(e => e.attrs.placeholder === 'AR05')[0], name);
    type(body.all(e => e.attrs.placeholder === '0.005')[0], reflectance);
    body.all(e => e.tagName === 'BUTTON' && e.text.startsWith('Add and apply'))[0].click();
    await settle();
  };
  const coatings = id => state.description.objects.find(o => o.id === id).coatings;
  await open('nsc-singlet');
  await edit([{target: 'object', op: 'add', type: 'NSC_SPHE'}]);
  calls.length = 0;

  // No reflectance: nothing is sent (an empty box used to become R = 0, applied to the lens).
  for (const reflectance of ['', '  ', 'low']) await addCoating(2, 'AR05', reflectance);
  assert.deepEqual(sent('edit'), []);
  assert.equal(toasts.length, 3);
  assert.match(toasts[0], /reflectance/i);
  assert.deepEqual(coatings(2), []);

  // A lens: front and back.
  await addCoating(2, 'AR05', '0.005');
  assert.deepEqual(coatings(2), [
    {face: 1, name: 'AR05'},
    {face: 2, name: 'AR05'},
  ]);
  // A sphere has one face: the coating goes on it (it used to be defined and applied nowhere).
  await addCoating(4, 'AR10', '0.01');
  assert.deepEqual(coatings(4), [{face: 0, name: 'AR10'}]);
  assert.equal(toasts.length, 3, toasts.join('\n'));
});

test('U5: the session releases handles and holds an undo history with room to spare', async () => {
  const session = new StudioSession(wb);
  const first = await session.run('create', {preset: 'singlet'}),
    design = session.design(first.designId);
  // Two pages with 150 undo steps each, their current designs and some results.
  const ids = Array.from({length: 320}, () => session.retain(design).designId);
  assert.equal(session.design(first.designId), design, 'the oldest handle is still held');
  assert.deepEqual(await session.run('release', {designIds: [ids[0], ids[1], 'd0']}), {released: 2});
  assert.throws(() => session.design(ids[0]), {code: 'UNKNOWN_HANDLE'});
  assert.equal(session.design(ids[2]), design);
  await assert.rejects(session.run('release', {designIds: 'd3'}), {code: 'INVALID_REQUEST'});
});

test('U5: every undo step stays usable after a discarded redo branch', async () => {
  const own = await serve(),
    held = () => own.studio.session.designs.size;
  backend = own.fetch;
  const thickness = value => edit([{target: 'surface', id: 's2', thickness: value}]);
  await open('singlet');
  for (let k = 0; k < 150; k++) await thickness(40 + k * 0.01);
  for (let k = 0; k < 100; k++) undo();
  for (let k = 0; k < 100; k++) await thickness(50 + k * 0.01);
  assert.equal(state.undo.length, 150);
  // The page gave back the 100 designs of the redo branch it discarded.
  await until(() => held() <= 151, `the server to hold 151 designs (it holds ${held()})`);
  assert.equal(held(), 151);
  let steps = 0;
  while (state.undo.length) {
    undo();
    steps++;
    await call('export', {designId: state.designId, format: 'native'}); // UNKNOWN_HANDLE would throw
  }
  assert.equal(steps, 150);
  assert.equal(state.description.surfaces[2].thickness, 46.6333);

  // Steps that fall off the far end of the history are given back too.
  for (let k = 0; k < 160; k++) await thickness(60 + k * 0.01);
  assert.equal(state.undo.length, 150);
  await until(() => held() <= 151, `the server to hold 151 designs (it holds ${held()})`);
});

test('U5: a superseded result gives its best design back unless the page still uses it', async () => {
  const own = await serve(),
    holds = handle => own.studio.session.designs.has(handle.designId);
  backend = own.fetch;
  await open('singlet');
  const [a, b, c] = await Promise.all([1, 2, 3].map(() => call('create', {preset: 'doublet'})));
  const result = bestDesign => ({designId: state.designId, data: {improved: true, bestDesign}});
  store.setResult('optimize', result(a));
  store.setResult('optimize', result(b));
  await until(() => !holds(a), 'the first best design to be released');
  setDesign(b); // "Apply best design"
  store.setResult('optimize', result(c));
  await settle();
  await sleep(50);
  assert.equal(holds(b), true, 'the applied design is the current one');
  assert.equal(holds(c), true);
});

test('U6: a live analysis runs again after an error once the design changes', async () => {
  const description = {mode: 'SEQ', fields: [{x: 0, y: 0, weight: 1}]};
  backend = canned((operation, args) => {
    if (operation !== 'trace') return {};
    if (args.designId === 'broken') throw Object.assign(new Error('all rays lost'), {code: 'TRACE_FAILED'});
    return {
      metrics: {rms: 0.001, geometricRadius: 0.002, centroid: [0, 0], lost: 0, launched: 10},
      spots: [{wavelength: 0.55, points: [[0, 0]]}],
      fans: [],
    };
  });
  const traced = () => sent('trace').map(args => args.designId);
  setDesign({designId: 'broken', description}, {opened: true});
  render(spotPanel); // Live is on for the spot diagram: the first look runs it
  await settle();
  assert.match(render(spotPanel).text, /all rays lost/);
  await settle();
  assert.deepEqual(traced(), ['broken'], 'an error for the current design is not retried');
  setDesign({designId: 'repaired', description}); // the user repairs the design
  render(spotPanel);
  await settle();
  assert.deepEqual(traced(), ['broken', 'repaired']);
  const text = render(spotPanel).text;
  assert.doesNotMatch(text, /all rays lost|Out of date/);
  assert.match(text, /RMS radius/);
});

test('full trace source overrides follow the open design and can return to design values', async () => {
  const trace = panel(analysisPanels, 'trace');
  const rays = () => labelled(render(trace), 'Source 1 rays')[0];
  await open('nsc-singlet');
  const original = rays().value;
  type(rays(), '345');
  assert.equal(rays().value, '345');
  await open('nsc-singlet');
  assert.equal(rays().value, original);
  undo();
  assert.equal(rays().value, '345');
  button(render(trace), 'Use design rays').click();
  assert.equal(rays().value, original);
});

test('U7: the parts search sends a half-filled range and shows what it left out', async () => {
  const folder = await library();
  const efl = () => sent('library').at(-1).efl;

  // Only a minimum: sent as a range (it used to be dropped: "1 matches", a 51 mm doublet listed).
  let body = await searchParts({folder, efl: ['500', '']});
  assert.equal(efl()[0], 500);
  assert.ok(Number.isFinite(efl()[1]) && efl()[1] > 1e6, `open upper end, got ${efl()[1]}`);
  assert.match(body.text, /0 matches/);
  // The part with the unknown glass was not considered: the panel says so, with the reason.
  assert.match(body.text, /1 part not considered/);
  assert.match(body.text, /missing-glass\.zmx/);
  assert.match(body.text, /ZZGLASS9/);

  // Only a maximum.
  body = await searchParts({folder, efl: ['', '60']});
  assert.equal(efl()[1], 60);
  assert.ok(Number.isFinite(efl()[0]) && efl()[0] < -1e6, `open lower end, got ${efl()[0]}`);
  assert.match(body.text, /1 matches/);
  assert.equal(body.all(e => e.tagName === 'BUTTON' && e.text === 'Use').length, 1);

  // A diameter range works the same way; nothing filled sends no range.
  await searchParts({folder, diameter: ['5', '']});
  assert.equal(sent('library').at(-1).diameter[0], 5);
  assert.equal(sent('library').at(-1).efl, undefined);
  assert.deepEqual(toasts, []);

  // Text that is not a number is refused, not ignored.
  const before = sent('library').length;
  await searchParts({folder, efl: ['fifty', '']});
  assert.equal(sent('library').length, before);
  assert.match(toasts.join('\n'), /fifty/);
});

test('U8: a second edit made before the first reply applies on top of it', async () => {
  await open('doublet');
  const first = edit([{target: 'surface', id: 's1', radius: 40}], 'radius'),
    second = edit([{target: 'surface', id: 's2', thickness: 3}], 'thickness');
  await Promise.all([first, second]);
  const now = () => [state.description.surfaces[1].radius, state.description.surfaces[2].thickness];
  assert.deepEqual(now(), [40, 3]);
  assert.equal(state.undo.length, 2, 'each edit is its own undo step');
  undo();
  assert.deepEqual(now(), [40, 2]);
  undo();
  assert.deepEqual(now(), [30, 2]);

  // An edit the engine refuses does not hold up or undo the one after it.
  const refused = edit([{target: 'surface', id: 'no-such-surface', radius: 1}]),
    next = edit([{target: 'surface', id: 's1', radius: 45}]);
  await assert.rejects(refused, /No surface has ID/);
  await next;
  assert.deepEqual(now(), [45, 2]);
});

test('U8: adjacent wavelength and weight edits survive and undo separately', async () => {
  await open('doublet');
  const body = render(systemPanel);
  const wave = () => state.description.wavelengths[0];
  const original = {...wave()};
  type(inputNamed(body, 'Wavelength 1 (µm)'), '0.49');
  type(inputNamed(body, 'Wavelength 1, weight'), '2');
  await settle();
  assert.deepEqual(toasts, []);
  assert.deepEqual(wave(), {...original, value: 0.49, weight: 2});
  undo();
  assert.deepEqual(wave(), {...original, value: 0.49});
  undo();
  assert.deepEqual(wave(), original);
});

test('U8: adjacent object X and Y edits survive and undo separately', async () => {
  await open('nsc-singlet');
  const body = render(panel(editorPanels, 'objects'));
  const position = () => state.description.objects.find(o => o.id === 3).position;
  const original = [...position()];
  type(inputNamed(body, 'Object 3, X (mm)'), '1.5');
  type(inputNamed(body, 'Object 3, Y (mm)'), '-2');
  await settle();
  assert.deepEqual(toasts, []);
  assert.deepEqual(position(), original.with(0, 1.5).with(1, -2));
  undo();
  assert.deepEqual(position(), original.with(0, 1.5));
  undo();
  assert.deepEqual(position(), original);
});

test('U9: after "Place part" the new part is selected', async () => {
  const folder = await library();
  await open('nsc-singlet');
  button(await searchParts({folder}), 'Use').click();
  await settle();
  const place = async ({z, mount = {}}) => {
    const form = render(partsPanel);
    type(labelled(form, 'Z')[0], String(z));
    for (const [label, key] of [
      ['Outer Ø', 'outerDiameter'],
      ['Bore', 'bore'],
      ['Length', 'length'],
      ['Offset', 'offset'],
    ])
      type(labelled(form, label)[0], String(mount[key] ?? ''));
    const objects = state.description.objects.length;
    button(form, 'Place part').click();
    await settle();
    assert.deepEqual(toasts, []);
    return objects + 1; // the part's anchor is the first object it adds
  };
  let anchor = await place({z: 40, mount: {outerDiameter: 40, bore: 30, length: 12, offset: -1}});
  assert.equal(anchor, 4);
  assert.deepEqual(state.selected, {kind: 'object', id: 4});
  // A second part without a mount: its own anchor, not the frame of the mount placed before.
  anchor = await place({z: 80});
  assert.deepEqual(
    state.description.mounts.map(m => m.frame),
    [4],
  );
  assert.equal(state.description.objects.find(o => o.id === anchor).type, 'NSC_NULL');
  assert.deepEqual(state.selected, {kind: 'object', id: anchor});
});

test('U9: optimise rows and detector belong to one design; a stale result cannot be applied', async () => {
  backend = (url, init, operation, args) =>
    operation === 'optimize'
      ? canned(() => ({
          reason: 'canned',
          evaluations: 1,
          improved: true,
          objective: {unit: 'mm'},
          baseline: {value: 2, values: args.variables.map(() => 0)},
          best: {value: 1, values: args.variables.map(() => 0)},
          variables: args.variables,
          history: [],
          bestDesign: {designId: 'best', description: null},
        }))(url, init, operation, args)
      : main.fetch(url, init);
  /** The rows of the Variables table (its first column). */
  const variables = () =>
    render(optimizePanel)
      .all(e => e.tagName === 'TABLE' && e.className === 'grid')[0]
      .all(e => e.tagName === 'TD' && /^(object )?\w+ (radius|position\.\d)$/.test(e.text))
      .map(e => e.text);
  const addVariable = () => button(render(optimizePanel), 'Add').click(); // the first property offered
  const optimise = async () => {
    button(render(optimizePanel), 'Optimise').click();
    await settle();
    return sent('optimize').at(-1);
  };
  const apply = () => button(render(optimizePanel), 'Apply best design');

  await open('doublet');
  addVariable();
  assert.deepEqual(variables(), ['s1 radius']);
  let request = await optimise();
  assert.deepEqual(request.variables, [{target: 'surface', id: 's1', property: 'radius', min: 24, max: 36}]);
  assert.equal(apply().disabled, false);

  // Another design: it starts without the doublet's rows, and the doublet's result cannot be applied to it.
  await open('singlet');
  assert.deepEqual(variables(), []);
  assert.equal(apply().disabled, true);
  const before = sent('optimize').length;
  await optimise();
  assert.equal(sent('optimize').length, before, 'nothing to optimise yet');
  assert.match(toasts.at(-1), /at least one variable/);
  addVariable();
  request = await optimise();
  assert.deepEqual(request.variables, [{target: 'surface', id: 's1', property: 'radius', min: 40, max: 60}]);
  // An edit keeps the rows; going back to the doublet brings its rows back.
  await edit([{target: 'surface', id: 's2', thickness: 47}]);
  assert.deepEqual(variables(), ['s1 radius']);
  assert.equal(apply().disabled, true, 'the result is for the design before the edit');
  undo();
  assert.equal(apply().disabled, false);
  undo();
  assert.equal(state.description.name, 'Achromatic doublet');
  assert.deepEqual(variables(), ['s1 radius']);
  assert.deepEqual((await optimise()).variables[0].max, 36);

  // The detector of the objective: chosen for one design, not sent for the next.
  const detector = () => labelled(render(optimizePanel), 'Detector')[0].children.find(o => o.selected)?.value;
  await open('nsc-singlet');
  await edit([{target: 'object', op: 'add', type: 'NSC_DETE'}]); // detectors 3 and 4
  type(labelled(render(optimizePanel), 'Detector')[0], '4');
  addVariable();
  assert.equal((await optimise()).objective.detector, 4);
  assert.equal(detector(), 4);
  await open('nsc-singlet'); // its only detector is object 3
  assert.equal(detector(), 3);
  addVariable();
  request = await optimise();
  assert.equal(request.objective.detector, 3);
  assert.equal(request.variables.length, 1);
});
