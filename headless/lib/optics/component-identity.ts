import type {Glass} from './model.ts';
// A renamed file or Windows line endings do not create a different prescription.
export const componentSourceKey = (text: string) =>
  text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trim();
export const glassPhysicsKey = (g: Glass) =>
  JSON.stringify([g.formula, g.coefficients, g.nd, g.vd, g.min, g.max, g.transmission, g.thermal]);
export async function componentSourceHash(text: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(componentSourceKey(text)));
  return Array.from(new Uint8Array(bytes), v => v.toString(16).padStart(2, '0')).join('');
}
