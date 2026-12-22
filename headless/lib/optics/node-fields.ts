import {MAX_TRACE_RAYS} from './nsc-workspace.ts';
import type {Design, NscObject} from './model.ts';
import type {GraphNode} from './optical-graph-model.ts';
import {componentFrame, placeComponents, placementAngles, placementRotation} from './component-placement.ts';
import {componentCanMove, modelMillimetres} from './detector-edit.ts';
import {editNscObject, editNscFaceCoating, nscFaceCoatings, nscParameters, nscPlacement} from './nsc-edit.ts';
import {nscWorkspaceSettings} from './nsc-workspace.ts';

export type NodeFieldId =
  | `world.${'x' | 'y' | 'z' | 'tiltX' | 'tiltY' | 'tiltZ'}`
  | `source.${'enabled' | 'power' | 'wavelength' | 'rays' | 'color'}`
  | `detector.${'width' | 'height' | 'pixelsX' | 'pixelsY' | 'absorb'}`
  | `object:${number}:parameter:${number}`
  | `object:${number}:material`
  | `object:${number}:coating:${number}`
  | `object:${number}:source:${'enabled' | 'rays' | 'color'}`;
export type NodeFieldValue = number | string | boolean;
export type NodeField = {
  id: NodeFieldId;
  label: string;
  unit: string;
  kind: 'number' | 'boolean' | 'select' | 'color' | 'text';
  value: NodeFieldValue;
  options?: {value: NodeFieldValue; label: string}[];
  section: 'compact' | 'advanced';
  object?: number;
  objectLabel?: string;
  available: boolean;
  reason?: string;
  min?: number;
  max?: number;
  exclusiveMin?: number;
  integer?: boolean;
  /** Equal keys identify like-for-like controls, independent of object indices. */
  compatibilityKey: string;
  shareable: boolean;
};
type FieldInput = Omit<NodeField, 'available' | 'compatibilityKey' | 'shareable'> &
  Partial<Pick<NodeField, 'available' | 'compatibilityKey' | 'shareable'>>;
const number = (value: string) => Number(value.replace(/[dD]/, 'e'));
const parameter = (o: NscObject, index: number) => o.parameters.filter(p => Number(p.index) === index);
const fixedParameter = (extra: string[]) =>
  !extra.length ||
  (extra.length === 6 &&
    extra[5] === '""' &&
    extra.slice(0, 5).every((v, i) => number(v) === [0, 0, 1, 0, 0][i]));
const parameterValue = (o: NscObject, index: number) => number(parameter(o, index)[0]?.value ?? 'NaN');
const reasonForParameter = (o: NscObject, index: number) => {
  const values = parameter(o, index);
  if (values.length !== 1) return 'This field needs one explicit saved parameter.';
  if (!Number.isFinite(number(values[0].value))) return 'The saved parameter is not a finite number.';
  if (!fixedParameter(values[0].extra)) return 'Resolve this parameter pickup or expression before editing.';
  return undefined;
};
function objectsForNode(d: Design, node: GraphNode): NscObject[] {
  if (
    !node.objects.length ||
    new Set(node.objects).size !== node.objects.length ||
    !node.objects.includes(node.anchor)
  )
    throw new Error('Choose a component with valid objects and an anchor.');
  return node.objects.map(id => {
    const found = (d.objects ?? []).filter(o => o.index === id);
    if (found.length !== 1) throw new Error('This component no longer has uniquely identified objects.');
    return found[0];
  });
}
function parameterUnit(d: Design, o: NscObject, index: number): string {
  const label = nscParameters[o.type]?.[index - 1] ?? '';
  if (o.type === 'NSC_SR2A')
    return index === 3
      ? 'W'
      : [6, 7].includes(index)
        ? d.units.toLowerCase()
        : [8, 9].includes(index)
          ? '°'
          : '';
  if (o.type === 'NSC_DETE')
    return index <= 2 ? d.units.toLowerCase() : index >= 12 && index <= 15 ? '°' : '';
  if (/radius|width|thickness|length|local Z step/i.test(label)) return d.units.toLowerCase();
  // Unmapped imported parameters retain their original units without guessing.
  return '';
}
function coatingSuggestions(d: Design, o: NscObject, face: number, current: string) {
  const names = new Set<string>(['_NONE_', current]);
  const restored = d.nscCoatingRestore?.[`${o.surface}:${o.index}:${face}`];
  if (restored) names.add(restored);
  for (const dep of d.dependencies ?? [])
    if (dep.kind === 'coatings') {
      for (const line of dep.text.split(/\r?\n/)) {
        const match = line.split('!')[0].match(/^\s*(?:COAT|TABLE|IDEAL|IDEAL2|ENCRYPTED)\s+(\S+)/i);
        if (match) names.add(match[1]);
      }
    }
  return [...names].filter(Boolean).map(value => ({value, label: value === '_NONE_' ? 'No coating' : value}));
}

