import {exampleDesign, textDesignMode, type Design, type NscObject} from './model.ts';

// Source inventory. The NSC editor and solver consume it independently of sequential surfaces.
// Retaining the complete source is mandatory: this view is not an NSC serializer.
export function inspectNonSequential(text: string, name: string, encoding: string): Design {
  const d = exampleDesign('new');
  Object.assign(d, {
    name: name.replace(/\.[^.]+$/, ''),
    mode: textDesignMode(text),
    surfaces: [],
    objects: [],
    fields: [],
    wavelengths: [],
    catalogs: [],
    header: [],
    issues: [],
    source: {name, text, encoding},
  });
  let surface = -1,
    object: NscObject | undefined,
    index = 0,
    waveCount = 0;
  // Headless, December 2026 bug hunt (divergence from v48): a line inside an
  // object block that is not an object record ended the object, and every
  // later record of that object (parameters, coatings, face settings) was
  // dropped without a message. Such lines are now held back and, when another
  // object record follows in the same surface, kept in the object's raw
  // records in file order, where the engine's record whitelist rejects them.
  // Lines after the last object record of a surface are the surface's own
  // records (DISZ, DIAM, ...) and are left out as before. Object records are
  // NSO.. and NSC..; a merit-function operand such as NSDD after the object
  // list is not one. Bare carriage returns are read as line ends.
  let held: string[] = [];
  const waves = new Map<number, {value: number; weight: number}>();
  for (const raw of text.split(/\r\n?|\n/)) {
    const parts = raw.trim().split(/\s+/),
      key = parts.shift()?.toUpperCase();
    if (!key) continue;
    if (key === 'SURF') {
      surface = Number(parts[0]);
      object = undefined;
      held = [];
      index = 0;
      continue;
    }
    if (surface < 0) {
      d.header.push(raw);
      if (key === 'NAME' && parts.join(' ').trim()) d.name = parts.join(' ');
      if (key === 'UNIT') d.units = parts[0];
      if (key === 'GCAT') d.catalogs = parts;
      if (key === 'FTYP') waveCount = Number(parts[3]);
      if (key === 'WAVM') waves.set(Number(parts[0]), {value: Number(parts[1]), weight: Number(parts[2])});
      if (key === 'PWAV') d.primary = Number(parts[0]) - 1;
      continue;
    }
    if (object && held.length && /^NS[A-Z0-9]+$/.test(key)) {
      if (/^NS[OC]/.test(key)) object.raw.push(...held);
      else object = undefined;
      held = [];
    }
    if (key === 'NSOH') {
      object = {
        index: ++index,
        surface,
        type: parts[0] ?? 'Unknown',
        comment: parts.slice(3).join(' '),
        raw: [raw],
        parameters: [],
      };
      d.objects!.push(object);
    } else if (object && /^NS[A-Z0-9]+$/.test(key)) {
      object.raw.push(raw);
      if (key === 'NSOD')
        object.parameters.push({index: parts[0] ?? '', value: parts[1] ?? '', extra: parts.slice(2)});
    } else if (object) held.push(raw);
  }
  d.wavelengths = [...waves]
    .filter(([i]) => !waveCount || i <= waveCount)
    .sort(([a], [b]) => a - b)
    .map(([, w]) => w)
    .filter(w => Number.isFinite(w.value) && Number.isFinite(w.weight));
  d.issues.push({
    severity: 'info',
    message: `${d.objects!.length} non-sequential object records are available for inspection. All source records, including zero-indexed group parameters, are retained without conversion.`,
  });
  d.issues.push({
    severity: 'warning',
    message:
      'Saved source, detector, material, coating, scattering, solve and external-file records have not been evaluated. The object inventory does not establish that the system is complete or physically validated.',
  });
  return d;
}
