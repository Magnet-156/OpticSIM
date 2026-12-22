/** Tick placement affects the drawing scale only, never beam sampling. */
export type AxisGrid = {spacing: number; divisions: number; precision: number | 'auto'};
export const defaultAxisGrid: AxisGrid = {spacing: 0, divisions: 1, precision: 'auto'};
export function axisStep(span: number, pixels: number, spacing = 0) {
  if (Number.isFinite(spacing) && spacing > 0) return spacing;
  const target = Math.max(span, 1e-12) / Math.max(2, Math.floor(pixels / 95));
  const base = 10 ** Math.floor(Math.log10(target)),
    m = target / base;
  return (m > 5 ? 10 : m > 2 ? 5 : m > 1 ? 2 : 1) * base;
}
export function axisTicks(lo: number, hi: number, step: number, limit = 240) {
  if (![lo, hi, step].every(Number.isFinite) || step <= 0 || hi < lo) return [];
  const first = Math.ceil((lo - step * 1e-10) / step),
    last = Math.floor((hi + step * 1e-10) / step);
  // Never silently change a requested interval. Omit an over-dense grid instead.
  if (last - first + 1 > limit) return [];
  return Array.from({length: Math.max(0, last - first + 1)}, (_, i) => (first + i) * step);
}
export function axisNumber(value: number, step: number, precision: number | 'auto' = 'auto') {
  const places =
    precision === 'auto' ? Math.min(10, Math.max(0, -Math.floor(Math.log10(step)) + 1)) : precision;
  const clean = Math.abs(value) < step * 1e-8 ? 0 : value;
  const text = clean.toFixed(places);
  return precision === 'auto' && text.includes('.') ? text.replace(/\.?0+$/, '') : text;
}
