import {carryPlacementExpressions} from './placement-expression-carry.ts';
import {
  validatePlacementExpressions,
  activePlacementExpression,
  evaluatePlacementExpression,
  placementPoseTokens,
} from './placement-expressions.ts';
import {nscPlacement} from './nsc-edit.ts';
import {componentCanMove, modelMillimetres} from './detector-edit.ts';
import type {Design} from './model.ts';
import type {ViewFrame, ViewGeometry} from '../view-frame.ts';

const identity = () => [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];
const transpose = (a: number[][]) => a[0].map((_, j) => a.map(row => row[j]));
const multiply = (a: number[][], b: number[][]) =>
  a.map(row => [0, 1, 2].map(j => row.reduce((sum, v, k) => sum + v * b[k][j], 0)));
const vector = (a: number[][], v: number[]) => a.map(row => row.reduce((sum, x, i) => sum + x * v[i], 0));
const sameMatrix = (a: number[][], b: number[][]) => a.every((row, i) => row.every((v, j) => v === b[i][j]));
const finite3 = (v: number[]) =>
  Array.isArray(v) && v.length === 3 && [0, 1, 2].every(i => Number.isFinite(v[i]));
function unitDirection(v: number[]): number[] {
  if (!finite3(v)) throw new Error('Use a finite direction.');
  const scale = Math.max(...v.map(Math.abs));
  if (!(scale > 0)) throw new Error('Directions must have nonzero length.');
  const a = v.map(x => x / scale),
    length = Math.hypot(...a);
  return a.map(x => x / length);
}
function requireRotation(R: number[][]) {
  if (!Array.isArray(R) || R.length !== 3 || !R.every(finite3))
    throw new Error('Use a finite 3 × 3 rotation.');
  for (let a = 0; a < 3; a++)
    for (let b = 0; b < 3; b++)
      if (Math.abs(R.reduce((s, row) => s + row[a] * row[b], 0) - (a === b ? 1 : 0)) > 1e-10)
        throw new Error('Use an orthonormal rotation.');
  const det =
    R[0][0] * (R[1][1] * R[2][2] - R[1][2] * R[2][1]) -
    R[0][1] * (R[1][0] * R[2][2] - R[1][2] * R[2][0]) +
    R[0][2] * (R[1][0] * R[2][1] - R[1][1] * R[2][0]);
  if (Math.abs(det - 1) > 1e-10) throw new Error('Use a proper rotation, not a reflected coordinate frame.');
}
function requireFrame(frame: ViewFrame) {
  if (!frame || !finite3(frame.origin)) throw new Error('Use a finite world origin in millimetres.');
  requireRotation(frame.rotation);
}

/** Saved NSOP convention: R = Rx(tiltX) · Ry(tiltY) · Rz(tiltZ). */
export function placementRotation(tiltsDeg: number[]): number[][] {
  if (!finite3(tiltsDeg)) throw new Error('Use three finite tilt angles in degrees.');
  const [x, y, z] = tiltsDeg.map(v => v * (Math.PI / 180)),
    cx = Math.cos(x),
    sx = Math.sin(x),
    cy = Math.cos(y),
    sy = Math.sin(y),
    cz = Math.cos(z),
    sz = Math.sin(z);
  return [
    [cy * cz, -cy * sz, sy],
    [cx * sz + sx * sy * cz, cx * cz - sx * sy * sz, -sx * cy],
    [sx * sz - cx * sy * cz, sx * cz + cx * sy * sz, cx * cy],
  ];
}

/** Inverse of NSOP's Rx·Ry·Rz; choose an equivalent solution near prior tilts. */
export function placementAngles(R: number[][], nearTilts = [0, 0, 0]): number[] {
  requireRotation(R);
  if (!finite3(nearTilts)) throw new Error('Use three finite reference angles.');
  const degrees = 180 / Math.PI,
    cy = Math.hypot(R[0][0], R[0][1]);
  const near = (a: number, i: number) => a + 360 * Math.round((nearTilts[i] - a) / 360);
  if (cy < 1e-14) {
    const sign = R[0][2] >= 0 ? 1 : -1,
      z = nearTilts[2],
      combined = Math.atan2(sign * R[1][0], R[1][1]) * degrees;
    return [near(combined - sign * z, 0), near(sign * 90, 1), z];
  }
  const a = [
    Math.atan2(-R[1][2], R[2][2]) * degrees,
    Math.atan2(R[0][2], cy) * degrees,
    Math.atan2(-R[0][1], R[0][0]) * degrees,
  ];
  const candidates = [a, [a[0] + 180, 180 - a[1], a[2] + 180]].map(row => row.map(near));
  return candidates.reduce((best, row) =>
    row.reduce((s, v, i) => s + (v - nearTilts[i]) ** 2, 0) <
    best.reduce((s, v, i) => s + (v - nearTilts[i]) ** 2, 0)
      ? row
      : best,
  );
}

