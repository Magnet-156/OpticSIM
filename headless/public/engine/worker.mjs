import {prepareRuntime} from './bootstrap.mjs';
const status = message => postMessage({type: 'status', message});
let runtime;
const ready = (async () => {
  status('Starting WebAssembly… First load downloads the numerical libraries.');
  // Load after the same-origin worker starts: Safari can reject a cross-origin
  // static dependency in an isolated worker's initial module graph. Import
  // failures also reach the existing startup error handler here.
  const {loadPyodide} = await import('https://cdn.jsdelivr.net/pyodide/v0.29.3/full/pyodide.mjs');
  runtime = await loadPyodide({
    indexURL: 'https://cdn.jsdelivr.net/pyodide/v0.29.3/full/',
    stdout: () => {},
    stderr: () => {},
  });
  await prepareRuntime(runtime, new URL('.', import.meta.url).href.replace(/\/$/, ''), status);
  const source = await fetch(new URL('./bridge.py', import.meta.url));
  if (!source.ok) throw new Error('The optical adapter could not be loaded.');
  runtime.runPython(await source.text());
  postMessage({type: 'ready'});
})().catch(e => {
  postMessage({type: 'fatal', message: String(e)});
  throw e;
});
let queue = Promise.resolve();
self.onmessage = ({data}) => {
  queue = queue.then(async () => {
    try {
      await ready;
      runtime.globals.set('__request_json', JSON.stringify(data.payload));
      const result = runtime.runPython('run_request(json.loads(__request_json))');
      postMessage({type: 'result', id: data.id, result: JSON.parse(result)});
    } catch (e) {
      postMessage({type: 'error', id: data.id, message: String(e)});
    }
  });
};
