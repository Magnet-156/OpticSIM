import type {Design} from './model.ts';
import {componentFrame, placeComponents, rotateComponents, axisAngleRotation} from './component-placement.ts';
import {componentParts, movementObjects} from './component-parts.ts';
/** Single explicit component/group track. Translation: mm; rotation: degrees. */
export type MotionSettings = {
  version: 1;
  objects: number[];
  anchor: number;
  kind: 'translate' | 'rotate';
  space: 'world' | 'local';
  axis: 'x' | 'y' | 'z';
  from: number;
  to: number;
  duration: number;
  fps: number;
  curve: 'linear' | 'cosine';
  loop: boolean;
  detectorObject?: number;
};
export const MAX_MOTION_FRAMES = 100_000;
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const positiveId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
/** Whole physical parts only; never inherit coordinate/graph followers. */
export function motionObjects(base: Design, selectedIds: readonly number[]): number[] {
  if (!Array.isArray(selectedIds) || !selectedIds.length) throw new Error('Select a component to animate.');
  const known = new Set(base.objects?.map(o => o.index));
  if (selectedIds.some(id => !positiveId(id) || !known.has(id)))
    throw new Error('A motion target no longer exists.');
  const selected = new Set(selectedIds),
    ids = componentParts(base)
      .filter(p => p.objects.some(id => selected.has(id)))
      .flatMap(p => p.objects);
  return movementObjects(base, [...new Set(ids)], true);
}
export function motionDefaults(
  base: Design,
  anchor?: number,
  selectedIds?: readonly number[],
): MotionSettings {
  const parts = componentParts(base),
    fallback = parts.find(
      p => !base.opticalGraph?.nodes.some(n => n.fixed && n.objects.some(id => p.objects.includes(id))),
    );
  const selected = selectedIds?.length
    ? selectedIds
    : [anchor && anchor > 0 ? anchor : (fallback?.anchor ?? 0)];
  const objects = motionObjects(base, selected),
    part = parts.find(p => p.objects.includes(anchor ?? selected[0])),
    target = anchor && anchor > 0 ? anchor : (part?.anchor ?? objects[0]);
  if (!objects.includes(target)) throw new Error('The motion anchor must belong to the moving components.');
  return {
    version: 1,
    objects,
    anchor: target,
    kind: 'translate',
    space: 'local',
    axis: 'z',
    from: 0,
    to: 1,
    duration: 2,
    fps: 25,
    curve: 'linear',
    loop: false,
  };
}
/** Import schema check; passing a design also validates current target identities. */
export function validateMotionSettings(value: unknown, base?: Design): string[] {
  if (!record(value) || value.version !== 1) return ['Expected motion settings version 1.'];
  const errors: string[] = [],
    v = value;
  if (
    !Array.isArray(v.objects) ||
    !v.objects.length ||
    v.objects.length > 10_000 ||
    v.objects.some(id => !positiveId(id)) ||
    new Set(v.objects).size !== v.objects.length
  )
    errors.push('Motion requires distinct component object numbers.');
  if (!positiveId(v.anchor) || !Array.isArray(v.objects) || !v.objects.includes(v.anchor))
    errors.push('The motion anchor must belong to the moving components.');
  if (!['translate', 'rotate'].includes(v.kind as string)) errors.push('Choose translation or rotation.');
  if (!['world', 'local'].includes(v.space as string) || !['x', 'y', 'z'].includes(v.axis as string))
    errors.push('Choose a world or local X, Y or Z axis.');
  if (!finite(v.from) || !finite(v.to) || !Number.isFinite((v.to as number) - (v.from as number)))
    errors.push('Motion start and end must be finite numbers.');
  if (!finite(v.duration) || v.duration <= 0 || v.duration > 3600)
    errors.push('Duration must be positive and at most 3600 seconds.');
  if (!finite(v.fps) || v.fps <= 0 || v.fps > 240)
    errors.push('Frame rate must be positive and at most 240 FPS.');
  if (finite(v.duration) && finite(v.fps)) {
    const n = Math.round(v.duration * v.fps);
    if (n < 1 || n > MAX_MOTION_FRAMES)
      errors.push(`Use between 1 and ${MAX_MOTION_FRAMES} recorded frames.`);
  }
  if (!['linear', 'cosine'].includes(v.curve as string) || typeof v.loop !== 'boolean')
    errors.push('Choose linear motion or cosine oscillation, and a loop setting.');
  if (v.detectorObject !== undefined && !positiveId(v.detectorObject))
    errors.push('Choose a detector object number.');
  if (!base || errors.length) return errors;
  if (base.mode !== 'NSC') errors.push('Motion requires a non-sequential component system.');
  const c = value as unknown as MotionSettings,
    known = new Map(base.objects?.map(o => [o.index, o]));
  if (c.objects.some(id => !known.has(id))) errors.push('A motion target no longer exists.');
  if (c.detectorObject !== undefined && known.get(c.detectorObject)?.type !== 'NSC_DETE')
    errors.push('The selected recording detector no longer exists.');
  try {
    if (motionObjects(base, c.objects).length !== c.objects.length)
      errors.push('Animate the whole combined component, including all of its surfaces.');
  } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e));
  }
  const moving = new Set(c.objects),
    graph = base.opticalGraph;
  if (graph?.nodes.some(n => n.fixed && n.objects.some(id => moving.has(id))))
    errors.push('Unlock the selected component before animating it.');
  for (const p of graph?.parameters ?? []) {
    const bound = p.targets.some(t => {
      if ('node' in t)
        return (
          t.field.startsWith('world.') &&
          !!graph?.nodes.find(n => n.id === t.node)?.objects.some(id => moving.has(id))
        );
      const edge = graph?.connections.find(e => e.id === t.connection);
      return (
        !!edge &&
        [edge.from.node, edge.to.node].some(id =>
          graph?.nodes.find(n => n.id === id)?.objects.some(id => moving.has(id)),
        )
      );
    });
    if (bound) errors.push(`Unlink shared position or spacing “${p.name}” before animating this component.`);
  }
  return errors;
}
function requireMotion(config: MotionSettings, base?: Design): void {
  const errors = validateMotionSettings(config, base);
  if (errors.length) throw new Error(errors[0]);
}
/** Exactly round(duration*fps) recording frames i/fps; excludes end time.
 * Encoded duration is frameCount/fps. Scrubbing may evaluate duration separately. */
