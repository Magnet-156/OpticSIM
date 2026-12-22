/** Bounded reader for the record-based ZAR 1002/1004 dialects verified here.
 * 1002: 32-bit lengths, ASCII names, compressed or raw payloads.
 * 1004: 64-bit lengths, UTF-16LE names, declared decoded length.
 * Entries stay in memory; no archived path is ever written to disk.
 */
export type ZarEntry = {name: string; bytes: Uint8Array; category: number};
export type ZarLimits = {maxEntries?: number; maxEntryBytes?: number; maxTotalBytes?: number};
function lzw(input: Uint8Array, size: number | undefined, limit: number): Uint8Array {
  let output = new Uint8Array(size ?? Math.min(4096, limit));
  const prefix = new Int32Array(65536),
    suffix = new Uint8Array(65536),
    stack = new Uint8Array(65536);
  prefix.fill(-1);
  for (let i = 0; i < 256; i++) suffix[i] = i;
  let bit = 0,
    width = 9,
    next = 256,
    previous = -1,
    written = 0;
  const code = () => {
    if (bit + width > input.length * 8) throw new Error('Truncated ZAR LZW stream.');
    let value = 0;
    for (let i = 0; i < width; i++, bit++) value = value * 2 + ((input[bit >>> 3] >>> (7 - (bit & 7))) & 1);
    return value;
  };
  const expand = (value: number) => {
    let count = 0;
    while (value >= 256) {
      if (value >= next || count >= stack.length - 1) throw new Error('Invalid ZAR LZW dictionary chain.');
      stack[count++] = suffix[value];
      value = prefix[value];
    }
    if (value < 0 || value > 255) throw new Error('Invalid ZAR LZW literal.');
    stack[count++] = value;
    return count;
  };
  while (size === undefined ? bit + width <= input.length * 8 : written < size) {
    const current = code();
    let count: number, first: number;
    if (current < next) {
      count = expand(current);
      first = stack[count - 1];
    } else if (current === next && previous >= 0) {
      count = expand(previous);
      first = stack[count - 1];
    } else throw new Error('Invalid ZAR LZW code.');
    const repeat = current === next,
      needed = written + count + (repeat ? 1 : 0);
    if (size !== undefined && needed > size) throw new Error('ZAR decoded length exceeds its declared size.');
    if (needed > limit) throw new Error('ZAR decoded entry exceeds the extraction size limit.');
    if (needed > output.length) {
      const grown = new Uint8Array(Math.min(limit, Math.max(needed, output.length * 2)));
      grown.set(output);
      output = grown;
    }
    for (let i = count - 1; i >= 0; i--) output[written++] = stack[i];
    if (repeat) output[written++] = first;
    if (previous >= 0) {
      if (next >= 65536)
        throw new Error('This ZAR requires an unverified LZW dictionary reset or width above 16 bits.');
      prefix[next] = previous;
      suffix[next] = first;
      next++;
      if (next === 1 << width && width < 16) width++;
    }
    previous = current;
  }
  // Both verified dialects use only zero byte padding after their final code.
  if (input.length * 8 - bit > 8) throw new Error('Unexpected extra ZAR LZW payload.');
  while (bit < input.length * 8) {
    if ((input[bit >>> 3] >>> (7 - (bit & 7))) & 1) throw new Error('Nonzero ZAR padding.');
    bit++;
  }
  return written === output.length ? output : output.slice(0, written);
}
export function extractZarFiles(bytes: Uint8Array, limits: ZarLimits = {}): ZarEntry[] {
  const maxEntries = limits.maxEntries ?? 128,
    maxEntry = limits.maxEntryBytes ?? 25 * 1024 * 1024,
    maxTotal = limits.maxTotalBytes ?? 100 * 1024 * 1024;
  for (const n of [maxEntries, maxEntry, maxTotal])
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error('Invalid ZAR resource limit.');
  if (bytes.byteLength < 4)
    throw new Error('Not a supported ZAR optical archive: expected ZAR record version 1002 or 1004.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    entries: ZarEntry[] = [],
    names = new Set<string>();
  const version = view.getUint32(0, true);
  if (version !== 1002 && version !== 1004)
    throw new Error(`Unsupported ZAR version (${version}); save a text ZMX with its dependencies.`);
  const header = version === 1002 ? 332 : 648;
  let offset = 0,
    total = 0;
  const integer = (at: number) => {
    const value = view.getBigUint64(at, true);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Invalid ZAR record size.');
    return Number(value);
  };
  while (offset < bytes.length) {
    if (entries.length >= maxEntries || bytes.length - offset < header)
      throw new Error('Too many or truncated ZAR records.');
    if (view.getUint32(offset, true) !== version) throw new Error('Unsupported mixed ZAR record versions.');
    const category = view.getUint32(offset + 4, true),
      compression = version === 1002 ? view.getUint32(offset + 8, true) : integer(offset + 8);
    const compressed = version === 1002 ? view.getUint32(offset + 12, true) : integer(offset + 16),
      size = version === 1002 ? undefined : integer(offset + 24);
    const options =
      version === 1002
        ? view.getUint32(offset + 24, true) | view.getUint32(offset + 28, true)
        : integer(offset + 40);
    if ((version === 1002 ? compression !== 0 && compression !== 1 : compression !== 1) || options !== 0)
      throw new Error(
        `Unsupported ZAR version/compression/options (${version}/${compression}); save a text ZMX with its dependencies.`,
      );
    if (
      (compression === 1 && compressed <= 0) ||
      compressed > bytes.length - offset - header ||
      (size !== undefined && (size > maxEntry || total + size > maxTotal)) ||
      (compression === 0 && (compressed > maxEntry || total + compressed > maxTotal))
    )
      throw new Error('ZAR entry is truncated or exceeds the extraction size limit.');
    const field = bytes.subarray(offset + (version === 1002 ? 32 : 48), offset + header),
      step = version === 1002 ? 1 : 2;
    let stop = 0;
    while (stop < field.length && (field[stop] !== 0 || (step === 2 && field[stop + 1] !== 0))) stop += step;
    if (stop === field.length) throw new Error('ZAR filename is not terminated.');
    if (version === 1002 && field.subarray(0, stop).some(byte => byte > 127))
      throw new Error('Unsupported ZAR 1002 filename encoding; only verified ASCII names are accepted.');
    const archived = new TextDecoder(version === 1002 ? 'utf-8' : 'utf-16le', {fatal: true}).decode(
      field.subarray(0, stop),
    );
    if (
      (compression === 1 && !/\.LZW$/i.test(archived)) ||
      /[\x00-\x1f]/.test(archived) ||
      /[\\/]/.test(archived) ||
      archived.includes('..') ||
      archived.includes(':')
    )
      throw new Error('Unsupported or unsafe ZAR entry filename.');
    const name = compression === 1 ? archived.slice(0, -4) : archived;
    if (!name || names.has(name.toLowerCase())) throw new Error('Duplicate ZAR entry filename.');
    names.add(name.toLowerCase());
    const payload = bytes.subarray(offset + header, offset + header + compressed),
      result =
        compression === 0
          ? new Uint8Array(payload)
          : lzw(payload, size, Math.min(maxEntry, maxTotal - total));
    entries.push({name, category, bytes: result});
    total += result.length;
    offset += header + compressed;
  }
  return entries;
}
