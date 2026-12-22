// Lossless physical translation messages. No optical calculation is bypassed.
// Designs are immutable JSON-like data; shared object references short-circuit.
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const record = value =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const keys = (value, exclude) =>
  Object.keys(value).filter(key => value[key] !== undefined && !exclude?.has(key));
function equal(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (own(a, i) !== own(b, i) || !equal(a[i], b[i])) return false;
    return true;
  }
  return equalExcept(a, b);
}
function equalExcept(a, b, exclude) {
  if (a === b) return true;
  if (!record(a) || !record(b)) return false;
  // The editor introduces undefined optional fields on first edit. JSON omits
  // them; absence and undefined are equivalent only for object properties.
  const ak = keys(a, exclude),
    bk = keys(b, exclude);
  return ak.length === bk.length && ak.every(key => own(b, key) && equal(a[key], b[key]));
}
const designExceptions = new Set(['objects', 'source', 'originalSource']);
const sourceExceptions = new Set(['text']);
const objectExceptions = new Set(['raw']);
// Keys are immutable editor/worker values. Entries vanish with their keys and
// contain only validated text inventories, never propagated optical results.
const inventories = new WeakMap();
const rawInventories = new WeakMap();
const numericToken = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?$/;
function number(token) {
  if (typeof token !== 'string' || !numericToken.test(token)) throw new Error('Invalid NSOP numeric token.');
  const value = Number(token.replace(/[dD]/, 'e'));
  if (!Number.isFinite(value)) throw new Error('NSOP coordinates and tilts must be finite.');
  return value;
}
const tokens = line => (typeof line === 'string' ? (line.match(/\S+/g) ?? []) : []);
const isPlacement = line => typeof line === 'string' && /^\s*NSOP(?:\s|$)/.test(line);
const sourceLines = text => text.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g).filter(line => line !== '');
function placement(line) {
  const parts = tokens(line);
  if (parts[0] !== 'NSOP' || parts.length < 7) throw new Error('Expected an NSOP placement.');
  return {parts, values: parts.slice(1, 7).map(number)};
}
function linePair(a, b) {
  if (a === b) return true;
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (!isPlacement(a) || !isPlacement(b)) return false;
  const old = placement(a),
    next = placement(b);
  return (
    old.parts.length === next.parts.length &&
    old.parts.slice(7).every((token, i) => token === next.parts[i + 7]) &&
    old.values.slice(3).every((value, i) => Object.is(value, next.values[i + 3]))
  );
}
function linePairs(a, b) {
  if (a === b) return true;
  return (
    Array.isArray(a) &&
    Array.isArray(b) &&
    a.length === b.length &&
    a.every((line, i) => linePair(line, b[i]))
  );
}
function rawInventory(raw) {
  const cached = rawInventories.get(raw);
  if (cached) return cached;
  const rows = [];
  for (let i = 0; i < raw.length; i++) {
    if (typeof raw[i] !== 'string') throw new Error('Object records must be text.');
    if (isPlacement(raw[i])) rows.push({line: i, ...placement(raw[i])});
  }
  if (rows.length !== 1) throw new Error('Each object requires exactly one NSOP record.');
  rawInventories.set(raw, rows[0]);
  return rows[0];
}
function inventory(design) {
  const cached = inventories.get(design);
  if (cached) return cached;
  if (
    !record(design) ||
    design.mode !== 'NSC' ||
    !Array.isArray(design.objects) ||
    !design.objects.length ||
    !record(design.source) ||
    typeof design.source.text !== 'string'
  )
    throw new Error('A complete NSC design is required.');
  const lines = sourceLines(design.source.text),
    textRows = [],
    ids = new Set(),
    rows = [];
  for (let i = 0; i < lines.length; i++)
    if (isPlacement(lines[i])) textRows.push({line: i, ...placement(lines[i])});
  if (textRows.length !== design.objects.length)
    throw new Error('Source and object NSOP inventories differ.');
  for (let i = 0; i < design.objects.length; i++) {
    const object = design.objects[i];
    if (
      !record(object) ||
      !Number.isSafeInteger(object.index) ||
      object.index < 1 ||
      ids.has(object.index) ||
      !Array.isArray(object.raw)
    )
      throw new Error('Unique NSC object identities are required.');
    ids.add(object.index);
    const raw = rawInventory(object.raw);
    if (!equal(raw.parts, textRows[i].parts)) throw new Error('Parsed and source NSOP records do not agree.');
    rows.push({
      object: object.index,
      rawLine: raw.line,
      sourceLine: textRows[i].line,
      xyz: raw.values.slice(0, 3),
    });
  }
  const result = {lines, rows};
  inventories.set(design, result);
  return result;
}