/** Fresh placement frames, independent of ray results or an older displayed pose. */
export function componentFrames(d: Design): Map<number, ViewFrame> {
  const scale = modelMillimetres(d);
  validatePlacementExpressions(d);
  if (d.mode !== 'NSC' || !d.objects?.length || !Number.isFinite(scale))
    throw new Error('Component placement requires a non-sequential model with supported units.');
  const frames = new Map<number, ViewFrame>([[0, {origin: [0, 0, 0], rotation: identity()}]]);
  for (const object of d.objects) {
    const p = nscPlacement(object),
      ref = p.reference < 0 ? object.index + p.reference : p.reference,
      parent = frames.get(ref);
    if (
      !Number.isSafeInteger(object.index) ||
      object.index < 1 ||
      frames.has(object.index) ||
      !Number.isInteger(p.reference) ||
      ref < 0 ||
      ref >= object.index ||
      !parent ||
      p.position.length !== 6 ||
      !p.position.every(Number.isFinite)
    )
      throw new Error(`Component ${object.index} has an invalid placement or reference.`);
    const offset = vector(
      parent.rotation,
      p.position.slice(0, 3).map(v => v * scale),
    );
    const expression = activePlacementExpression(d, object);
    const frame = expression
      ? evaluatePlacementExpression(expression, placementPoseTokens(object), scale, placementRotation)
      : {
          origin: parent.origin.map((v, i) => v + offset[i]),
          rotation: multiply(parent.rotation, placementRotation(p.position.slice(3))),
        };
    if (!finite3(frame.origin)) throw new Error(`Component ${object.index} has a nonfinite world placement.`);
    frames.set(object.index, frame);
  }
  frames.delete(0);
  return frames;
}

/** Optical +Z frame. A selected geometry landmark changes its origin, not its axis. */
export function componentFrame(
  d: Design,
  id: number,
  geometry: ViewGeometry[] = [],
  referenceLabel?: string,
): ViewFrame {
  const frame = componentFrames(d).get(id);
  if (!frame) throw new Error('Choose an existing component.');
  if (!referenceLabel) return frame;
  const rows = geometry.filter(g => g.object === id),
    g = rows[0];
  if (rows.length !== 1 || !g?.origin || !g.rotation)
    throw new Error('Wait for the selected component geometry to finish loading.');
  requireFrame({origin: g.origin, rotation: g.rotation});
  if (
    g.origin.some((v, i) => Math.abs(v - frame.origin[i]) > 1e-9) ||
    g.rotation.some((row, i) => row.some((v, j) => Math.abs(v - frame.rotation[i][j]) > 1e-11))
  )
    throw new Error('Wait for geometry matching the current component pose before choosing this landmark.');
  const refs = g.references?.filter(r => r.label === referenceLabel) ?? [];
  if (refs.length !== 1 || !finite3(refs[0].point))
    throw new Error('Choose an available component reference point.');
  return {origin: [...refs[0].point], rotation: frame.rotation};
}

