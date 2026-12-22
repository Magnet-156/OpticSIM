import type {BeamCamera} from './beam-drawing.ts';
export type BeamFrame = {camera: BeamCamera; pad: number[]; raster: BeamCamera};
export function beamFrame(camera: BeamCamera): BeamFrame {
  const pad = [Math.ceil(camera.width * 0.2), Math.ceil(camera.height * 0.2)],
    width = camera.width + 2 * pad[0],
    height = camera.height + 2 * pad[1];
  return {
    camera,
    pad,
    raster: {
      ...camera,
      width,
      height,
      matrix: camera.matrix.map((v, i) => v + (i === 4 ? pad[0] : i === 5 ? pad[1] : 0)),
      clip: [0, 0, width, height],
    },
  };
}
export function beamFrameTransform(frame: BeamFrame, camera: BeamCamera) {
  const a = frame.camera.matrix,
    b = camera.matrix,
    k = b[0] / a[0];
  return [k, 0, 0, k, b[4] - k * (a[4] + frame.pad[0]), b[5] - k * (a[5] + frame.pad[1])];
}
/** One render in flight; repeated requests retain only the latest value. */
export class LatestBeamRequest<T> {
  private pending: T | null = null;
  private active = false;
  put(value: T) {
    this.pending = value;
  }
  take() {
    if (this.active || this.pending === null) return null;
    const value = this.pending;
    this.pending = null;
    this.active = true;
    return value;
  }
  complete() {
    this.active = false;
  }
  get waiting() {
    return this.pending !== null;
  }
}
