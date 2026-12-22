import {readFile} from 'node:fs/promises';
import {OwbError} from './errors.mjs';

/** Stock-lens catalogues (.zmf): read on the user's machine, never
 * redistributed. Independent ZMF v1001 binary stock-catalogue reader.
 * Layout:
 *   uint32 version (1001), then per lens a 144-byte record
 *   <100s name, 7 x uint32 (format version, elements, shape, aspheric, GRIN,
 *   toroidal, text length), 2 x float64 (efl, entrance pupil)>, followed by
 *   the lens's .zmx text XOR-ed with a key stream derived from efl and enp.
 * Every decoded text must start with "VERS"; anything else is reported as a
 * damaged catalogue rather than guessed at. */
const fail = message => {
  throw new OwbError('INVALID_FORMAT', message);
};
const RECORD = 144;

/** Record headers only (no decoding): fast enough for whole catalogues. */
export function zmfHeaders(buffer, filename = 'catalogue.zmf') {
  if (buffer.length < 4) fail(`${filename} is not a valid ZMF lens catalogue.`);
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const version = view.getUint32(0, true);
  if (version !== 1001) fail(`${filename}: unsupported ZMF catalogue version ${version} (expected 1001).`);
  const entries = [];
  let offset = 4;
  while (offset < buffer.length) {
    if (offset + RECORD > buffer.length) fail(`${filename} is truncated at byte ${offset}.`);
    const raw = buffer.subarray(offset, offset + 100),
      end = raw.indexOf(0);
    const ints = Array.from({length: 7}, (_, i) => view.getUint32(offset + 100 + 4 * i, true));
    const efl = view.getFloat64(offset + 128, true),
      enp = view.getFloat64(offset + 136, true),
      length = ints[6];
    if (offset + RECORD + length > buffer.length)
      fail(`${filename}: entry ${entries.length + 1} runs past the end of the file.`);
    entries.push({
      name: raw
        .subarray(0, end < 0 ? 100 : end)
        .toString('latin1')
        .trim(),
      formatVersion: ints[0],
      elements: ints[1],
      shape: ints[2],
      aspheric: ints[3] !== 0,
      grin: ints[4] !== 0,
      toroidal: ints[5] !== 0,
      efl,
      enp,
      offset: offset + RECORD,
      length,
    });
    offset += RECORD + length;
  }
  return {version, entries};
}

/** The de-obfuscated .zmx text of one entry. */
export function zmfText(buffer, entry, filename = 'catalogue.zmf') {
  let iv = Math.cos(6 * entry.efl + 3 * entry.enp);
  iv = Math.cos(655 * (Math.PI / 180) * iv) + iv;
  const out = Buffer.allocUnsafe(entry.length);
  for (let p = 0; p < entry.length; p++) {
    const k = 13.2 * (iv + Math.sin(17 * (p + 3))) * (p + 1);
    out[p] = buffer[entry.offset + p] ^ (Number(k.toExponential(8).slice(4, 7)) & 0xff);
  }
  const text = out.toString('latin1');
  if (!text.startsWith('VERS'))
    fail(`${filename}: entry ${entry.name} did not decode to a lens prescription.`);
  return text;
}

/** Read one catalogue file: headers plus a decoder. */
export async function readZmf(path) {
  const buffer = await readFile(path);
  const {version, entries} = zmfHeaders(buffer, path);
  return {version, entries, text: entry => zmfText(buffer, entry, path)};
}

/** Quick facts from a lens text without a full import: units, glasses,
 * clear diameter and length (mm), surface count and primary wavelength. */
export function zmxFacts(text) {
  const scale = {MM: 1, CM: 10, M: 1000, IN: 25.4, INCH: 25.4};
  const units = (/^\s*UNIT\s+(\S+)/m.exec(text)?.[1] ?? 'MM').toUpperCase();
  const k = scale[units] ?? 1;
  const surfaces = text
    .split(/\r?\n(?=\s*SURF\s)/)
    .slice(1)
    .map((block, i) => {
      const curvature = Number(/^\s*CURV\s+(\S+)/m.exec(block)?.[1] ?? 0);
      return {
        id: `s${i}`,
        type: (/^\s*TYPE\s+(\S+)/m.exec(block)?.[1] ?? 'STANDARD').toUpperCase(),
        radius: curvature ? 1 / curvature : 0,
        material: /^\s*GLAS\s+(\S+)/m.exec(block)?.[1]?.toUpperCase() ?? 'AIR',
        glass: /^\s*GLAS\s+(\S+)/m.exec(block)?.[1]?.toUpperCase() ?? null,
        semi: Number(/^\s*DIAM\s+(\S+)/m.exec(block)?.[1] ?? 0),
        semiDiameter: Number(/^\s*DIAM\s+(\S+)/m.exec(block)?.[1] ?? 0),
        thickness: Number(/^\s*DISZ\s+(\S+)/m.exec(block)?.[1]),
      };
    });
  const physical = surfaces.slice(1, -1);
  const waves = [...text.matchAll(/^\s*WAVM\s+(\d+)\s+(\S+)/gm)].map(m => [Number(m[1]), Number(m[2])]);
  const primary = Number(/^\s*PWAV\s+(\d+)/m.exec(text)?.[1] ?? 1);
  return {
    units,
    surfaces: physical.length,
    glasses: [...new Set(physical.map(s => s.glass).filter(g => g && !['MIRROR', 'AIR'].includes(g)))],
    diameterMm: physical.length
      ? 2 * Math.max(...physical.map(s => (Number.isFinite(s.semi) ? s.semi : 0))) * k
      : null,
    lengthMm:
      physical.slice(0, -1).reduce((sum, s) => sum + (Number.isFinite(s.thickness) ? s.thickness : 0), 0) * k,
    primaryWavelength: waves.find(([i]) => i === primary)?.[1] ?? null,
    name: /^\s*NAME\s+(.*)$/m.exec(text)?.[1]?.trim() ?? '',
    gcat: (/^\s*GCAT\s+(.*)$/m.exec(text)?.[1] ?? '')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map(c => c.toUpperCase()),
    profile: physical,
  };
}
