import {decodeOpticalFile, type Design, type Glass} from './model.ts';
import {extractZarFiles} from './zar.ts';
import {parseAgf, parseNative, parseZmx} from './files.ts';
import {parseCoatingResponse} from './coating-response.ts';

export type ImportFile = {name: string; size: number; arrayBuffer: () => Promise<ArrayBuffer>};
export const sessionFileNote =
  'ZDA files hold window settings and saved analysis data. These contents are not imported or embedded in saved projects. Open the matching ZMX for the optical design.';
export async function expandOpticalArchives(files: ImportFile[]): Promise<ImportFile[]> {
  if (!files.some(file => /\.zar$/i.test(file.name))) return files;
  const expanded: ImportFile[] = [],
    lensBytes: Uint8Array[] = [];
  let total = 0;
  for (const file of files) {
    if (!/\.zar$/i.test(file.name)) {
      expanded.push(file);
      continue;
    }
    if (file.size > 25 * 1024 * 1024) throw new Error(`${file.name} exceeds the 25 MB optical-file limit.`);
    const entries = extractZarFiles(new Uint8Array(await file.arrayBuffer()));
    for (const entry of entries) {
      total += entry.bytes.length;
      if (total > 100 * 1024 * 1024) throw new Error('Archive selection exceeds the 100 MB expanded limit.');
      // Window settings and saved analyses do not describe the optical model.
      if (!/\.(?:zmx|agf|pob|dat|zec|grd)$/i.test(entry.name)) continue;
      expanded.push({
        name: entry.name,
        size: entry.bytes.length,
        arrayBuffer: async () => entry.bytes.slice().buffer as ArrayBuffer,
      });
    }
  }
  const unique: ImportFile[] = [];
  for (const file of expanded) {
    if (!/\.zmx$/i.test(file.name)) {
      unique.push(file);
      continue;
    }
    if (file.size > 25 * 1024 * 1024) throw new Error(`${file.name} exceeds the 25 MB optical-file limit.`);
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (lensBytes.some(prior => prior.length === bytes.length && prior.every((v, i) => v === bytes[i])))
      continue;
    lensBytes.push(bytes);
    unique.push({
      ...file,
      name: file.name,
      size: file.size,
      arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer,
    });
  }
  return unique;
}
export async function importOpticalFiles(selected: ImportFile[]) {
  const files = await expandOpticalArchives(selected);
  let design: Design | undefined;
  const dependencies: NonNullable<Design['dependencies']> = [];
  const glasses: Glass[] = [],
    companions: {name: string; size: number}[] = [];
  for (const file of files) {
    // Session files can be large and binary. Do not decode them as prescriptions.
    if (/\.zda$/i.test(file.name)) {
      companions.push({name: file.name, size: file.size});
      continue;
    }
    if (file.size > 25 * 1024 * 1024) throw new Error(`${file.name} exceeds the 25 MB optical-file limit.`);
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (/\.zec$/i.test(file.name)) {
      let binary = '';
      for (let i = 0; i < bytes.length; i += 32768)
        binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
      dependencies.push({name: file.name, text: btoa(binary), encoding: 'base64', kind: 'encrypted-coating'});
      continue;
    }
    const decoded = decodeOpticalFile(bytes);
    if (
      decoded.text.trimStart().startsWith('{') &&
      JSON.parse(decoded.text)?.format === 'optical-workbench-coating-response'
    ) {
      const response = parseCoatingResponse(decoded.text);
      dependencies.push({
        name: file.name,
        text: JSON.stringify({...response, mode: 'samples'}),
        encoding: 'utf-8',
        kind: 'coating-response',
      });
      continue;
    }
    if (/\.(pob|dat|grd)$/i.test(file.name)) {
      dependencies.push({
        name: file.name,
        text: decoded.text,
        encoding: decoded.encoding,
        kind: /\.pob$/i.test(file.name)
          ? 'polygon'
          : /coat/i.test(file.name) || /^\s*(?:MATE|COAT|TABLE|IDEAL2?|ENCRYPTED)\s+\S+/im.test(decoded.text)
            ? 'coatings'
            : 'data',
      });
      continue;
    }
    if (/^\s*NM\s+\S+/im.test(decoded.text)) glasses.push(...parseAgf(decoded.text, file.name));
    else {
      if (design)
        throw new Error(
          'Open one optical system at a time; additional catalogue and ZDA session files may be selected with it.',
        );
      if (decoded.text.trimStart().startsWith('{')) design = parseNative(decoded.text);
      else {
        design = parseZmx(decoded.text, file.name, decoded.encoding);
        if (design.source) design.source.bom = decoded.bom;
      }
    }
  }
  return {design, glasses, companions, dependencies};
}

// An explicitly opened catalogue replaces prior definitions of its glass names.
// Multiple competing definitions in the same selection remain ambiguous.
export function mergeImportedGlasses(existing: Glass[], incoming: Glass[]): Glass[] {
  const names = new Set(incoming.map(g => g.name));
  const unique = Array.from(
    new Map(incoming.map(g => [g.catalog + '\n' + g.name + '\n' + g.raw.join('\n'), g])).values(),
  );
  return [...existing.filter(g => !names.has(g.name)), ...unique];
}
