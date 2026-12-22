import type {Design, ComponentOpticalData, OpticalSource} from './model.ts';
import {nscPlacement} from './nsc-edit.ts';
import {componentRecords} from './component-parts.ts';
import {bundledComponentData} from './component-catalog.ts';
import {componentSourceHash, componentSourceKey, glassPhysicsKey} from './component-identity.ts';
import {extractGradient9, renameGradient9, parseGradient9} from './gradient-data.ts';
type Dependency = NonNullable<Design['dependencies']>[number];
export type SavedComponentData = ComponentOpticalData & {source: OpticalSource};
// Legacy exports remain readable for old projects and the bundled-data regression.
export const grin2308SourceHash = bundledComponentData[0].sourceHash;
export const grin2308OriginalData = bundledComponentData[0].data.dependencies[0].text;
export const isKnownGradientSupplement = (dep: Dependency) =>
  bundledComponentData.some(c => c.data.dependencies.some(x => x.name === dep.name && x.kind === dep.kind));
export const isGradientData = (dep: Dependency) =>
  dep.kind === 'gradient9' ||
  (dep.kind === 'data' &&
    dep.name.replaceAll('\\', '/').split('/').at(-1)?.toUpperCase() === 'GRADIENT_9.DAT');
const rows = (text: string) =>
  text
    .replace(/^\uFEFF/, '')
    .split(/\r\n|\r|\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('!'));
// An existing malformed original remains authoritative; hydration cannot hide it.
export function hasGradientMaterial(dependencies: Dependency[], name: string) {
  return dependencies.some(
    dep => isGradientData(dep) && rows(dep.text).some(row => row.toUpperCase() === name.toUpperCase()),
  );
}
export function missingGradientMaterials(d: Design) {
  return [
    ...new Set(
      (d.objects ?? []).filter(o => o.type === 'NSC_GRIN9').map(o => nscPlacement(o).material.toUpperCase()),
    ),
  ].filter(name => !hasGradientMaterial(d.dependencies ?? [], name));
}
export function withoutSupersededKnownGradient(dependencies: Dependency[]) {
  const originals = dependencies.filter(dep => dep.kind === 'data' && isGradientData(dep));
  const redundant = dependencies.filter(
    dep =>
      dep.kind === 'gradient9' &&
      (dep.name.includes('__active_') || isKnownGradientSupplement(dep)) &&
      (() => {
        try {
          const records = parseGradient9(dep.text, dep.name);
          if (records.length !== 1) return false;
          const matching = originals.filter(d => hasGradientMaterial([d], records[0].name));
          return (
            matching.length > 0 &&
            matching.every(
              d => extractGradient9(d.text, records[0].name, d.name).identity === records[0].identity,
            )
          );
        } catch {
          return false;
        }
      })(),
  );
  return redundant.length ? dependencies.filter(d => !redundant.includes(d)) : dependencies;
}
/** Reconstitute active definitions from each component's retained original package. */
export async function restoreComponentData(d: Design, saved: SavedComponentData[] = []): Promise<Design> {
  let dependencies = withoutSupersededKnownGradient(d.dependencies ?? []),
    glasses = d.glasses;
  for (const part of componentRecords(d.nscComponents ?? [])) {
    if (!part.source) continue;
    const packages: ComponentOpticalData[] = [];
    if (part.opticalData) packages.push(part.opticalData);
    const matching = saved.filter(
      p => componentSourceKey(p.source.text) === componentSourceKey(part.source!.text),
    );
    if (matching.length)
      packages.push({
        glasses: matching.flatMap(p => p.glasses),
        dependencies: matching.flatMap(p => p.dependencies),
      });
    const needed = (d.objects ?? []).filter(o => part.objects.includes(o.index));
    if (
      d.units === 'MM' &&
      needed.some(o => o.type === 'NSC_GRIN9' && !hasGradientMaterial(dependencies, nscPlacement(o).material))
    ) {
      const hash = await componentSourceHash(part.source.text);
      packages.push(...bundledComponentData.filter(c => c.sourceHash === hash).map(c => c.data));
    }
    for (const o of needed) {
      const activeName = nscPlacement(o).material.toUpperCase(),
        kind = o.type === 'NSC_GRIN9' ? 'gradient9' : 'glass';
      const binding = part.materialBindings?.find(b => b.kind === kind && b.activeName === activeName),
        name = binding?.name ?? activeName;
      if (kind === 'gradient9') {
        if (d.units !== 'MM' || hasGradientMaterial(dependencies, activeName)) continue;
        // Package priority is explicit embedded data, then source-matched library,
        // then source-matched bundled data. Competing definitions never win by order.
        for (const data of packages) {
          const candidates = data.dependencies.filter(
            dep => isGradientData(dep) && hasGradientMaterial([dep], name),
          );
          if (!candidates.length) continue;
          try {
            const records = candidates.map(dep => extractGradient9(dep.text, name, dep.name));
            if (new Set(records.map(r => r.identity)).size !== 1) break;
            const original = candidates[0],
              text = renameGradient9(records[0], activeName);
            const restored = {
              ...original,
              name: binding ? `${part.id}__active_${activeName}.dat` : original.name,
              kind: 'gradient9' as const,
              text,
            };
            if (!dependencies.some(dep => dep.name.toUpperCase() === restored.name.toUpperCase()))
              dependencies = [...dependencies, restored];
          } catch {
            /* Preserve unresolved originals for the normal readiness report. */
          }
          break;
        }
      } else if (binding && !glasses.some(g => g.name.toUpperCase() === activeName)) {
        for (const data of packages) {
          const matches = data.glasses.filter(g => g.name.toUpperCase() === name);
          if (!matches.length) continue;
          if (new Set(matches.map(glassPhysicsKey)).size !== 1) break;
          const own = matches[0];
          glasses = [
            ...glasses,
            {
              ...own,
              name: activeName,
              raw: own.raw.map(line => line.replace(/^(\s*NM\s+)\S+/i, `$1${activeName}`)),
            },
          ];
          break;
        }
      }
    }
  }
  return (dependencies === d.dependencies && glasses === d.glasses) ||
    (!d.dependencies && !dependencies.length && glasses === d.glasses)
    ? d
    : {...d, dependencies, glasses};
}
export const restoreKnownComponentData = restoreComponentData;
