import {BufferTarget, CanvasSource, Mp4OutputFormat, Output, Quality, canEncodeVideo} from 'mediabunny';

export type RecordingPlan = Readonly<{
  width: number;
  height: number;
  fps: number;
  frameCount: number;
  durationSeconds: number;
  lastSampleSeconds: number;
}>;
export type FrameContext = Readonly<{
  frameIndex: number;
  timestampSeconds: number;
  durationSeconds: number;
  plan: RecordingPlan;
  signal: AbortSignal;
}>;
export type FrameImage =
  | {canvas: HTMLCanvasElement | OffscreenCanvas}
  | {rgba: Uint8Array | Uint8ClampedArray; width: number; height: number};
export type RenderedFrame = Readonly<{
  frameIndex: number;
  timestampSeconds: number;
  image: FrameImage;
  /** Raw numeric results, before palette mapping, normalization or video compression. */
  stats?: Readonly<Record<string, number | null>>;
}>;
export type NumericRow = Readonly<{
  frameIndex: number;
  timestampSeconds: number;
  stats: Readonly<Record<string, number | null>>;
}>;
export type RecordingProgress = Readonly<{
  phase: 'checking' | 'rendering' | 'encoding' | 'finalizing' | 'complete';
  completedFrames: number;
  totalFrames: number;
}>;
export type RecordingOptions = {
  durationSeconds: number;
  fps?: number;
  width?: number;
  height?: number;
  signal?: AbortSignal;
  renderFrame: (context: FrameContext) => Promise<RenderedFrame>;
  /** Called in frame order. Keep scientific data separate from the compressed video. */
  onFrame?: (row: NumericRow) => void | Promise<void>;
  onProgress?: (progress: RecordingProgress) => void;
};

const MAX_FRAMES = 3000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

export function makeRecordingPlan(
  options: Pick<RecordingOptions, 'durationSeconds' | 'fps' | 'width' | 'height'>,
): RecordingPlan {
  const {durationSeconds, fps = 25, width = 640, height = 480} = options;
  if (!Number.isInteger(fps) || fps < 1 || fps > 60)
    throw new Error('Frame rate must be an integer from 1 to 60.');
  for (const [label, value, maximum] of [
    ['Width', width, 640],
    ['Height', height, 480],
  ] as const) {
    if (!Number.isInteger(value) || value < 2 || value > maximum || value % 2 !== 0) {
      throw new Error(`${label} must be an even integer from 2 to ${maximum}.`);
    }
  }
  const frames = durationSeconds * fps;
  const frameCount = Math.round(frames);
  if (
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0 ||
    durationSeconds > 120 ||
    frameCount < 1 ||
    frameCount > MAX_FRAMES ||
    Math.abs(frames - frameCount) > 1e-8
  ) {
    throw new Error(
      'Choose a positive duration up to 120 seconds containing a whole number of frames, at most 3000 frames.',
    );
  }
  return Object.freeze({
    width,
    height,
    fps,
    frameCount,
    durationSeconds: frameCount / fps,
    lastSampleSeconds: (frameCount - 1) / fps,
  });
}

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? new DOMException('Recording cancelled.', 'AbortError');
}

/** Observes late promise rejection too. Cancellation cannot preempt synchronous tracing. */
function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void operation.catch(() => {});
    return Promise.reject(signal.reason ?? new DOMException('Recording cancelled.', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason ?? new DOMException('Recording cancelled.', 'AbortError'));
    signal.addEventListener('abort', aborted, {once: true});
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

/** Independently usable for numeric recordings when video encoding is unavailable. */
export async function visitRecordingFrames(
  plan: RecordingPlan,
  render: RecordingOptions['renderFrame'],
  consume: (frame: RenderedFrame, context: FrameContext) => Promise<void>,
  signal: AbortSignal,
  onFrame?: RecordingOptions['onFrame'],
): Promise<void> {
  for (let frameIndex = 0; frameIndex < plan.frameCount; frameIndex++) {
    checkAbort(signal);
    const context: FrameContext = Object.freeze({
      frameIndex,
      timestampSeconds: frameIndex / plan.fps,
      durationSeconds: 1 / plan.fps,
      plan,
      signal,
    });
    const frame = await abortable(render(context), signal);
    checkAbort(signal);
    if (frame.frameIndex !== frameIndex || frame.timestampSeconds !== context.timestampSeconds) {
      throw new Error(
        `Stale or mis-timed detector frame: expected frame ${frameIndex} at ${context.timestampSeconds} s.`,
      );
    }
    const stats = Object.freeze({...frame.stats});
    for (const [key, value] of Object.entries(stats)) {
      if (value !== null && (typeof value !== 'number' || !Number.isFinite(value)))
        throw new Error(`Invalid numeric result: ${key}.`);
    }
    await abortable(consume(frame, context), signal);
    checkAbort(signal);
    if (onFrame)
      await abortable(
        Promise.resolve(
          onFrame(Object.freeze({frameIndex, timestampSeconds: context.timestampSeconds, stats})),
        ),
        signal,
      );
    // Let input/cancel events run; wall-clock delays never alter simulation timestamps.
    await abortable(new Promise<void>(resolve => setTimeout(resolve, 0)), signal);
  }
}

function makeCanvas(plan: RecordingPlan): HTMLCanvasElement | OffscreenCanvas {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(plan.width, plan.height);
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = plan.width;
    canvas.height = plan.height;
    return canvas;
  }
  throw new Error('Canvas rendering is unavailable in this environment.');
}

