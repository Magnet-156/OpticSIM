import {componentRecords} from './component-parts.ts';
import {selectGradient9, renameGradient9} from './gradient-data.ts';
import {
  restoreKnownComponentData,
  isKnownGradientSupplement,
  isGradientData,
  missingGradientMaterials,
  hasGradientMaterial,
  type SavedComponentData,
} from './component-data.ts';
import {decodeOpticalFile, type Design, type Glass} from './model.ts';
import {
  importOpticsFolder,
  opticalDataFile,
  supportingRequirements,
  referencedCoatings,
  type FolderFile,
} from './optics-folder.ts';
import {mergeOpticalDependencies, parseCoatingResponse} from './coating-response.ts';

type Dependency = NonNullable<Design['dependencies']>[number];
export type LibraryFile = {name: string; relativePath: string; bytes: ArrayBuffer};
export type OpticalLibrary = {
  files: LibraryFile[];
  glasses: Glass[];
  dependencies: Dependency[];
  components?: SavedComponentData[];
};
export const emptyLibrary = (): OpticalLibrary => ({files: [], glasses: [], dependencies: []});
export function libraryFile(file: LibraryFile): FolderFile {
  return {
    name: file.name,
    relativePath: file.relativePath,
    size: file.bytes.byteLength,
    arrayBuffer: async () => file.bytes,
  };
}
export async function captureLibraryFiles(files: FolderFile[]): Promise<LibraryFile[]> {
  const candidates = files.filter(opticalDataFile);
  if (candidates.reduce((sum, f) => sum + f.size, 0) > 250 * 1024 * 1024)
    throw new Error(
      'The optical library exceeds the 250 MB import limit. Select a smaller optical-data folder.',
    );
  const saved: LibraryFile[] = [];
  for (const file of candidates) {
    if (file.size > 25 * 1024 * 1024) throw new Error(`${file.name} exceeds the 25 MB optical-file limit.`);
    saved.push({
      name: file.name,
      relativePath: file.webkitRelativePath || file.relativePath || file.name,
      bytes: await file.arrayBuffer(),
    });
  }
  return saved;
}
// Original component prescriptions bind reusable supplier data. Assembly positions,
// workspace choices and edited geometry are never used as vendor definitions.
export function rememberOpticalData(library: OpticalLibrary, design: Design): OpticalLibrary {
  const parts = componentRecords(design.nscComponents ?? []),
    components = [...(library.components ?? [])];
  for (const part of parts) {
    if (!part.source || !part.opticalData) continue;
    const record = {source: part.source, ...part.opticalData};
    if (!components.some(p => JSON.stringify(p) === JSON.stringify(record))) components.push(record);
  }
  const ownedNames = new Set(
    parts.flatMap(p => p.materialBindings?.filter(b => b.kind === 'glass').map(b => b.activeName) ?? []),
  );
  const glasses = [...library.glasses];
  for (const glass of design.glasses.filter(g => !ownedNames.has(g.name))) {
    const i = glasses.findIndex(g => g.name === glass.name && g.catalog === glass.catalog);
    if (i < 0) glasses.push(glass);
    else if (JSON.stringify(glasses[i]) !== JSON.stringify(glass))
      throw new Error(
        `${glass.name}: a different definition is already saved in the library. Project values are retained; update the saved folder to change the reusable data.`,
      );
  }
  const incoming = (design.dependencies ?? [])
    .filter(dep => !parts.some(p => dep.name.startsWith(p.id + '__')))
    .map(dep => {
      const {originalText, ...original} = dep;
      if (dep.kind === 'coating-response')
        return {...original, text: JSON.stringify({...parseCoatingResponse(dep.text), mode: 'samples'})};
      return {...original, text: originalText ?? dep.text};
    });
  for (const dep of incoming) {
    if (dep.kind === 'coating-response') continue;
    const old = library.dependencies.find(d => d.name.toLowerCase() === dep.name.toLowerCase());
    if (old && (old.kind !== dep.kind || old.text !== dep.text))
      throw new Error(
        `${dep.name}: different data is already saved in the library. Project data is retained; update the saved folder to change the reusable data.`,
      );
  }
  return {
    ...library,
    glasses,
    components,
    dependencies: mergeOpticalDependencies(library.dependencies, incoming).dependencies,
  };
}
export async function applyOpticalLibrary(design: Design, library: OpticalLibrary) {
  design = await restoreKnownComponentData(design, library.components ?? []);
  const required = supportingRequirements(design),
    names = new Set(required.files.map(n => n.toLowerCase())),
    coatings = new Set(referencedCoatings(design));
  const glasses = library.glasses.filter(
    g =>
      required.materials.includes(g.name) &&
      (!design.catalogs.length || design.catalogs.some(c => c.toUpperCase() === g.catalog.toUpperCase())),
  );
  const missingGradients = missingGradientMaterials(design);
  const dependencies = library.dependencies
    .filter(dep => !isKnownGradientSupplement(dep))
    .filter(
      dep =>
        !isGradientData(dep) &&
        (names.has(dep.name.toLowerCase()) ||
          (dep.kind === 'encrypted-coating' && coatings.has(dep.name.replace(/\.zec$/i, '').toUpperCase())) ||
          (dep.kind === 'coating-response' &&
            ((JSON.parse(dep.text).coatings ?? []) as {name: string}[]).some(c =>
              coatings.has(c.name.toUpperCase()),
            ))),
    );
  const base = {...design, glasses: [...design.glasses], dependencies: [...(design.dependencies ?? [])]};
  const warnings: string[] = [];
  const gradientFiles = library.files.filter(
    f => f.name.replaceAll('\\', '/').split('/').at(-1)?.toUpperCase() === 'GRADIENT_9.DAT',
  );
  const gradientCandidates = [
    ...library.dependencies.filter(
      dep => isGradientData(dep) && dep.scope !== 'prescription' && !isKnownGradientSupplement(dep),
    ),
    ...gradientFiles.map(f => ({
      name: f.relativePath,
      text: decodeOpticalFile(new Uint8Array(f.bytes)).text,
      kind: 'gradient9' as const,
      encoding: 'utf-8',
    })),
  ];
  for (const name of missingGradients) {
    const matching = gradientCandidates.filter(dep => hasGradientMaterial([dep], name));
    if (!matching.length) continue;
    try {
      const selected = selectGradient9(
        matching.map(dep => ({text: dep.text, source: dep.name})),
        name,
      );
      base.dependencies.push({
        name: `library__active_${name}.dat`,
        kind: 'gradient9',
        encoding: 'utf-8',
        text: renameGradient9(selected.record, name),
      });
    } catch (e) {
      warnings.push(e instanceof Error ? e.message : String(e));
    }
  }

  for (const name of required.materials) {
    if (base.glasses.some(g => g.name === name)) continue;
    const matches = glasses.filter(g => g.name === name);
    if (matches.length === 1) base.glasses.push(matches[0]);
    else if (matches.length > 1)
      warnings.push(
        `${name} has multiple saved catalogue definitions. Open the chosen catalogue explicitly.`,
      );
  }
  for (const dep of dependencies) {
    if (base.dependencies.some(d => d.name.toLowerCase() === dep.name.toLowerCase())) continue;
    try {
      base.dependencies = mergeOpticalDependencies(base.dependencies, [dep]).dependencies;
    } catch (e) {
      warnings.push(String(e));
    }
  }
  const loaded = await importOpticsFolder(
    library.files.filter(f => !gradientFiles.includes(f)).map(libraryFile),
    base,
  );
  // Automatic reuse fills gaps. Embedded project values, overrides and response
  // modes are authoritative, even if the remembered folder is newer.
  const next = {
    ...loaded.design,
    glasses: [...loaded.design.glasses],
    dependencies: [...(loaded.design.dependencies ?? [])],
  };
  const originalNames = new Set(design.glasses.map(g => g.name));
  next.glasses = [...next.glasses.filter(g => !originalNames.has(g.name)), ...design.glasses];
  const originalFiles = new Set((design.dependencies ?? []).map(d => d.name.toLowerCase()));
  const originalCoatings = new Set(
    (design.dependencies ?? [])
      .filter(d => d.kind === 'coating-response')
      .flatMap(d => (JSON.parse(d.text).coatings ?? []).map((c: {name: string}) => c.name.toUpperCase())),
  );
  next.dependencies = [
    ...next.dependencies.filter(
      d =>
        !originalFiles.has(d.name.toLowerCase()) &&
        (d.kind !== 'coating-response' ||
          !(JSON.parse(d.text).coatings ?? []).some((c: {name: string}) =>
            originalCoatings.has(c.name.toUpperCase()),
          )),
    ),
    ...(design.dependencies ?? []),
  ];
  const hydrated = await restoreKnownComponentData(next, library.components ?? []);
  return {
    design: hydrated,
    warnings: [...warnings, ...loaded.report.warnings],
    addedMaterials: next.glasses.length - design.glasses.length,
    addedFiles: (hydrated.dependencies?.length ?? 0) - (design.dependencies?.length ?? 0),
  };
}
export function libraryCount(library: OpticalLibrary) {
  return (
    library.files.length ||
    library.glasses.length + library.dependencies.length + (library.components?.length ?? 0)
  );
}
