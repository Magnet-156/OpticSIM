import {prepareBeamLegs, type BeamLegData} from './optics/beam-legs.ts';
import {buildBeamDrawing, type BeamDrawOptions} from './beam-drawing.ts';
import {compileBeamDrawing, paintBeam} from './beam-raster.ts';
let data: BeamLegData | null = null,
  prepared: ReturnType<typeof prepareBeamLegs> | null = null,
  source = '',
  key = '',
  compiled: ReturnType<typeof compileBeamDrawing> = [];
const canvas = new OffscreenCanvas(1, 1),
  scratchCanvas = new OffscreenCanvas(1, 1);
// These buffers are copied to another surface. Software backing avoids Safari's
// repeated GPU synchronization for each translucent face group.
const ctx = canvas.getContext('2d', {willReadFrequently: true}),
  scratch = scratchCanvas.getContext('2d', {willReadFrequently: true});
self.onmessage = (event: MessageEvent) => {
  const m = event.data;
  try {
    if (m.type === 'data') {
      data = m.data;
      prepared = null;
      key = '';
      return;
    }
    if (m.type !== 'render') return;
    if (!ctx || !scratch || !data) throw new Error('Beam canvas unavailable');
    const options: BeamDrawOptions = m.options,
      camera = m.frame.raster;
    if (!prepared || source !== options.source) {
      prepared = prepareBeamLegs(data, options.source);
      source = options.source;
      key = '';
    }
    const next = JSON.stringify([options, camera.basis, camera.origin]);
    if (next !== key) {
      compiled = compileBeamDrawing(buildBeamDrawing(prepared, data, options, camera.basis, camera.origin));
      key = next;
    }
    paintBeam(ctx, scratch, compiled, camera);
    const bitmap = canvas.transferToImageBitmap();
    self.postMessage(
      {type: 'frame', id: m.id, revision: m.revision, frame: m.frame, bitmap},
      {transfer: [bitmap]},
    );
  } catch (e) {
    self.postMessage({type: 'error', message: String(e)});
  }
};
self.postMessage({type: 'ready'});