// One immutable text transaction. Only six NSOP numeric tokens change; unknown
// records, line endings, references, material spelling and all metadata survive.
function applyPoses(d: Design, changes: Map<number, number[]>): Design {
  if (!changes.size) return d;
  if (!d.source) throw new Error('ZMX source is required.');
  const lines = d.source.text.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g)!.filter(line => line !== ''),
    sourceRows = lines.flatMap((line, i) => (/^\s*NSOP(?:\s|$)/i.test(line) ? [i] : []));
  if (sourceRows.length !== d.objects!.length) throw new Error('Source and object placements do not agree.');
  const numeric = (token: string) => {
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?$/.test(token))
      throw new Error('Invalid NSOP numeric value.');
    const v = Number(token.replace(/[dD]/, 'e'));
    if (!Number.isFinite(v)) throw new Error('Invalid NSOP numeric value.');
    return v;
  };
  const replace = (line: string, p: number[]) => {
    const spans = [...line.matchAll(/\S+/g)];
    if (spans.length < 7) throw new Error('A complete NSOP placement is required.');
    for (let a = 5; a >= 0; a--) {
      const span = spans[a + 1];
      if (!Object.is(numeric(span[0]), p[a])) {
        const value = Object.is(p[a], -0) ? '-0' : String(p[a]);
        line = line.slice(0, span.index) + value + line.slice(span.index! + span[0].length);
      }
    }
    return line;
  };
  const objects = d.objects!.map((object, i) => {
    const rawRows = object.raw.flatMap((line, j) => (/^\s*NSOP(?:\s|$)/i.test(line) ? [j] : []));
    if (rawRows.length !== 1) throw new Error('Each object requires one NSOP placement.');
    const a = object.raw[rawRows[0]].trim().split(/\s+/),
      b = lines[sourceRows[i]].trim().split(/\s+/);
    if (
      a.length !== b.length ||
      a.some((v, j) => (j === 0 ? v.toUpperCase() !== b[j].toUpperCase() : v !== b[j]))
    )
      throw new Error('Parsed and source placements do not agree.');
    const p = changes.get(object.index);
    if (!p) return object;
    const raw = [...object.raw];
    raw[rawRows[0]] = replace(raw[rawRows[0]], p);
    lines[sourceRows[i]] = replace(lines[sourceRows[i]], p);
    return {...object, raw};
  });
  return carryPlacementExpressions(d, {
    ...d,
    objects,
    source: {...d.source, text: lines.join('')},
    originalSource: d.originalSource ?? d.source,
  });
}

/** Apply one world rigid transform to an explicit part; all other world poses stay fixed. */
export function placeComponents(
  d: Design,
  selectedIds: number[],
  anchor: ViewFrame,
  target: ViewFrame,
): Design {
  requireFrame(anchor);
  requireFrame(target);
  if (!Array.isArray(selectedIds)) throw new Error('Select component objects.');
  if (!selectedIds.length) return d;
  const frames = componentFrames(d),
    selected = new Set(selectedIds),
    scale = modelMillimetres(d);
  if (selectedIds.some(id => !Number.isSafeInteger(id) || !frames.has(id)))
    throw new Error('Select existing component objects.');
  const sameRotation = sameMatrix(anchor.rotation, target.rotation),
    Q = sameRotation ? identity() : multiply(target.rotation, transpose(anchor.rotation)),
    delta = target.origin.map((v, i) => v - anchor.origin[i]);
  if (sameRotation && delta.every(v => v === 0)) return d;
  const changes = new Map<number, number[]>(),
    world = {origin: [0, 0, 0], rotation: identity()};
  for (const object of d.objects!) {
    const p = nscPlacement(object),
      ref = p.reference < 0 ? object.index + p.reference : p.reference,
      childMoves = selected.has(object.index),
      parentMoves = selected.has(ref);
    // A rigid transform shared by parent and child leaves all six local values
    // exactly unchanged, even when one ancestor occurs twice in the selection.
    if (childMoves === parentMoves) continue;
    const parent = ref ? frames.get(ref)! : world,
      old = frames.get(object.index)!;
    const arm = old.origin.map((v, i) => v - anchor.origin[i]);
    const shift = Q.map(
      (row, i) => delta[i] + row.reduce((sum, v, j) => sum + (v - (i === j ? 1 : 0)) * arm[j], 0),
    );
    const parentR = parentMoves ? multiply(Q, parent.rotation) : parent.rotation;
    const localDelta = vector(transpose(parentR), shift).map(v => ((childMoves ? 1 : -1) * v) / scale);
    const xyz = p.position.slice(0, 3).map((v, i) => (localDelta[i] === 0 ? v : v + localDelta[i]));
    let tilts = p.position.slice(3);
    if (!sameRotation) {
      const targetR = childMoves ? multiply(Q, old.rotation) : old.rotation;
      tilts = placementAngles(multiply(transpose(parentR), targetR), tilts);
    }
    const pose = [...xyz, ...tilts];
    if (!pose.every(Number.isFinite)) throw new Error('The resulting placement is not finite.');
    if (pose.some((v, i) => !Object.is(v, p.position[i]))) {
      if (!componentCanMove(object))
        throw new Error(
          `Resolve component ${object.index}'s placement pickups before changing this part's pose.`,
        );
      changes.set(object.index, pose);
    }
  }
  return applyPoses(d, changes);
}

