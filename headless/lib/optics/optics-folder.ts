import {missingGradientMaterials, withoutSupersededKnownGradient} from './component-data.ts';
import {decodeOpticalFile, type Design, type Glass} from './model.ts';
import {parseAgf} from './files.ts';
import {nscPlacement} from './nsc-edit.ts';
import {importOpticalFiles, type ImportFile} from './import.ts';
import {parseCoatingResponse, mergeOpticalDependencies} from './coating-response.ts';

export type FolderFile = ImportFile & {webkitRelativePath?: string; relativePath?: string};
const basename = (name: string) => name.replace(/\\/g, '/').split('/').pop()!.replace(/^"|"$/g, '');
const pathOf = (file: FolderFile) =>
  (file.webkitRelativePath || file.relativePath || file.name).replace(/\\/g, '/');
const responseFile = (file: FolderFile) =>
  /(^|\/)coatings\/[^/]+(?:\.coating-response|_coating_responses)\.json$/i.test(pathOf(file));
const coatingName = (name: string) => name.toUpperCase().replace(/\.ZEC$/, '');
type ResponseIdentity =
  | {name: string; kind?: 'encrypted-sha256'; sha256: string}
  | {
      name: string;
      kind: 'table-definition-v1';
      definition: {kind: 'TABLE'; anglesDeg: number[]; wavelengthsUm: number[]; values: number[][][]};
    };

function responseData(text: string) {
  const data = parseCoatingResponse(text),
    bindings: unknown = JSON.parse(text).coatings;
  if (
    !Array.isArray(bindings) ||
    !bindings.length ||
    bindings.some(c => {
      if (typeof c?.name !== 'string' || !c.name.trim()) return true;
      if (c.kind === 'table-definition-v1')
        return (
          c.definition?.kind !== 'TABLE' ||
          !['anglesDeg', 'wavelengthsUm', 'values'].every(
            k => Array.isArray(c.definition[k]) && c.definition[k].length,
          )
        );
      return (
        (c.kind !== undefined && c.kind !== 'encrypted-sha256') ||
        typeof c.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/i.test(c.sha256)
      );
    })
  )
    throw new Error(
      'Response package requires coating names and supported encrypted-file or readable TABLE identities.',
    );
  const identities = bindings as ResponseIdentity[];
  if (new Set(identities.map(c => coatingName(c.name))).size !== identities.length)
    throw new Error('Response package has duplicate coating identities.');
  return {canonical: JSON.stringify({...data, mode: 'samples'}), identities};
}

export function referencedCoatings(d: Design) {
  return Array.from(
    new Set(
      (d.objects ?? [])
        .flatMap(o => o.raw.filter(l => /^\s*NSCS\s+1\s/i.test(l)).map(l => l.trim().split(/\s+/)[3]))
        .filter(n => n && !['_NONE_', 'NONE', '\"\"'].includes(n))
        .map(n => n.toUpperCase()),
    ),
  );
}

export function supportingRequirements(d: Design) {
  const materials = Array.from(
    new Set(
      (d.objects?.length
        ? d.objects
            .filter(o => !['NSC_NULL', 'NSC_SR2A', 'NSC_DETE', 'NSC_GRIN9'].includes(o.type))
            .map(o => nscPlacement(o).material)
        : d.surfaces.map(s => s.material)
      )
        .map(n => n.toUpperCase())
        .filter(n => !['', 'AIR', 'MIRROR', 'ABSORB'].includes(n)),
    ),
  );
  const files: string[] = [];
  if (missingGradientMaterials(d).length) files.push('GRADIENT_9.DAT');
  for (const o of d.objects ?? []) if (o.type === 'NSC_POBJ' && o.comment) files.push(basename(o.comment));
  for (const line of d.header)
    if (/^\s*COFN\s/i.test(line))
      for (const token of line.match(/"[^"]*"|\S+/g) ?? [])
        if (/\.(dat|grd)"?$/i.test(token)) files.push(basename(token));
  return {materials, files: Array.from(new Map(files.map(n => [n.toLowerCase(), n])).values())};
}

// Read only catalogue and optical-data locations. In particular, never read
// licence files, logs, macros, cached ZDA analyses or other lens prescriptions.
export function opticalDataFile(file: FolderFile) {
  const p = pathOf(file).toLowerCase();
  return (
    /(^|\/)gradient_9\.dat$/.test(p) ||
    responseFile(file) ||
    /(^|\/)glasscat\/[^/]+\.(agf|grd)$/.test(p) ||
    /(^|\/)coatings\/[^/]+\.(dat|zec)$/.test(p) ||
    /(^|\/)objects\/polygon objects\/[^/]+\.pob$/.test(p) ||
    /(^|\/)(profiles|abg_data|scatterdata)\/[^/]+\.(dat|grd)$/.test(p) ||
    /(^|\/)objects\/grid files\/[^/]+\.grd$/.test(p)
  );
}
async function textOf(file: FolderFile) {
  if (file.size > 25 * 1024 * 1024) throw new Error(`${file.name} exceeds the 25 MB optical-file limit.`);
  return decodeOpticalFile(new Uint8Array(await file.arrayBuffer()));
}
function selectedGlassRecords(text: string, names: Set<string>) {
  const blocks: string[] = [];
  let current: string[] = [];
  let include = false;
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*NM\s+(\S+)/i);
    if (match) {
      if (include) blocks.push(current.join('\r\n'));
      current = [];
      include = names.has(match[1].toUpperCase());
    }
    if (include) current.push(line);
  }
  if (include) blocks.push(current.join('\r\n'));
  return blocks;
}

