import {
  decodeOpticalFile,
  type Design,
  type Glass,
  type OpticalDependency,
  type ComponentOpticalData,
} from './model.ts';
import type {ComponentImportBundle, ComponentInput} from './component-import.ts';
import {inspectComponentFiles, componentPhysicsKey} from './component-import.ts';
import {parseAgf} from './files.ts';
import type {OpticalLibrary} from './optical-library.ts';
import {isGradientData, isKnownGradientSupplement} from './component-data.ts';
import {bundledComponentData} from './component-catalog.ts';
import {componentSourceKey, componentSourceHash, glassPhysicsKey} from './component-identity.ts';
import {selectGradient9, renameGradient9} from './gradient-data.ts';

export type ComponentDataNeed = {
  component: string;
  material: string;
  kind: 'glass' | 'gradient9';
  reason: string;
};
export class ComponentDataRequired extends Error {
  needs: ComponentDataNeed[];
  constructor(needs: ComponentDataNeed[]) {
    super(needs.map(n => `${n.component} · ${n.material}: ${n.reason}`).join('\n'));
    this.name = 'ComponentDataRequired';
    this.needs = needs;
  }
}
const basename = (name: string) => name.replaceAll('\\', '/').split('/').at(-1)!;
const catalog = (name: string) =>
  basename(name)
    .replace(/\.(?:agf|cat)$/i, '')
    .toUpperCase();
