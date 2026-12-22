// The compiled engine transfers Float64 buffers. Export them as ordinary JSON
// arrays, retaining the same numeric values as the reference engine's files.
export function analysisJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    ArrayBuffer.isView(item) && !(item instanceof DataView)
      ? Array.from(item as unknown as ArrayLike<number>)
      : item,
  );
}