/** One inventory for compact controls, pin choices and shared parameter targets. */
export function describeNodeFields(d: Design, node: GraphNode): NodeField[] {
  const objects = objectsForNode(d, node),
    fields: NodeField[] = [],
    scale = modelMillimetres(d);
  const add = (field: FieldInput) =>
    fields.push({available: true, shareable: true, compatibilityKey: field.id, ...field});
  const editable = d.source && d.mode === 'NSC' ? undefined : 'Open an editable non-sequential prescription.';
  let frame: ReturnType<typeof componentFrame> | undefined,
    placementReason = editable;
  try {
    frame = componentFrame(d, node.anchor);
  } catch (error) {
    placementReason = error instanceof Error ? error.message : String(error);
  }
  // A selected/reference edge needs compensation whenever only one end moves.
  const selected = new Set(node.objects);
  for (const o of d.objects ?? []) {
    const p = nscPlacement(o),
      ref = p.reference < 0 ? o.index + p.reference : p.reference;
    if (selected.has(o.index) !== selected.has(ref) && !componentCanMove(o))
      placementReason = `Resolve component ${o.index}'s placement pickups before changing this part's pose.`;
  }
  if (node.fixed) placementReason = 'Unlock this component before changing its pose.';
  const angles = frame ? placementAngles(frame.rotation) : [NaN, NaN, NaN];
  for (let i = 0; i < 3; i++) {
    add({
      id: `world.${(['x', 'y', 'z'] as const)[i]}`,
      label: `World ${['X', 'Y', 'Z'][i]}`,
      unit: 'mm',
      kind: 'number',
      value: frame?.origin[i] ?? NaN,
      section: 'compact',
      available: !placementReason,
      reason: placementReason,
    });
  }
  for (let i = 0; i < 3; i++)
    add({
      id: `world.${(['tiltX', 'tiltY', 'tiltZ'] as const)[i]}`,
      label: `World tilt ${['X', 'Y', 'Z'][i]}`,
      unit: '°',
      kind: 'number',
      value: angles[i],
      section: 'compact',
      available: !placementReason,
      reason: placementReason,
    });
  const sources = objects.filter(o => o.type === 'NSC_SR2A'),
    detectors = objects.filter(o => o.type === 'NSC_DETE');
  const workspace = nscWorkspaceSettings(d);
  const sourceFields = (o: NscObject, compact: boolean) => {
    const choice = workspace.sources[o.index],
      section = compact ? 'compact' : 'advanced';
    const scoped = (name: 'enabled' | 'rays' | 'color'): NodeFieldId =>
      compact ? `source.${name}` : `object:${o.index}:source:${name}`;
    const context = {object: o.index, objectLabel: o.comment || `Source ${o.index}`, section} as const;
    add({
      ...context,
      id: scoped('enabled'),
      label: 'Enabled',
      unit: '',
      kind: 'boolean',
      value: choice.enabled,
      compatibilityKey: 'source.enabled',
    });
    add({
      ...context,
      id: scoped('rays'),
      label: 'Ray count',
      unit: 'rays',
      kind: 'number',
      value: choice.rays,
      min: 1,
      max: MAX_TRACE_RAYS,
      integer: true,
      compatibilityKey: 'source.rays',
    });
    add({
      ...context,
      id: scoped('color'),
      label: 'Display colour',
      unit: '',
      kind: 'color',
      value: choice.color,
      compatibilityKey: 'source.color',
    });
    if (!compact) return;
    for (const [id, label, index, unit] of [
      ['source.power', 'Power', 3, 'W'],
      ['source.wavelength', 'Wavelength', 4, ''],
    ] as const) {
      const reason = editable ?? reasonForParameter(o, index);
      add({
        ...context,
        id,
        label,
        unit,
        kind: id === 'source.wavelength' ? 'select' : 'number',
        value: parameterValue(o, index),
        available: !reason,
        reason,
        min: 0,
        ...(id === 'source.wavelength'
          ? {
              integer: true,
              max: d.wavelengths.length,
              options: [
                {value: 0, label: '0 · Weighted spectrum'},
                ...d.wavelengths.map((w, i) => ({
                  value: i + 1,
                  label: `${i + 1} · ${Number((w.value * 1000).toPrecision(8))} nm`,
                })),
              ],
            }
          : {}),
      });
    }
  };
  for (const source of sources) sourceFields(source, sources.length === 1);
  if (detectors.length === 1) {
    const o = detectors[0],
      context = {
        object: o.index,
        objectLabel: o.comment || `Detector ${o.index}`,
        section: 'compact',
      } as const;
    for (const [id, label, index] of [
      ['detector.width', 'Width', 1],
      ['detector.height', 'Height', 2],
      ['detector.pixelsX', 'X pixels', 3],
      ['detector.pixelsY', 'Y pixels', 4],
    ] as const) {
      const dimension = index <= 2,
        other = parameterValue(o, index === 3 ? 4 : 3),
        reason =
          editable ??
          reasonForParameter(o, index) ??
          (dimension && !Number.isFinite(scale) ? 'Supported model units are required.' : undefined);
      add({
        ...context,
        id,
        label,
        unit: dimension ? 'mm' : 'pixels',
        kind: 'number',
        value: parameterValue(o, index) * (dimension ? 2 * scale : 1),
        available: !reason,
        reason,
        ...(dimension
          ? {exclusiveMin: 0}
          : {
              min: 1,
              max: Number.isFinite(other) && other >= 1 ? Math.floor(4_000_000 / other) : 4_000_000,
              integer: true,
            }),
      });
    }
    const material = nscPlacement(o).material;
    const reason =
      editable ??
      (!['', 'AIR', 'ABSORB'].includes(material.toUpperCase())
        ? 'This detector has a custom material. Edit its material in advanced settings.'
        : undefined);
    add({
      ...context,
      id: 'detector.absorb',
      label: 'Absorb detected rays',
      unit: '',
      kind: 'boolean',
      value: material.toUpperCase() === 'ABSORB',
      available: !reason,
      reason,
    });
  }
  for (const o of objects) {
    const context = {
      object: o.index,
      objectLabel: o.comment || `Object ${o.index}`,
      section: 'advanced',
    } as const;
    for (const p of o.parameters) {
      const index = Number(p.index);
      if (!Number.isSafeInteger(index) || index < 0) continue;
      const reason = editable ?? reasonForParameter(o, index),
        label = nscParameters[o.type]?.[index - 1] ?? `Parameter ${index}`;
      const constraints =
        o.type === 'NSC_SR2A' && index === 3
          ? {min: 0}
          : o.type === 'NSC_SR2A' && index === 4
            ? {min: 0, max: d.wavelengths.length, integer: true}
            : o.type === 'NSC_DETE' && [1, 2].includes(index)
              ? {exclusiveMin: 0}
              : o.type === 'NSC_DETE' && [3, 4].includes(index)
                ? {min: 1, max: 4_000_000, integer: true}
                : {};
      add({
        ...context,
        id: `object:${o.index}:parameter:${index}`,
        label:
          o.type === 'NSC_SR2A' && index === 2
            ? 'Saved analysis rays'
            : o.type === 'NSC_SR2A' && index === 5
              ? 'Saved display colour index'
              : label,
        unit: parameterUnit(d, o, index),
        kind: 'number',
        value: number(p.value),
        available: !reason,
        reason,
        ...constraints,
        compatibilityKey: `parameter:${o.type}:${index}:${parameterUnit(d, o, index)}`,
      });
    }
    const material = nscPlacement(o).material;
    add({
      ...context,
      id: `object:${o.index}:material`,
      label: 'Material',
      unit: '',
      kind: 'text',
      value: material,
      available: !editable,
      reason: editable,
      compatibilityKey: 'material',
      options: [...new Set([material, '', 'AIR', 'MIRROR', 'ABSORB', ...d.glasses.map(g => g.name)])].map(
        value => ({value, label: value || 'Air (blank)'}),
      ),
    });
    const faces = nscFaceCoatings(o);
    for (const face of new Map(faces.map(f => [f.face, f])).values()) {
      const reason =
        editable ??
        (faces.filter(f => f.face === face.face).length !== 1
          ? 'Resolve duplicate coating assignments before editing this face.'
          : undefined);
      add({
        ...context,
        id: `object:${o.index}:coating:${face.face}`,
        label: `Face ${face.face} coating`,
        unit: '',
        kind: 'text',
        value: face.name,
        available: !reason,
        reason,
        compatibilityKey: 'coating',
        options: coatingSuggestions(d, o, face.face, face.name),
      });
    }
  }
  return fields;
}
export function nodeField(d: Design, node: GraphNode, id: NodeFieldId): NodeField | undefined {
  return describeNodeFields(d, node).find(field => field.id === id);
}