const neededGradient = (b: ComponentImportBundle) => [
  ...new Set(b.elements.filter(e => e.type === 'NSC_GRIN9').map(e => e.material.toUpperCase())),
];
function chosenGlass(candidates: Glass[], name: string) {
  const matching = candidates.filter(g => g.name.toUpperCase() === name),
    unique = new Map(matching.map(g => [glassPhysicsKey(g), g]));
  if (unique.size > 1)
    throw new Error('Conflicting catalogue definitions. Add the original vendor AGF or ZAR.');
  return unique.values().next().value as Glass | undefined;
}
function selectGlassRecords(text: string, name: string, filename: string) {
  return text
    .split(/(?=^\s*NM\s+)/im)
    .filter(block => block.match(/^\s*NM\s+(\S+)/im)?.[1].toUpperCase() === name)
    .flatMap(block => parseAgf(block, filename));
}
/** Resolve original part data before it encounters the receiving model's names. */
export async function resolveComponentDependencies(
  bundle: ComponentImportBundle,
  library: OpticalLibrary,
): Promise<ComponentImportBundle> {
  const glasses = [...bundle.glasses],
    dependencies = [...bundle.dependencies],
    needs: ComponentDataNeed[] = [];
  const saved = (library.components ?? []).filter(
    p => componentSourceKey(p.source.text) === componentSourceKey(bundle.source.text),
  );
  const hash = await componentSourceHash(bundle.source.text),
    bundled = bundledComponentData.filter(p => p.sourceHash === hash).map(p => p.data);
  const originals: ComponentOpticalData = {
    glasses: saved.flatMap(p => p.glasses),
    dependencies: saved.flatMap(p => p.dependencies),
  };
  const available: ComponentOpticalData = {
    glasses: [...library.glasses],
    dependencies: library.dependencies.filter(
      d => d.scope !== 'prescription' && !isKnownGradientSupplement(d),
    ),
  };
  // Library component packages can contain competing supplier laws. Keep all
  // candidates until selecting by typed name; never use a filename as identity.
  available.glasses.push(...(library.components ?? []).flatMap(p => p.glasses));
  available.dependencies.push(
    ...(library.components ?? [])
      .flatMap(p => p.dependencies)
      .filter(d => d.scope !== 'prescription' && !isKnownGradientSupplement(d)),
  );
  const fileData = library.files
    .filter(f => /\.(?:agf|cat)$/i.test(f.name) || basename(f.name).toUpperCase() === 'GRADIENT_9.DAT')
    .map(f => ({
      name: basename(f.name),
      ...decodeOpticalFile(new Uint8Array(f.bytes)),
      kind: 'data' as const,
    }));
  available.dependencies.push(...fileData);
  for (const name of bundle.requiredMaterials) {
    try {
      let g = chosenGlass(bundle.glasses, name) ?? chosenGlass(originals.glasses, name);
      if (!g) {
        const matching = (g: Glass) =>
          g.name.toUpperCase() === name &&
          (!bundle.catalogs.length || bundle.catalogs.includes(g.catalog.toUpperCase()));
        const candidates = available.glasses.filter(matching);
        for (const file of available.dependencies.filter(
          d =>
            /\.(?:agf|cat)$/i.test(d.name) &&
            (!bundle.catalogs.length || bundle.catalogs.includes(catalog(d.name))),
        ))
          candidates.push(...selectGlassRecords(file.text, name, file.name));
        g = chosenGlass(candidates, name);
      }
      if (g && !glasses.some(x => x.name.toUpperCase() === name)) glasses.push(g);
    } catch (e) {
      needs.push({
        component: bundle.name,
        material: name,
        kind: 'glass',
        reason: e instanceof Error ? e.message : String(e),
      });
    }
  }
  for (const name of neededGradient(bundle)) {
    try {
      // Embedded companion data takes precedence. A malformed matching original
      // cannot be hidden by a different saved definition.
      const bundledDependencies = bundled.flatMap(p => p.dependencies),
        tiers = [bundle.dependencies, originals.dependencies, bundledDependencies, available.dependencies];
      let found = false;
      for (const tier of tiers) {
        const candidates = tier
          .filter(isGradientData)
          .filter(d => d.text.split(/\r\n|\r|\n/).some(line => line.trim().toUpperCase() === name));
        if (!candidates.length) continue;
        const selected = selectGradient9(
          candidates.map(d => ({source: d.name, text: d.text})),
          name,
        );
        if (tier !== bundle.dependencies)
          dependencies.push({
            name: `resolved_${name}.dat`,
            kind: 'gradient9',
            encoding: 'utf-8',
            ...(tier === bundledDependencies || candidates.some(d => d.scope === 'prescription')
              ? {scope: 'prescription' as const}
              : {}),
            text: renameGradient9(selected.record, name),
          });
        found = true;
        break;
      }
      if (!found) throw new Error('Add the original GRADIENT_9.DAT or the matching vendor ZAR.');
    } catch (e) {
      needs.push({
        component: bundle.name,
        material: name,
        kind: 'gradient9',
        reason: e instanceof Error ? e.message : String(e),
      });
    }
  }
  if (needs.length) throw new ComponentDataRequired(needs);
  return {...bundle, glasses, dependencies};
}
/** A supporting archive must match a pending prescription; it never adds a part. */
export async function attachComponentFiles(
  original: ComponentInput[],
  companions: ComponentInput[],
  expected: ComponentImportBundle[],
) {
  const files = [...original, ...companions],
    bundles = await inspectComponentFiles(files),
    keys = new Set(expected.map(componentPhysicsKey));
  if (bundles.length !== keys.size || bundles.some(b => !keys.has(componentPhysicsKey(b))))
    throw new Error(
      'That archive contains a different lens. Choose the matching ZAR or its supporting AGF / DAT files.',
    );
  return {files, bundles};
}
export type MaterialResolution = {
  name: string;
  kind: string;
  fingerprint?: string;
  fileId?: string;
  absorption?: {available: boolean; covered: boolean};
  error?: string;
};
export type ComponentMaterialRequest = (
  design: Design,
  names: string[],
) => Promise<{materials: MaterialResolution[]}>;
/** Verify the actual runtime resolution, including built-in catalogue entries. */
export async function verifyComponentMaterials(
  host: Design,
  added: Design,
  bundles: ComponentImportBundle[],
  componentIds: string[],
  request: ComponentMaterialRequest,
) {
  const needs: ComponentDataNeed[] = [];
  for (let i = 0; i < bundles.length; i++) {
    const b = bundles[i],
      part = added.nscComponents!.find(c => c.id === componentIds[i])!;
    if (!b.requiredMaterials.length) continue;
    const intended = {...host, objects: [], glasses: b.glasses, catalogs: b.catalogs};
    const activeNames = b.requiredMaterials.map(
      name => part.materialBindings?.find(x => x.kind === 'glass' && x.name === name)?.activeName ?? name,
    );
    const [wanted, actual] = await Promise.all([
      request(intended, b.requiredMaterials),
      request({...added, objects: []}, activeNames),
    ]);
    b.requiredMaterials.forEach((name, j) => {
      const a = wanted.materials.find(m => m.name === name),
        v = actual.materials.find(m => m.name === activeNames[j]);
      let reason = a?.error ?? v?.error;
      if (!a || !v) reason = 'The material check did not return a result. Retry the import.';
      if (!reason && [a, v].some(m => !m?.absorption?.available || !m.absorption.covered))
        reason =
          'Absorption data does not cover the system wavelengths. Add the original AGF with internal-transmission data for this range.';
      if (
        !reason &&
        (!a!.fingerprint ||
          a!.kind !== v!.kind ||
          a!.fingerprint !== v!.fingerprint ||
          (a!.kind === 'builtin' && a!.fileId !== v!.fileId))
      )
        reason = 'The system would use a different material definition. Add the original vendor AGF or ZAR.';
      if (reason) needs.push({component: b.name, material: name, kind: 'glass', reason});
    });
  }
  if (needs.length) throw new ComponentDataRequired(needs);
}

export async function verifyComponentGradients(
  added: Design,
  componentIds: string[],
  request: (
    design: Design,
    objects: number[],
  ) => Promise<{gradients: {object: number; name: string; error?: string}[]}>,
) {
  const parts = (added.nscComponents ?? []).filter(p => componentIds.includes(p.id)),
    ids = (added.objects ?? [])
      .filter(o => o.type === 'NSC_GRIN9' && parts.some(p => p.objects.includes(o.index)))
      .map(o => o.index);
  if (!ids.length) return;
  const checked = await request(added, ids),
    needs: ComponentDataNeed[] = [];
  for (const id of ids) {
    const part = parts.find(p => p.objects.includes(id))!,
      row = checked.gradients.find(r => r.object === id);
    if (!row || row.error)
      needs.push({
        component: part.name,
        material:
          part.materialBindings?.find(b => b.kind === 'gradient9' && b.activeName === row?.name)?.name ??
          row?.name ??
          'Gradient 9',
        kind: 'gradient9',
        reason: row?.error ?? 'The gradient material check did not return a result.',
      });
  }
  if (needs.length) throw new ComponentDataRequired(needs);
}
