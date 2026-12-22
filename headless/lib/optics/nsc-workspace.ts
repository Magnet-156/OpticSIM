import type {Design} from './model.ts';
import {componentRecords} from './component-parts.ts';
export type NscSourceChoice = {enabled: boolean; rays: number; color: string; visible: boolean};
export type NscWorkspaceSettings = {
  sources: Record<string, NscSourceChoice>;
  beam: {enabled: boolean; axis: 0 | 1 | 2; samples: number};
};
// Pinned 30-bit Sobol sequence and signed native ray IDs. This is not a memory budget.
export const MAX_TRACE_RAYS = 2 ** 30;
const colors = ['#e15241', '#1879c5', '#a345bd', '#168872', '#c58216', '#d44e8d'];
export function nscSourceOverview(d: Design) {
  return (d.objects ?? [])
    .filter(o => o.type === 'NSC_SR2A')
    .map((o, i) => {
      const parameter = (n: number) =>
        Number((o.parameters.find(p => Number(p.index) === n)?.value ?? '0').replace(/[dD]/, 'e'));
      return {
        object: o.index,
        name: o.comment || `Source ${o.index}`,
        savedRays: parameter(2),
        power: parameter(3),
        wavelength: parameter(4),
        color: colors[i % colors.length],
      };
    });
}
export function nscWorkspaceSettings(d: Design): NscWorkspaceSettings {
  const raw = d.nscWorkspace;
  const sources: Record<string, NscSourceChoice> = {};
  for (const s of nscSourceOverview(d)) {
    const v = raw?.sources?.[s.object];
    sources[s.object] = {
      enabled: typeof v?.enabled === 'boolean' ? v.enabled : s.savedRays > 0 && s.power > 0,
      rays: Number.isInteger(v?.rays) && v!.rays > 0 ? v!.rays : s.savedRays > 0 ? s.savedRays : 10000,
      color: typeof v?.color === 'string' && /^#[a-f0-9]{6}$/i.test(v.color) ? v.color : s.color,
      visible: v?.visible !== false,
    };
  }
  const b = raw?.beam;
  return {
    sources,
    beam: {
      enabled: b?.enabled !== false,
      axis: [0, 1, 2].includes(b?.axis as number) ? b!.axis : 2,
      samples: [101, 201, 401].includes(b?.samples as number) ? b!.samples : 201,
    },
  };
}
// Group identities and display metadata do not change the traced prescription.
// Active material/coating data remain separate fields and still invalidate it.
export function sameNscPhysics(a: Design, b: Design) {
  return (
    (a.nscComponents === b.nscComponents ||
      JSON.stringify(
        componentRecords(a.nscComponents ?? []).flatMap(p => (p.fiberBundle ? [p.fiberBundle] : [])),
      ) ===
        JSON.stringify(
          componentRecords(b.nscComponents ?? []).flatMap(p => (p.fiberBundle ? [p.fiberBundle] : [])),
        )) &&
    [...new Set([...Object.keys(a), ...Object.keys(b)])]
      .filter(
        k =>
          k !== 'motion' &&
          k !== 'opticalAnalysis' &&
          k !== 'nscWorkspace' &&
          k !== 'opticalGraph' &&
          k !== 'nscComponents',
      )
      .every(k => Object.is(a[k as keyof Design], b[k as keyof Design]))
  );
}
export function nscTraceOptions(s: NscWorkspaceSettings) {
  return {
    sources: Object.entries(s.sources).map(([object, v]) => ({
      object: Number(object),
      rays: v.enabled ? v.rays : 0,
    })),
    beam: s.beam,
  };
}
