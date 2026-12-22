import type {Design} from './model.ts';
import {
  activePlacementExpression,
  capturePlacementExpression,
  validatePlacementExpressions,
  type NscPlacementExpression,
} from './placement-expressions.ts';

/** Keep independent precise placements through ordinary edits. Translations retain
 * the original rotation; explicit tilt/reference edits switch to the edited pose. */
export function carryPlacementExpressions(
  before: Design,
  after: Design,
  indexMap?: Map<number, number>,
): Design {
  if (before.nscPlacementExpressions === undefined) return after;
  validatePlacementExpressions(before);
  const saved: Record<string, NscPlacementExpression> = {};
  const objects = new Map((after.objects ?? []).map(o => [o.index, o]));
  const sourceIds = indexMap ? [...indexMap.keys()] : Object.keys(before.nscPlacementExpressions).map(Number);
  for (const oldId of sourceIds) {
    const newId = indexMap ? indexMap.get(oldId) : oldId,
      target = newId === undefined ? undefined : objects.get(newId);
    if (!target) continue;
    let candidate = before.nscPlacementExpressions[oldId];
    // A removed parent can expose a new global survivor that did not need an
    // expression before. Capture that complete old chain as well.
    if (indexMap && before.units.toUpperCase() === after.units.toUpperCase()) {
      const header = target.raw
        .find(l => /^\s*NSOH\b/i.test(l))
        ?.trim()
        .split(/\s+/)
        .slice(1);
      const pose = target.raw
        .find(l => /^\s*NSOP\b/i.test(l))
        ?.trim()
        .split(/\s+/)
        .slice(1, 7);
      if (header && Number(header[1]) === 0 && pose?.length === 6)
        candidate = {
          units: after.units.toUpperCase(),
          reference: 0,
          pose,
          steps: capturePlacementExpression(before, oldId),
        };
    }
    if (!candidate) continue;
    const test = {...after, nscPlacementExpressions: {[newId!]: candidate}};
    if (activePlacementExpression(test, target)) saved[newId!] = candidate;
  }
  const prior = after.nscPlacementExpressions;
  if (
    prior &&
    Object.keys(prior).length === Object.keys(saved).length &&
    Object.keys(saved).every(k => prior[k] === saved[k])
  )
    return after;
  return {...after, nscPlacementExpressions: saved};
}

/** Duplicate real optics with their original arithmetic and an explicit world
 * translation. Relative descendants continue to use their copied exact parent. */
export function copyPlacementExpressions(
  before: Design,
  after: Design,
  indexMap: Map<number, number>,
  offsetMm: number[],
): Design {
  if (before.nscPlacementExpressions === undefined) return after;
  let design = carryPlacementExpressions(before, after);
  const saved = {...design.nscPlacementExpressions};
  for (const [oldId, id] of indexMap) {
    const target = after.objects!.find(o => o.index === id)!;
    const header = target.raw
      .find(l => /^\s*NSOH\b/i.test(l))
      ?.trim()
      .split(/\s+/)
      .slice(1);
    if (!header || Number(header[1]) !== 0) continue;
    const pose = target.raw
      .find(l => /^\s*NSOP\b/i.test(l))!
      .trim()
      .split(/\s+/)
      .slice(1, 7);
    saved[id] = {
      units: after.units.toUpperCase(),
      reference: 0,
      pose,
      steps: [
        ...capturePlacementExpression(before, oldId),
        {kind: 'world-translation', offsetMm: offsetMm.map(v => (Object.is(v, -0) ? '-0' : String(v)))},
      ],
    };
  }
  design = {...design, nscPlacementExpressions: saved};
  validatePlacementExpressions(design);
  return design;
}