export function frameTimes(duration: number, fps: number): number[] {
  if (!finite(duration) || duration <= 0 || duration > 3600 || !finite(fps) || fps <= 0 || fps > 240)
    throw new Error('Use a positive duration and frame rate.');
  const n = Math.round(duration * fps);
  if (n < 1 || n > MAX_MOTION_FRAMES)
    throw new Error(`Use between 1 and ${MAX_MOTION_FRAMES} recorded frames.`);
  return Array.from({length: n}, (_, i) => i / fps);
}
/** Linear: from→to ramp. Cosine: full from→to→from cycle per duration.
 * Non-looping clamps to [0,duration]; looping restarts at duration. */
export function offsetAt(config: MotionSettings, time: number): number {
  requireMotion(config);
  if (!finite(time)) throw new Error('Motion time must be finite.');
  const t = Math.max(0, time),
    u = config.loop ? (t % config.duration) / config.duration : Math.min(1, t / config.duration),
    phase = config.curve === 'linear' ? u : (1 - Math.cos(2 * Math.PI * u)) / 2;
  return config.from + (config.to - config.from) * phase;
}
/** Evaluate immutable BASE each time; never accumulate motion or graph following.
 * No gap refresh/history commit here; this keeps trace-frame metadata unchanged. */
export function poseDesign(base: Design, config: MotionSettings, time: number): Design {
  requireMotion(config, base);
  const amount = offsetAt(config, time),
    anchor = componentFrame(base, config.anchor),
    i = {x: 0, y: 1, z: 2}[config.axis];
  const axis =
      config.space === 'local' ? anchor.rotation.map(row => row[i]) : [0, 1, 2].map(j => (j === i ? 1 : 0)),
    ids = movementObjects(base, config.objects, true);
  if (config.kind === 'rotate')
    return rotateComponents(base, ids, anchor, axisAngleRotation(axis, (amount * Math.PI) / 180));
  return placeComponents(base, ids, anchor, {
    origin: anchor.origin.map((v, j) => v + axis[j] * amount),
    rotation: anchor.rotation,
  });
}
/** Removed moving member cancels track instead of retargeting; removed output
 * detector clears only the output selection. */
export function remapMotionSettings(
  config: MotionSettings | undefined,
  indexMap: ReadonlyMap<number, number>,
): MotionSettings | undefined {
  if (!config) return undefined;
  requireMotion(config);
  if (config.objects.some(id => !indexMap.has(id)) || !indexMap.has(config.anchor)) return undefined;
  const objects = config.objects.map(id => indexMap.get(id)!);
  if (objects.some(id => !positiveId(id)) || new Set(objects).size !== objects.length)
    throw new Error('Motion remapping requires distinct valid object numbers.');
  const next = {...config, objects, anchor: indexMap.get(config.anchor)!};
  if (config.detectorObject !== undefined) {
    const detector = indexMap.get(config.detectorObject);
    if (detector === undefined) delete next.detectorObject;
    else next.detectorObject = detector;
  }
  requireMotion(next);
  return next;
}

/** Controller-facing names. */
export const motionOffset = offsetAt;
export const motionDesign = poseDesign;
export const motionFrameTimes = (settings: MotionSettings): number[] => {
  requireMotion(settings);
  return frameTimes(settings.duration, settings.fps);
};
export const remapMotion = remapMotionSettings;
