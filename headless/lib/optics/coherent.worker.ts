import {coherentMichelson} from './coherent-michelson.ts';
self.onmessage = ({data}) => {
  const {id, scene} = data;
  try {
    const start = performance.now(),
      result = coherentMichelson(scene);
    self.postMessage({id, result, elapsedMs: performance.now() - start});
  } catch (e) {
    self.postMessage({id, error: e instanceof Error ? e.message : String(e)});
  }
};
