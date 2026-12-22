import type {Design} from './model.ts';
import {componentFrames} from './component-placement.ts';
import {componentParts} from './component-parts.ts';
import {motionOffset, type MotionSettings} from './motion.ts';

export type MotionFrame = {base: Design; design: Design; config: MotionSettings; time: number};
export type MotionIndicator = {
  object: number;
  name: string;
  origin: number[];
  axis: number[];
  kind: 'translate' | 'rotate';
  direction: number;
  active: boolean;
  status: string;
  offset: string;
};
/** The derivative of the configured trajectory, not a difference of rounded poses. */
export function motionDirection(config: MotionSettings, time: number): number {
  if (config.to === config.from || (!config.loop && time >= config.duration)) return 0;
  const sign = Math.sign(config.to - config.from);
  if (config.curve === 'linear') return sign;
  const phase = (2 * Math.PI * Math.max(0, time)) / config.duration,
    s = Math.sin(phase);
  return Math.abs(s) < 1e-10 ? 0 : sign * Math.sign(s);
}
export function motionOffsetLabel(amount: number, kind: MotionSettings['kind']): string {
  const magnitude = Math.abs(amount),
    factor =
      kind === 'rotate'
        ? 1
        : magnitude > 0 && magnitude < 0.001
          ? 1e6
          : magnitude > 0 && magnitude < 1
            ? 1e3
            : 1;
  const unit = kind === 'rotate' ? '°' : factor === 1e6 ? 'nm' : factor === 1e3 ? 'µm' : 'mm';
  return `${amount > 0 ? '+' : ''}${Number((amount * factor).toPrecision(5))}${unit === '°' ? '' : ' '}${unit}`;
}
export function motionIndicators(
  frame: MotionFrame | null,
  busy: boolean,
  recording = false,
): MotionIndicator[] {
  if (!frame) return [];
  const {base, design, config, time} = frame,
    baseFrames = componentFrames(base),
    frames = componentFrames(design),
    anchor = baseFrames.get(config.anchor);
  if (!anchor) return [];
  const index = {x: 0, y: 1, z: 2}[config.axis],
    axis =
      config.space === 'local'
        ? anchor.rotation.map(row => row[index])
        : [0, 1, 2].map(i => (i === index ? 1 : 0)),
    direction = motionDirection(config, time),
    active = busy && direction !== 0;
  const offset = motionOffsetLabel(motionOffset(config, time), config.kind),
    action = recording ? 'Recording' : config.kind === 'rotate' ? 'Rotating' : 'Moving';
  const status = busy
    ? direction
      ? `${action} ${direction > 0 ? '+' : '−'}${config.axis.toUpperCase()} (${config.space === 'local' ? 'local' : 'world'})`
      : config.from === config.to
        ? 'Stationary'
        : 'Turning / endpoint'
    : 'Paused';
  return componentParts(base)
    .filter(part => part.objects.some(id => config.objects.includes(id)))
    .flatMap(part => {
      const pose = frames.get(part.anchor);
      return pose
        ? [
            {
              object: part.anchor,
              name: part.name,
              origin: pose.origin,
              axis,
              kind: config.kind,
              direction,
              active,
              status,
              offset,
            },
          ]
        : [];
    });
}
