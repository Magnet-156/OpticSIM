import type {DetectorProfileGrid} from './detector-profile.ts';

export type DetectorRasterData = DetectorProfileGrid & {
  peakIrradiance?: number;
  displayMaxIrradiance?: number;
};

export function detectorColourMaximum(detector: DetectorRasterData): number {
  const configured = detector.displayMaxIrradiance ?? detector.peakIrradiance;
  if (configured !== undefined && Number.isFinite(configured) && configured >= 0) return configured;
  let maximum = 0;
  for (const row of detector.grid)
    for (let x = 0; x < row.length; x++) if (Number.isFinite(row[x])) maximum = Math.max(maximum, row[x]);
  return maximum;
}

/** Shared native-pixel colour map for the viewer and exported PNGs. +Y is up. */
export function detectorRaster(detector: DetectorRasterData, log: boolean) {
  const height = detector.grid.length,
    width = detector.grid[0]?.length ?? 0;
  if (!width || !height || detector.grid.some(row => row.length !== width))
    throw new Error('Detector image has an invalid grid.');
  const maximum = detectorColourMaximum(detector),
    data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const ratio = maximum ? Math.max(0, detector.grid[y][x] / maximum) : 0;
      const value = log ? Math.log1p(9999 * ratio) / Math.log(10000) : ratio;
      const i = ((height - 1 - y) * width + x) * 4;
      data[i] = 255 * Math.min(1, Math.max(0, 1.8 * value - 0.3));
      data[i + 1] = 255 * value * value;
      data[i + 2] = 255 * Math.min(1, 1.8 * value);
      data[i + 3] = 255;
    }
  return {width, height, data, maximum};
}