function drawFrame(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  image: FrameImage,
  plan: RecordingPlan,
): void {
  const context = canvas.getContext('2d', {alpha: false}) as
    CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!context) throw new Error('A 2D canvas is required to export detector video.');
  const input = 'canvas' in image ? image.canvas : image;
  if (input.width !== plan.width || input.height !== plan.height)
    throw new Error(`Render each detector frame at ${plan.width} × ${plan.height}; dimensions changed.`);
  context.fillStyle = '#000';
  context.fillRect(0, 0, plan.width, plan.height);
  if ('canvas' in image) context.drawImage(image.canvas, 0, 0);
  else {
    if (image.rgba.length !== plan.width * plan.height * 4)
      throw new Error('Detector RGBA buffer has the wrong length.');
    const rgba = new Uint8ClampedArray(image.rgba.length);
    rgba.set(image.rgba);
    context.putImageData(new ImageData(rgba, plan.width, plan.height), 0, 0);
  }
}

/**
 * Offline H.264/MP4 export: N awaited traces become N timed frames, without real-time capture.
 * No Blob is returned on cancellation, stale data, encoder failure or an output-size violation.
 */
export async function exportDetectorVideo(
  options: RecordingOptions,
): Promise<{blob: Blob; plan: RecordingPlan}> {
  const plan = makeRecordingPlan(options);
  const controller = new AbortController();
  const signal = controller.signal;
  const forwardAbort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) forwardAbort();
  options.signal?.addEventListener('abort', forwardAbort, {once: true});
  const report = (phase: RecordingProgress['phase'], completedFrames: number) =>
    options.onProgress?.({phase, completedFrames, totalFrames: plan.frameCount});
  let output: Output | undefined;
  let bytesWritten = 0;
  let encodedBytes = 0;
  let encodedFrames = 0;
  let successful = false;
  try {
    checkAbort(signal);
    report('checking', 0);
    if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
      throw new Error(
        'This browser cannot encode detector MP4 video. WebCodecs video encoding is required; numeric recording can still be exported.',
      );
    }
    const quality = new Quality({bitrate: 2_000_000});
    const supported = await abortable(
      canEncodeVideo('avc', {width: plan.width, height: plan.height, quality, latencyMode: 'quality'}),
      signal,
    );
    if (!supported)
      throw new Error(
        'H.264 encoding at this size is unavailable in this browser. No video was produced; numeric recording remains available.',
      );
    const canvas = makeCanvas(plan);
    const target = new BufferTarget();
    target.on('write', ({end}) => {
      bytesWritten = Math.max(bytesWritten, end);
      if (bytesWritten > MAX_OUTPUT_BYTES && !signal.aborted)
        controller.abort(new Error('Video exceeded the 64 MiB export limit. Reduce its duration.'));
    });
    output = new Output({target, format: new Mp4OutputFormat({fastStart: 'in-memory'})});
    const source = new CanvasSource(canvas, {
      codec: 'avc',
      quality,
      latencyMode: 'quality',
      keyFrameInterval: 2,
      sizeChangeBehavior: 'deny',
      onEncodedPacket: packet => {
        encodedFrames++;
        encodedBytes += packet.data.byteLength;
        if (encodedBytes > MAX_OUTPUT_BYTES && !signal.aborted)
          controller.abort(new Error('Video exceeded the 64 MiB export limit. Reduce its duration.'));
      },
    });
    output.addVideoTrack(source, {frameRate: plan.fps, maximumPacketCount: plan.frameCount});
    await abortable(output.start(), signal);
    await visitRecordingFrames(
      plan,
      async context => {
        report('rendering', context.frameIndex);
        return options.renderFrame(context);
      },
      async (frame, context) => {
        drawFrame(canvas, frame.image, plan);
        report('encoding', context.frameIndex);
        await source.add(context.timestampSeconds, context.durationSeconds, {
          keyFrame: context.frameIndex === 0,
        });
      },
      signal,
      async row => {
        await options.onFrame?.(row);
        report('encoding', row.frameIndex + 1);
      },
    );
    report('finalizing', plan.frameCount);
    await abortable(output.finalize(), signal);
    checkAbort(signal);
    if (encodedFrames !== plan.frameCount)
      throw new Error(
        `The encoder returned ${encodedFrames} of ${plan.frameCount} frames. No complete video was produced.`,
      );
    if (!target.buffer || target.buffer.byteLength === 0)
      throw new Error('The encoder produced an empty video.');
    if (target.buffer.byteLength > MAX_OUTPUT_BYTES)
      throw new Error('Video exceeded the 64 MiB export limit. Reduce its duration.');
    const blob = new Blob([target.buffer], {type: 'video/mp4'});
    report('complete', plan.frameCount);
    successful = true;
    return {blob, plan};
  } finally {
    options.signal?.removeEventListener('abort', forwardAbort);
    if (output && !successful) {
      // Mediabunny cannot cancel a finalize already in progress; it cleans up after that flush.
      await output.cancel().catch(() => {});
    }
  }
}

export function recordingCsv(
  rows: readonly NumericRow[],
  columns: readonly {key: string; label: string}[],
): string {
  const escape = (value: string) => `"${value.replaceAll('"', '""')}"`;
  const header = ['frame_index', 'time_s', ...columns.map(column => column.label)].map(escape).join(',');
  const records = rows.map(row =>
    [row.frameIndex, row.timestampSeconds, ...columns.map(({key}) => row.stats[key] ?? '')].join(','),
  );
  return [header, ...records].join('\r\n') + '\r\n';
}