/** All absolute local NSOP XYZ values, or null if any other physical input changed. */
export function translationPositions(previousDesign, nextDesign) {
  try {
    const previous = inventory(previousDesign),
      next = previousDesign === nextDesign ? previous : inventory(nextDesign);
    if (!equalExcept(previousDesign, nextDesign, designExceptions)) return null;
    const original = previousDesign.originalSource;
    if (original !== undefined) {
      if (!equal(original, nextDesign.originalSource)) return null;
    } else if (
      nextDesign.originalSource !== undefined &&
      !equal(previousDesign.source, nextDesign.originalSource)
    )
      return null;
    if (
      !equalExcept(previousDesign.source, nextDesign.source, sourceExceptions) ||
      !linePairs(previous.lines, next.lines)
    )
      return null;
    if (previousDesign.objects.length !== nextDesign.objects.length) return null;
    for (let i = 0; i < previousDesign.objects.length; i++) {
      const a = previousDesign.objects[i],
        b = nextDesign.objects[i];
      if (!equalExcept(a, b, objectExceptions) || !linePairs(a.raw, b.raw)) return null;
    }
    return next.rows.map(({object, xyz}) => ({object, xyz: [...xyz]}));
  } catch {
    return null;
  }
}

function replaceXYZ(line, xyz) {
  const spans = [...line.matchAll(/\S+/g)];
  let output = line;
  // Replace from the end to preserve original indices, whitespace, line endings,
  // unchanged numeric tokens, all tilt spelling and every material token.
  for (let axis = 2; axis >= 0; axis--) {
    const span = spans[axis + 1];
    if (!Object.is(number(span[0]), xyz[axis])) {
      const value = Object.is(xyz[axis], -0) ? '-0' : String(xyz[axis]);
      output = output.slice(0, span.index) + value + output.slice(span.index + span[0].length);
    }
  }
  return output;
}

/** Rebuild only raw NSOP XYZ and source.text; rejects partial/invalid inventories. */
export function applyPlacementPositions(design, positions) {
  const base = inventory(design);
  if (!Array.isArray(positions) || positions.length !== base.rows.length)
    throw new Error('All current object positions are required.');
  const byId = new Map(),
    expected = new Set(base.rows.map(row => row.object));
  for (const entry of positions) {
    if (
      !record(entry) ||
      Object.keys(entry).length !== 2 ||
      !own(entry, 'object') ||
      !own(entry, 'xyz') ||
      !Number.isSafeInteger(entry.object) ||
      !expected.has(entry.object) ||
      byId.has(entry.object) ||
      !Array.isArray(entry.xyz) ||
      entry.xyz.length !== 3 ||
      ![0, 1, 2].every(
        i => own(entry.xyz, i) && typeof entry.xyz[i] === 'number' && Number.isFinite(entry.xyz[i]),
      )
    ) {
      throw new Error('Positions require unique current object IDs and three finite XYZ values.');
    }
    byId.set(entry.object, entry.xyz);
  }
  let lines = base.lines,
    objects = design.objects,
    rows = base.rows;
  for (let i = 0; i < design.objects.length; i++) {
    const object = design.objects[i];
    const row = base.rows[i],
      xyz = byId.get(row.object);
    if (row.xyz.every((value, axis) => Object.is(value, xyz[axis]))) continue;
    const rawLine = replaceXYZ(object.raw[row.rawLine], xyz),
      textLine = replaceXYZ(lines[row.sourceLine], xyz);
    if (objects === design.objects) {
      objects = [...objects];
      lines = [...lines];
      rows = [...rows];
    }
    const raw = [...object.raw];
    raw[row.rawLine] = rawLine;
    lines[row.sourceLine] = textLine;
    objects[i] = {...object, raw};
    rows[i] = {...row, xyz: [...xyz]};
    rawInventories.set(raw, {line: row.rawLine, ...placement(rawLine)});
  }
  if (objects === design.objects) return design;
  const result = {...design, objects, source: {...design.source, text: lines.join('')}};
  // This construction changed only known XYZ tokens of an already validated
  // inventory. Seed its exact successor instead of rescanning 250 KB of text.
  inventories.set(result, {lines, rows});
  return result;
}

/** One UI translation transaction, retaining archive bookkeeping and inventory. */
export function translateObjectPositions(design, positions) {
  const translated = applyPlacementPositions(design, positions);
  if (translated === design) return design;
  // Match the editor's archive and optional-field bookkeeping. Current metadata
  // and library references remain intact because no parameter/type has changed.
  const result = {
    ...translated,
    source: {...translated.source, bom: design.source.bom},
    originalSource: design.originalSource ?? design.source,
    dependencies: design.dependencies,
    companions: design.companions,
    nscCoatingRestore: design.nscCoatingRestore,
    nscWorkspace: design.nscWorkspace,
  };
  inventories.set(result, inventories.get(translated));
  return result;
}

/** UI translation without a complete ZMX reparse; XYZ stays in local model units. */
export function translateObjectPosition(design, objectId, xyz) {
  const base = inventory(design);
  if (!Number.isSafeInteger(objectId) || !base.rows.some(row => row.object === objectId))
    throw new Error('Unknown NSC object.');
  const positions = base.rows.map(row => ({
    object: row.object,
    xyz: row.object === objectId ? xyz : row.xyz,
  }));
  return translateObjectPositions(design, positions);
}