/** Rotate about the anchor point by a proper rotation expressed in world axes. */
export function rotateComponents(
  d: Design,
  ids: number[],
  anchor: ViewFrame,
  worldRotation: number[][],
): Design {
  requireRotation(worldRotation);
  requireFrame(anchor);
  if (sameMatrix(worldRotation, identity())) return placeComponents(d, ids, anchor, anchor);
  return placeComponents(d, ids, anchor, {
    origin: [...anchor.origin],
    rotation: multiply(worldRotation, anchor.rotation),
  });
}

/** Right-handed world rotation, useful for dragging around a viewport normal. */
export function axisAngleRotation(axis: number[], angleRadians: number): number[][] {
  if (!Number.isFinite(angleRadians)) throw new Error('Use a finite rotation angle.');
  const n = unitDirection(axis);
  if (angleRadians === 0) return identity();
  const c = Math.cos(angleRadians),
    s = Math.sin(angleRadians),
    k = 1 - c;
  const [x, y, z] = n;
  return [
    [c + x * x * k, x * y * k - z * s, x * z * k + y * s],
    [y * x * k + z * s, c + y * y * k, y * z * k - x * s],
    [z * x * k - y * s, z * y * k + x * s, c + z * z * k],
  ];
}

/** Distance follows the reference's optical +Z. Reverse flips the placed part only. */
export function axisPlacementFrame(
  reference: ViewFrame,
  distanceMm: number,
  rollDeg = 0,
  reverse = false,
): ViewFrame {
  requireFrame(reference);
  if (!Number.isFinite(distanceMm) || !Number.isFinite(rollDeg) || typeof reverse !== 'boolean')
    throw new Error('Use finite axis distance and roll.');
  const origin = reference.origin.map((v, i) => v + distanceMm * reference.rotation[i][2]);
  const rotation = multiply(reference.rotation, placementRotation([reverse ? 180 : 0, 0, rollDeg]));
  requireFrame({origin, rotation});
  return {origin, rotation};
}
export function alignComponents(
  d: Design,
  ids: number[],
  anchor: ViewFrame,
  reference: ViewFrame,
  distanceMm: number,
  rollDeg = 0,
  reverse = false,
): Design {
  return placeComponents(d, ids, anchor, axisPlacementFrame(reference, distanceMm, rollDeg, reverse));
}

/** Orthogonal projection onto an optical line. Preserve axial station and orientation. */
export function snapToAxisFrame(anchor: ViewFrame, reference: ViewFrame): ViewFrame {
  requireFrame(anchor);
  requireFrame(reference);
  const u = reference.rotation.map(row => row[2]),
    arm = anchor.origin.map((v, i) => v - reference.origin[i]);
  const station = arm.reduce((sum, v, i) => sum + v * u[i], 0);
  const origin = reference.origin.map((v, i) => v + station * u[i]);
  requireFrame({origin, rotation: anchor.rotation});
  return {origin, rotation: anchor.rotation};
}

/** Arrow increments in the current orthographic viewing plane, in millimetres. */
export function viewNudgeDelta(
  horizontal: number,
  vertical: number,
  stepMm: number,
  basis: number[][],
): number[] {
  if (
    !Number.isFinite(horizontal) ||
    !Number.isFinite(vertical) ||
    !Number.isFinite(stepMm) ||
    stepMm <= 0 ||
    !Array.isArray(basis) ||
    basis.length !== 2 ||
    !basis.every(finite3)
  )
    throw new Error('Use a positive nudge distance and valid viewing axes.');
  for (let i = 0; i < 2; i++)
    for (let j = 0; j < 2; j++)
      if (Math.abs(basis[i].reduce((s, v, k) => s + v * basis[j][k], 0) - (i === j ? 1 : 0)) > 1e-10)
        throw new Error('The viewing axes must be orthonormal.');
  const delta = basis[0].map((v, i) => stepMm * (horizontal * v + vertical * basis[1][i]));
  if (!finite3(delta)) throw new Error('The nudge is not finite.');
  return delta;
}

/** Geometric specular direction only; callers must supply a real face normal. */
export function reflectedDirection(incoming: number[], normal: number[]): number[] {
  const i = unitDirection(incoming),
    n = unitDirection(normal),
    dot = i.reduce((s, v, k) => s + v * n[k], 0);
  return i.map((v, k) => v - 2 * dot * n[k]);
}