export async function importOpticsFolder(files: FolderFile[], d: Design) {
  const required = supportingRequirements(d),
    wanted = new Set(required.materials),
    catalogs = new Set(d.catalogs.map(c => c.toUpperCase()));
  const candidates = files.filter(opticalDataFile);
  const found: Glass[] = [];
  const loadedFiles: string[] = [];
  const warnings: string[] = [];
  for (const file of candidates.filter(f => /\.agf$/i.test(f.name))) {
    const catalog = basename(file.name)
      .replace(/\.agf$/i, '')
      .toUpperCase();
    if (catalogs.size && !catalogs.has(catalog)) continue;
    const decoded = await textOf(file);
    const records = selectedGlassRecords(decoded.text, wanted);
    if (!records.length) continue;
    // Unrelated catalogue entries must not prevent reading an exact requested glass.
    for (const block of records) {
      try {
        found.push(...parseAgf(block, basename(file.name)));
      } catch (e) {
        warnings.push(`${basename(file.name)}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  const next = structuredClone(d);
  let loadedMaterials = 0;
  for (const name of required.materials) {
    const matches = found.filter(g => g.name === name);
    const unique = Array.from(new Map(matches.map(g => [g.catalog + '\n' + g.raw.join('\n'), g])).values());
    if (unique.length > 1) {
      warnings.push(
        `${name} is defined in multiple selected catalogues; open only the chosen catalogue with Open files to replace earlier definitions.`,
      );
      continue;
    }
    if (unique.length) {
      next.glasses = [...next.glasses.filter(g => g.name !== name), unique[0]];
      loadedMaterials++;
    }
  }
  const filesToLoad = [...required.files];
  if (
    d.objects?.some(o => o.type === 'NSC_GRIN9') &&
    candidates.some(f => basename(f.name).toUpperCase() === 'GRADIENT_9.DAT') &&
    !filesToLoad.includes('GRADIENT_9.DAT')
  )
    filesToLoad.push('GRADIENT_9.DAT');
  for (const name of filesToLoad) {
    const matches = candidates.filter(f => basename(f.name).toLowerCase() === name.toLowerCase());
    if (!matches.length) continue;
    const decoded = await Promise.all(matches.map(textOf));
    if (decoded.some(x => x.text !== decoded[0].text)) {
      warnings.push(
        `${name} has multiple different files in the selected folder; choose the original with Open files.`,
      );
      continue;
    }
    const file = {
      name: basename(matches[0].name),
      text: decoded[0].text,
      encoding: decoded[0].encoding,
      kind: (/\.pob$/i.test(name)
        ? 'polygon'
        : /(^|\/)coatings\//i.test(pathOf(matches[0]))
          ? 'coatings'
          : 'data') as 'polygon' | 'coatings' | 'data',
    };
    next.dependencies = [
      ...(next.dependencies ?? []).filter(old => old.name.toLowerCase() !== name.toLowerCase()),
      file,
    ];
    loadedFiles.push(file.name);
  }
  next.dependencies = withoutSupersededKnownGradient(next.dependencies ?? []);
  const coatingNames = new Set(referencedCoatings(d).map(coatingName)),
    encryptedNames = new Set<string>();
  for (const dep of next.dependencies ?? []) {
    if (dep.kind !== 'coatings') continue;
    let current = '';
    const lines = dep.text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].split('!')[0].trim(),
        a = line.split(/\s+/),
        key = a[0].toUpperCase();
      if (['COAT', 'TABLE', 'MATE', 'IDEAL', 'IDEAL2', 'ENCRYPTED'].includes(key))
        current = (a[1] ?? '').replace(/\.zec$/i, '').toUpperCase();
      if (!coatingNames.has(current)) continue;
      if (key === 'WAVE' && a.slice(1).some(v => !Number.isFinite(Number(v.replace(/[dD]/, 'e')))))
        warnings.push(
          `${dep.name}, line ${i + 1}: coating ${current} has a malformed numeric value; its original text was retained.`,
        );
      if (key !== 'ENCRYPTED') continue;
      const name = /\.zec$/i.test(a[1]) ? a[1] : a[1] + '.ZEC';
      if (!required.files.some(n => n.toLowerCase() === name.toLowerCase())) required.files.push(name);
      const matches = candidates.filter(f => basename(f.name).toLowerCase() === name.toLowerCase());
      if (matches.length === 1) {
        const imported = await importOpticalFiles([matches[0]]);
        const data = imported.dependencies[0];
        next.dependencies = [
          ...(next.dependencies ?? []).filter(f => f.name.toLowerCase() !== name.toLowerCase()),
          data,
        ];
        loadedFiles.push(data.name);
      } else if (matches.length > 1)
        warnings.push(`${name} has multiple matches; select the exact encrypted file with Open files.`);
      encryptedNames.add(current);
    }
  }
  const packages = new Map<string, {name: string; text: string; names: string[]}>();
  for (const file of candidates.filter(responseFile)) {
    try {
      const decoded = await textOf(file),
        data = responseData(decoded.text),
        relevant = data.identities.filter(c => coatingNames.has(coatingName(c.name)));
      if (!relevant.length) continue;
      for (const identity of relevant) {
        const name = coatingName(identity.name);
        if (identity.kind === 'table-definition-v1') {
          const definitions = (next.dependencies ?? [])
            .filter(dep => dep.kind === 'coatings')
            .flatMap(dep => dep.text.split(/\r?\n/).map(line => line.split('!')[0].trim().split(/\s+/)))
            .filter(
              row =>
                ['COAT', 'TABLE', 'IDEAL', 'IDEAL2', 'ENCRYPTED'].includes(row[0].toUpperCase()) &&
                coatingName(row[1] ?? '') === name,
            );
          if (definitions.length !== 1 || definitions[0][0].toUpperCase() !== 'TABLE')
            throw new Error(`${name}: one matching readable TABLE definition is required.`);
          // Keep one authoritative numeric compiler in the physics engine. Import
          // never certifies or enables a response; exact prescription binding is
          // repeated there before tracing, including the documented typo repair.
          warnings.push(
            `${name}: measured TABLE responses are loaded; the engine checks the full numeric definition and physical coverage before tracing.`,
          );
          continue;
        }
        const matches = (next.dependencies ?? []).filter(
          dep => dep.kind === 'encrypted-coating' && basename(dep.name).toUpperCase() === name + '.ZEC',
        );
        if (matches.length !== 1)
          throw new Error(`${name}: one matching encrypted coating file is required.`);
        const binary = atob(matches[0].text),
          bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
          .map(v => v.toString(16).padStart(2, '0'))
          .join('');
        if (hash !== identity.sha256.toLowerCase())
          throw new Error(`${name}: response package belongs to a different encrypted coating.`);
      }
      if (!packages.has(data.canonical))
        packages.set(data.canonical, {
          name: basename(file.name),
          text: data.canonical,
          names: relevant.map(c => coatingName(c.name)),
        });
    } catch (e) {
      warnings.push(`${basename(file.name)}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // Exact supersets replace older packages regardless of filename; subsets
  // cannot downgrade a saved model. Different measurements still conflict.
  for (const pkg of [...packages.values()].sort(
    (a, b) => parseCoatingResponse(b.text).profiles.length - parseCoatingResponse(a.text).profiles.length,
  )) {
    try {
      const merged = mergeOpticalDependencies(next.dependencies ?? [], [
        {name: pkg.name, text: pkg.text, encoding: 'utf-8', kind: 'coating-response'},
      ]);
      next.dependencies = merged.dependencies;
      warnings.push(...merged.warnings);
      loadedFiles.push(pkg.name);
    } catch (e) {
      warnings.push(e instanceof Error ? e.message : String(e));
    }
  }
  for (const name of encryptedNames) {
    const loaded = next.dependencies?.some(dep => {
      if (dep.kind !== 'coating-response') return false;
      try {
        return responseData(dep.text).identities.some(c => coatingName(c.name) === name);
      } catch {
        return false;
      }
    });
    warnings.push(
      loaded
        ? `${name}: exported coating responses are loaded. Review the calculation choice in Coatings; the engine checks their physical coverage before tracing.`
        : `${name} uses an encrypted coating. Add its exported response package with Open files, or place a *.coating-response.json file in this optics folder's Coatings directory and load the folder again.`,
    );
  }
  const missingMaterials = required.materials.filter(name => !next.glasses.some(g => g.name === name));
  const missingFiles = required.files.filter(
    name => !next.dependencies?.some(f => f.name.toLowerCase() === name.toLowerCase()),
  );
  return {design: next, report: {loadedMaterials, loadedFiles, missingMaterials, missingFiles, warnings}};
}
