// Preserve the engine's compatibility review for both local upload and direct-path opening.
import {state, call, setDesign, log, change} from './store.js';
import {h, download, pickFile, readText, toast, dialog} from './ui.js';

const safeName = () => (state.description?.name || 'design').replace(/[^\w.-]+/g, '_');
export async function guarded(fn) {
  try {
    await fn();
  } catch (error) {
    toast(`${error.message}${error.hint ? ` — ${error.hint}` : ''}`, true);
  }
}

/** Another design becomes the current one (new, opened or imported): not a version of the one before. */
const openDesign = handle => change(() => setDesign(handle, {opened: true}));
export async function newDesign(preset, settings = {}) {
  const handle = await call('create', {preset}, `new ${preset}`);
  const document = typeof settings === 'function' ? settings(handle.description) : settings;
  await openDesign({...handle, document});
}
export async function openFile(dropped) {
  const file = dropped ?? (await pickFile('.zmx,.ZMX,.json,.optics.json'));
  if (!file) return;
  const text = await readText(file);
  if (/\.zmx$/i.test(file.name)) {
    try {
      const r = await call('load', {text, filename: file.name}, `open ${file.name}`);
      await openDesign(r.design);
      showAudit(r.audit, file.name);
    } catch (error) {
      const blocking = error.details?.blocking ?? error.details?.issues;
      if (error.code !== 'PHYSICS_REJECTED' || !blocking) throw error;
      const choice = await dialog(
        `${file.name} has records the engine does not model`,
        h(
          'div',
          {},
          h(
            'p',
            {class: 'note'},
            'These records stay blocking until you review them. "non-optical" accepts records with no effect on geometric rays.',
          ),
          h(
            'div',
            {class: 'log', style: 'max-height:240px;overflow:auto'},
            (Array.isArray(blocking) ? blocking : [blocking])
              .slice(0, 60)
              .map(b =>
                h(
                  'div',
                  {},
                  typeof b === 'string'
                    ? b
                    : `${b.surface ?? b.scope ?? ''} ${b.record ?? ''} ${b.message ?? b.reason ?? JSON.stringify(b)}`,
                ),
              ),
          ),
        ),
        [
          ['Cancel', null],
          ['Open, allowing non-optical records', 'non-optical', true],
        ],
      );
      if (!choice) return;
      const r = await call(
        'load',
        {text, filename: file.name, allowRecords: ['non-optical']},
        `open ${file.name}`,
      );
      await openDesign(r.design);
      showAudit(r.audit, file.name);
    }
  } else await openDesign(await call('import', {text, filename: file.name}, `open ${file.name}`));
}
export async function openPath() {
  const path = h('input', {
    style: 'width:100%',
    'aria-label': 'Local file path',
    placeholder: '/path/to/design.zmx or .optics.json',
  });
  const choice = await dialog(
    'Open a design file from this computer',
    h(
      'div',
      {},
      h(
        'p',
        {class: 'note'},
        'Studio reads a local path. For a ZMX file, it also checks OWB_CATALOG_DIR/Glasscat or the file’s folder for glass catalogues.',
      ),
      path,
    ),
    [
      ['Cancel', null],
      ['Open', 'open', true],
    ],
  );
  if (choice !== 'open' || !path.value.trim()) return;
  const file = path.value.trim();
  try {
    const r = await call('load', {file}, `open ${file.split(/[\\/]/).pop()}`);
    await openDesign(r.design);
    showAudit(r.audit, file);
  } catch (error) {
    if (error.code !== 'PHYSICS_REJECTED') throw error;
    const ok = await dialog(
      'Unmodelled records',
      h(
        'p',
        {class: 'note'},
        `${error.message} Open while allowing records without an effect on geometric rays ("non-optical")?`,
      ),
      [
        ['Cancel', null],
        ['Open', 'yes', true],
      ],
    );
    if (!ok) return;
    const r = await call('load', {file, allowRecords: ['non-optical']}, 'open');
    await openDesign(r.design);
    showAudit(r.audit, file);
  }
}
function showAudit(audit, name) {
  const dropped = audit?.dropped?.length ?? 0,
    blocking = audit?.blocking?.length ?? 0;
  log(
    `${name}: ${dropped} records dropped${blocking ? `, ${blocking} blocking` : ''} (open Messages for the audit)`,
  );
  if (audit) log(JSON.stringify(audit, null, 1).slice(0, 4000));
}
export async function exportAs(format, extension, type) {
  const {designId, name} = await change(() => ({designId: state.designId, name: safeName()}));
  if (!designId) return;
  const r = await call('export', {designId, format}, `export ${format}`);
  download(name + extension, r.text, type);
}
