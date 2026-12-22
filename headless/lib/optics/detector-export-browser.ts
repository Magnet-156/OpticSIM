import {AsyncZipDeflate, Zip, ZipDeflate, ZipPassThrough, strToU8} from 'fflate';
import {
  detectorExportEntries,
  type DetectorExportEntry,
  type DetectorExportSnapshot,
  type ExportDetector,
} from './detector-export.ts';
import {detectorRaster} from './detector-raster.ts';

const yieldUi = () => new Promise<void>(resolve => setTimeout(resolve, 0));

export async function detectorPng(detector: ExportDetector, log: boolean): Promise<Uint8Array> {
  const raster = detectorRaster(detector, log),
    canvas = document.createElement('canvas');
  canvas.width = raster.width;
  canvas.height = raster.height;
  try {
    const context = canvas.getContext('2d');
    if (!context) throw new Error('The browser could not create the detector image.');
    const image = context.createImageData(raster.width, raster.height);
    image.data.set(raster.data);
    context.putImageData(image, 0, 0);
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        value =>
          value
            ? resolve(value)
            : reject(
                new Error('The browser could not encode this detector image. Try reducing its pixel count.'),
              ),
        'image/png',
      ),
    );
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    canvas.width = canvas.height = 0;
  }
}

/** One file at a time; compress numeric data in a worker and retain only ZIP chunks.
 * Input chunks are fresh copies: fflate may transfer them, never trace buffers. */
export async function detectorZip(entries: AsyncIterable<DetectorExportEntry>): Promise<Blob> {
  const chunks: BlobPart[] = [];
  let archiveError: Error | null = null,
    complete = false;
  const zip = new Zip((error, chunk, final) => {
    if (error) archiveError = error;
    else {
      chunks.push(chunk as Uint8Array<ArrayBuffer>);
      complete = final;
    }
  });
  try {
    for await (const entry of entries) {
      if (archiveError) throw archiveError;
      const smallText = typeof entry.data === 'string' && entry.data.length < 131072;
      const file = entry.compressed
        ? new ZipPassThrough(entry.name)
        : smallText
          ? new ZipDeflate(entry.name, {level: 3})
          : new AsyncZipDeflate(entry.name, {level: 3});
      zip.add(file);
      let failFile!: (error: Error) => void;
      const done = new Promise<void>((resolve, reject) => {
        failFile = reject;
        const receive = file.ondata;
        file.ondata = (error, data, final) => {
          receive(error, data, final);
          if (error) reject(error);
          else if (final) resolve();
        };
      });
      // Observe worker errors immediately, including errors while rows are queued.
      void done.catch(error => {
        archiveError = error;
      });
      try {
        if (typeof entry.data === 'string') file.push(strToU8(entry.data));
        else if (entry.data instanceof Uint8Array) file.push(entry.data.slice());
        else {
          let rows = '',
            count = 0;
          for (const row of entry.data) {
            rows += row;
            if (++count === 32 || rows.length > 262144) {
              file.push(strToU8(rows));
              rows = '';
              count = 0;
              await yieldUi();
              if (archiveError) throw archiveError;
            }
          }
          if (rows) file.push(strToU8(rows));
        }
        file.push(new Uint8Array(0), true);
        await done;
      } catch (error) {
        failFile(error as Error);
        throw error;
      }
      await yieldUi();
    }
    zip.end();
    if (archiveError) throw archiveError;
    if (!complete) throw new Error('The detector archive did not finish. Please try exporting again.');
    return new Blob(chunks, {type: 'application/zip'});
  } finally {
    zip.terminate();
  }
}

export function exportDetectorZip(
  snapshot: DetectorExportSnapshot,
  progress: (message: string) => void,
): Promise<Blob> {
  return detectorZip(detectorExportEntries(snapshot, detectorPng, progress));
}