/** Returns a user-facing message; accepted values retain their declared type. */
export function validateNodeFieldValue(field: NodeField, value: unknown): string | null {
  if (!field.available) return field.reason ?? 'This field is unavailable.';
  if (field.kind === 'number' || (field.kind === 'select' && typeof field.value === 'number')) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 'Enter a finite number.';
    if (field.integer && !Number.isSafeInteger(value)) return 'Enter a whole number.';
    if (field.min !== undefined && value < field.min) return `Use a value of at least ${field.min}.`;
    if (field.max !== undefined && value > field.max) return `Use a value no greater than ${field.max}.`;
    if (field.exclusiveMin !== undefined && value <= field.exclusiveMin)
      return `Use a value greater than ${field.exclusiveMin}.`;
  } else if (field.kind === 'boolean') {
    if (typeof value !== 'boolean') return 'Choose enabled or disabled.';
  } else {
    if (typeof value !== 'string' || /[\r\n\0]/.test(value)) return 'Enter a single line of text.';
    if (field.kind === 'color' && !/^#[\da-f]{6}$/i.test(value)) return 'Choose a six-digit hex colour.';
    if (field.id.includes(':coating:') && (!value || /[\s"]/u.test(value)))
      return 'Enter one coating name without spaces or quotes.';
  }
  if (field.kind === 'select' && field.options && !field.options.some(option => option.value === value))
    return 'Choose an available option.';
  return null;
}

/** A single immutable field edit. Graph follow propagation stays with the caller. */
export function applyNodeField(d: Design, node: GraphNode, id: NodeFieldId, value: NodeFieldValue): Design {
  const field = nodeField(d, node, id);
  if (!field) throw new Error('This setting is not available on the selected component.');
  const error = validateNodeFieldValue(field, value);
  if (error) throw new Error(error);
  if (Object.is(value, field.value)) return d;
  if (id.startsWith('world.')) {
    const anchor = componentFrame(d, node.anchor),
      target = {origin: [...anchor.origin], rotation: anchor.rotation};
    const axis = ['world.x', 'world.y', 'world.z'].indexOf(id);
    if (axis >= 0) target.origin[axis] = value as number;
    else {
      const angles = placementAngles(anchor.rotation);
      angles[['world.tiltX', 'world.tiltY', 'world.tiltZ'].indexOf(id)] = value as number;
      target.rotation = placementRotation(angles);
    }
    return placeComponents(d, node.objects, anchor, target);
  }
  const object = d.objects!.find(o => o.index === field.object)!;
  const sourceName = id.startsWith('source.')
    ? id.slice(7)
    : id.match(/^object:\d+:source:(enabled|rays|color)$/)?.[1];
  if (sourceName && ['enabled', 'rays', 'color'].includes(sourceName)) {
    const workspace = nscWorkspaceSettings(d),
      choice = workspace.sources[object.index];
    return {
      ...d,
      nscWorkspace: {
        ...workspace,
        sources: {...workspace.sources, [object.index]: {...choice, [sourceName]: value}},
      },
    };
  }
  let index: number | undefined,
    numeric = value as number;
  if (id === 'source.power') index = 3;
  if (id === 'source.wavelength') index = 4;
  if (id === 'detector.width' || id === 'detector.height') {
    index = id === 'detector.width' ? 1 : 2;
    numeric /= 2 * modelMillimetres(d);
  }
  if (id === 'detector.pixelsX' || id === 'detector.pixelsY') index = id === 'detector.pixelsX' ? 3 : 4;
  const parameterMatch = id.match(/^object:\d+:parameter:(\d+)$/);
  if (parameterMatch) index = Number(parameterMatch[1]);
  if (index !== undefined) {
    if (
      object.type === 'NSC_DETE' &&
      [3, 4].includes(index) &&
      numeric * parameterValue(object, index === 3 ? 4 : 3) > 4_000_000
    )
      throw new Error('Use no more than 4 million pixels per detector.');
    return editNscObject(d, object, {parameter: {index: String(index), value: numeric}});
  }
  if (id === 'detector.absorb') return editNscObject(d, object, {material: value ? 'ABSORB' : ''});
  if (id.endsWith(':material')) return editNscObject(d, object, {material: value as string});
  const coatingMatch = id.match(/^object:\d+:coating:(\d+)$/);
  if (coatingMatch) return editNscFaceCoating(d, object, Number(coatingMatch[1]), value as string);
  throw new Error('This setting does not have an editor.');
}
