import type {ViewGeometry} from './view-frame';

export type ComponentAppearance = 'source' | 'detector' | 'lens' | 'mirror' | 'splitter' | 'component';
export const componentColours: Record<ComponentAppearance, string> = {
  source: '#d4b572',
  detector: '#b4a0d4',
  lens: '#80c7c3',
  mirror: '#b8c8d4',
  splitter: '#83b3d8',
  component: '#899fa8',
};
export function geometryAppearance(g: ViewGeometry): ComponentAppearance {
  if (g.appearance) return g.appearance;
  if (g.type === 'NSC_DETE') return 'detector';
  if (g.type.startsWith('NSC_SR')) return 'source';
  if (['NSC_SLEN', 'NSC_EVAS', 'NSC_CYLENS', 'NSC_GRIN9', 'NSC_SPHE'].includes(g.type)) return 'lens';
  return 'component';
}
/** Display sections only. Never infer a solid from a hull of unrelated edges:
 * cylinders may contain bores and fiber apertures contain nested cladding. */
export function componentSections(g: ViewGeometry): number[][][] {
  const sections: number[][][] = [];
  const join = (front: number, rear: number) => {
    if (g.lines[front]?.length > 2 && g.lines[rear]?.length === g.lines[front].length)
      sections.push([...g.lines[front], ...g.lines[rear].toReversed(), g.lines[front][0]]);
  };
  if (['NSC_SLEN', 'NSC_EVAS'].includes(g.type) && g.lines.length >= 6) {
    join(1, 4);
    join(2, 5);
  } else if (g.type === 'NSC_CYLENS' && g.lines.length >= 10) {
    join(0, 5);
    join(2, 7);
  } else if (g.lines.length === 1 && ['NSC_DETE', 'NSC_SR2A', 'NSC_ELLI', 'NSC_RBLK'].includes(g.type)) {
    const line = g.lines[0];
    if (line.length >= 4 && line[0].every((v, i) => v === line.at(-1)![i])) sections.push(line);
  }
  return sections.filter(
    line =>
      line.every(p => p.length === 3 && p.every(Number.isFinite)) &&
      line.some(p => p.some((v, i) => v !== line[0][i])),
  );
}
