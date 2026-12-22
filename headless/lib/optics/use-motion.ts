'use client';
import {useEffect, useRef, useState} from 'react';
import type {Design} from './model';
import type {MotionFrame} from './motion-indicator';
import {motionDesign, motionDefaults, validateMotionSettings, type MotionSettings} from './motion';
import {componentFrame} from './component-placement';
import {coherentAssumptions} from './coherent-model';
import type {NumericRow} from './detector-video';

type Props = {
  design: Design;
  selection?: number[];
  onCancel?: () => void;
  options: any;
  trace: (design: Design, options: any) => Promise<any>;
  onBegin: () => void;
  onFrame: (design: Design, result: any, options: any) => void;
  onReset: () => void;
  onError: (message: string) => void;
};
const abortError = () => new DOMException('Motion cancelled.', 'AbortError');
/** One immutable scene and one awaited trace per frame. Never accumulate poses. */
export function useMotion(props: Props) {
  const latest = useRef(props);
  latest.current = props;
  const current = useRef<{abort: AbortController; base: Design; inFlight: boolean} | null>(null),
    pose = useRef<Design | null>(null);
  const displayFrame = useRef<MotionFrame | null>(null);
  const [state, setState] = useState({busy: false, recording: false, time: 0, rate: 0, status: 'Ready'});
  const [recording, setRecording] = useState<{
    video?: Blob;
    csv: Blob;
    manifest: Blob;
    frames: number;
  } | null>(null);
  const stop = () => {
    const session = current.current;
    if (session && !session.abort.signal.aborted) {
      session.abort.abort(abortError());
      if (session.inFlight) latest.current.onCancel?.();
    }
    setState(s => (s.busy ? {...s, status: 'Stopping…'} : s));
  };
  useEffect(() => {
    stop();
    pose.current = null;
    displayFrame.current = null;
    setRecording(null);
    setState(s => ({...s, time: 0, rate: 0}));
  }, [props.design]);
  useEffect(
    () => () => {
      current.current?.abort.abort(abortError());
    },
    [],
  );
  const check = (session: NonNullable<typeof current.current>) => {
    if (session.abort.signal.aborted || latest.current.design !== session.base || current.current !== session)
      throw abortError();
  };
  const startSession = (isRecording: boolean) => {
    if (current.current) throw new Error('Wait for the current motion frame to stop.');
    const p = latest.current,
      config = p.design.motion ?? motionDefaults(p.design, p.selection?.at(-1));
    const errors = validateMotionSettings(config, p.design);
    if (errors.length) throw new Error(errors[0]);
    const session = {abort: new AbortController(), base: p.design, inFlight: false};
    current.current = session;
    p.onBegin();
    setState(s => ({
      ...s,
      busy: true,
      recording: isRecording,
      status: isRecording ? 'Preparing recording…' : 'Calculating…',
    }));
    return {session, config, p, options: structuredClone(p.options)};
  };
  const calculate = async (run: ReturnType<typeof startSession>, time: number, publish = true) => {
    check(run.session);
    const design = motionDesign(run.session.base, run.config, time);
    run.session.inFlight = true;
    let result: any;
    try {
      result = await run.p.trace(design, run.options);
    } finally {
      run.session.inFlight = false;
    }
    check(run.session);
    if (publish) {
      displayFrame.current = {base: run.session.base, design, config: run.config, time};
      pose.current = design;
      run.p.onFrame(design, result, run.options);
      setState(s => ({...s, time, status: 'Preview'}));
    }
    return {design, result};
  };
  const finish = (session: NonNullable<typeof current.current>) => {
    if (current.current === session) {
      current.current = null;
      setState(s => ({
        ...s,
        busy: false,
        recording: false,
        status: session.abort.signal.aborted ? 'Stopped' : 'Ready',
      }));
    }
  };
  const failed = (e: unknown) => {
    if (!(e instanceof DOMException && e.name === 'AbortError'))
      latest.current.onError(e instanceof Error ? e.message : String(e));
  };
  const preview = async (singleTime?: number) => {
    let run: ReturnType<typeof startSession> | undefined;
    try {
      run = startSession(false);
      const start = performance.now(),
        offset = singleTime ?? (state.time >= run.config.duration ? 0 : state.time);
      let count = 0,
        rateStart = start;
      do {
        const tick = performance.now(),
          elapsed = offset + (tick - start) / 1000,
          time =
            singleTime ??
            (run.config.loop ? elapsed % run.config.duration : Math.min(elapsed, run.config.duration));
        await calculate(run, time);
        count++;
        const now = performance.now();
        if (now - rateStart >= 500) {
          const rate = (count * 1000) / (now - rateStart);
          setState(s => ({...s, rate}));
          rateStart = now;
          count = 0;
        }
        if (singleTime !== undefined || (!run.config.loop && time >= run.config.duration)) break;
        await new Promise(r =>
          setTimeout(r, Math.max(0, 1000 / run!.config.fps - (performance.now() - tick))),
        );
        check(run.session);
      } while (true);
    } catch (e) {
      if (
        !run ||
        (!run.session.abort.signal.aborted &&
          current.current === run.session &&
          latest.current.design === run.session.base)
      )
        failed(e);
    } finally {
      if (run) finish(run.session);
    }
  };
  const record = async (video: boolean) => {
    let run: ReturnType<typeof startSession> | undefined;
    try {
      run = startSession(true);
      setRecording(null);
      const api = await import('./detector-video'),
        rows: NumericRow[] = [],
        plan = api.makeRecordingPlan({durationSeconds: run.config.duration, fps: run.config.fps}),
        config = run.config;
      const detectorId =
        config.detectorObject ?? run.session.base.objects?.find(o => o.type === 'NSC_DETE')?.index;
      if (!detectorId) throw new Error('Add a detector before recording.');
      let fixedScale: number | undefined;
      const canvas = document.createElement('canvas');
      canvas.width = plan.width;
      canvas.height = plan.height;
      const ctx = canvas.getContext('2d')!;
      const raster = document.createElement('canvas');
      const start = performance.now();
      const renderFrame = async (context: {frameIndex: number; timestampSeconds: number}) => {
        const {design, result} = await calculate(run!, context.timestampSeconds);
        const d = result.detectors?.find((d: any) => d.object === detectorId);
        if (!d?.grid?.length) throw new Error(`Detector ${detectorId} has no output in this frame.`);
        const cols = d.grid[0].length,
          h = d.grid.length;
        fixedScale ??=
          d.displayMaxIrradiance ??
          Math.max(d.peakIrradiance || 0, (result.metrics?.inputPower || 1) / (d.width * d.height));
        raster.width = cols;
        raster.height = h;
        const rc = raster.getContext('2d')!,
          im = rc.createImageData(cols, h);
        for (let y = 0; y < h; y++)
          for (let x = 0; x < cols; x++) {
            const v = Math.max(0, Math.min(1, d.grid[y][x] / (fixedScale || 1))),
              j = ((h - 1 - y) * cols + x) * 4;
            im.data[j] = 255 * Math.max(0, 1.8 * v - 0.3);
            im.data[j + 1] = 255 * v * v;
            im.data[j + 2] = 255 * Math.min(1, 1.8 * v);
            im.data[j + 3] = 255;
          }
        rc.putImageData(im, 0, 0);
        ctx.fillStyle = '#0b1420';
        ctx.fillRect(0, 0, plan.width, plan.height);
        const scale = Math.min((plan.width - 32) / d.width, (plan.height - 90) / d.height),
          w = d.width * scale,
          height = d.height * scale;
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(raster, (plan.width - w) / 2, 45, w, height);
        ctx.fillStyle = '#e4edf6';
        ctx.font = '16px system-ui';
        ctx.fillText(`${d.name || 'Detector'} · ${context.timestampSeconds.toFixed(3)} s`, 16, 25);
        ctx.fillText(`${d.power.toPrecision(6)} W · fixed linear scale`, 16, plan.height - 28);
        ctx.font = '12px system-ui';
        ctx.fillText(
          `${d.width} × ${d.height} mm · ${design.coherent ? 'Ideal coherent model' : 'Radiometric ray trace'}`,
          16,
          plan.height - 9,
        );
        const frame = componentFrame(design, config.anchor),
          stats: Record<string, number | null> = {
            x_mm: frame.origin[0],
            y_mm: frame.origin[1],
            z_mm: frame.origin[2],
            scale_W_mm2: fixedScale!,
          };
        for (const det of result.detectors ?? []) {
          stats[`detector_${det.object}_W`] = det.power;
          if (det.coherent)
            stats[`detector_${det.object}_edge_difference_W`] = det.edgeQuadraturePowerDifferenceW;
        }
        for (const d of result.coherent?.detectors ?? []) {
          stats[`detector_${d.object}_phase_rad`] = d.centreRelativePhaseRadians;
          stats[`detector_${d.object}_fringe_ku_rad_mm`] = d.fringeWavevectorPerMm[0];
          stats[`detector_${d.object}_fringe_kv_rad_mm`] = d.fringeWavevectorPerMm[1];
        }
        for (let i = 0; i < 3; i++)
          for (let j = 0; j < 3; j++) stats[`rotation_${i}${j}`] = frame.rotation[i][j];
        const done = context.frameIndex + 1,
          elapsed = (performance.now() - start) / 1000;
        setState(s => ({
          ...s,
          status: `${done}/${plan.frameCount} frames · ${Math.ceil((elapsed / done) * (plan.frameCount - done))} s remaining`,
        }));
        return {...context, image: {canvas}, stats};
      };
      let blob: Blob | undefined;
      if (video)
        blob = (
          await api.exportDetectorVideo({
            durationSeconds: config.duration,
            fps: config.fps,
            signal: run.session.abort.signal,
            renderFrame,
            onFrame: row => {
              rows.push(row);
            },
          })
        ).blob;
      else
        await api.visitRecordingFrames(
          plan,
          renderFrame,
          async () => {},
          run.session.abort.signal,
          row => {
            rows.push(row);
          },
        );
      check(run.session);
      const keys = [...new Set(rows.flatMap(row => Object.keys(row.stats)))];
      setRecording({
        video: blob,
        csv: new Blob(
          [
            api.recordingCsv(
              rows,
              keys.map(key => ({key, label: key})),
            ),
          ],
          {type: 'text/csv'},
        ),
        manifest: new Blob(
          [
            JSON.stringify({
              version: 1,
              design: {...run.session.base, motion: config},
              motion: config,
              traceOptions: run.options,
              plan,
              detectorObject: detectorId,
              displayScaleWPerMm2: fixedScale,
              assumptions: run.session.base.coherent ? coherentAssumptions : [],
              note: 'Each frame and log row come from the same awaited calculation at time i/fps. Video uses fixed linear colours; CSV contains uncompressed powers and poses.',
            }),
          ],
          {type: 'application/json'},
        ),
        frames: rows.length,
      });
    } catch (e) {
      if (
        !run ||
        (!run.session.abort.signal.aborted &&
          current.current === run.session &&
          latest.current.design === run.session.base)
      )
        failed(e);
    } finally {
      if (run) finish(run.session);
    }
  };
  return {
    ...state,
    displayFrame: displayFrame.current,
    recordingOutput: recording,
    preview,
    record,
    stop,
    pose: () => pose.current,
    reset: () => {
      if (current.current) return;
      pose.current = null;
      displayFrame.current = null;
      setState(s => ({...s, time: 0, rate: 0}));
      latest.current.onReset();
    },
  };
}
