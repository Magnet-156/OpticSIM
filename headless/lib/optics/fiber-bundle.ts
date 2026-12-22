import type {Design, NscComponent} from './model.ts';
import {validateFiberBundle, type FiberBundleSpec, type FiberCore} from './fiber-bundle-layout.ts';
import {newNscObjectRecords, writeNscObjects} from './nsc-edit.ts';
import {modelMillimetres} from './detector-edit.ts';
import {deleteComponents} from './component-delete.ts';
import {nscWorkspaceSettings} from './nsc-workspace.ts';
import {componentRecords} from './component-parts.ts';

export const fiberComponents = (d: Design) =>
  componentRecords(d.nscComponents ?? []).filter(p => p.fiberBundle);
export function fiberPartForObject(d: Design, object: number) {
  return fiberComponents(d).find(p => p.objects.includes(object));
}
const typeFor = (c: FiberCore) =>
  c.role === 'emitter' ? 'NSC_SR2A' : c.role === 'collector' ? 'NSC_DETE' : 'NSC_NULL';
function coreRecords(
  d: Design,
  c: FiberCore,
  spec: FiberBundleSpec,
  object: number,
  anchor: number,
  name: string,
) {
  const unit = modelMillimetres(d) * 1000;
  if (!Number.isFinite(unit)) throw new Error('Unsupported bundle system units.');
  const type = typeFor(c),
    existing = d.objects?.find(o => o.index === object),
    rows = existing?.type === type ? [...existing.raw] : newNscObjectRecords(type, object),
    p = new Map<number, number>();
  rows[0] = ` NSOH ${type} ${anchor} 0 ${name} / ${c.id}`;
  rows[1] = ` NSOP ${c.xUm / unit} ${c.yUm / unit} 0 0 0 0${c.role === 'collector' ? ' ABSORB' : ''}`;
  if (c.role === 'emitter')
    [
      [2, c.rays],
      [3, c.powerW],
      [4, c.wavelength],
      [6, c.diameterUm / (2 * unit)],
      [7, c.diameterUm / (2 * unit)],
      [8, 0],
      [9, 0],
      [10, 1],
      [11, 1],
    ].forEach(([i, v]) => p.set(i, v));
  if (c.role === 'collector')
    [
      [1, c.diameterUm / (2 * unit)],
      [2, c.diameterUm / (2 * unit)],
      [3, spec.detectorPixels],
      [4, spec.detectorPixels],
    ].forEach(([i, v]) => p.set(i, v));
  return rows.map(row =>
    row.replace(
      /^(\s*NSOD\s+)(\d+)(\s+)(\S+)/,
      (_, start, id, space, value) => `${start}${id}${space}${p.get(Number(id)) ?? value}`,
    ),
  );
}
function checkName(name: string) {
  if (!name.trim() || /[\r\n\0]/.test(name)) throw new Error('Use a nonempty, single-line bundle name.');
}
function syncSources(d: Design, part: NscComponent, before?: Design) {
  const workspace = nscWorkspaceSettings(d),
    fiber = part.fiberBundle!;
  for (const core of fiber.spec.cores)
    if (core.role === 'emitter') {
      const id = fiber.coreObjects[core.id],
        old = workspace.sources[id],
        prior = fiberComponents(before ?? d)
          .find(p => p.id === part.id)
          ?.fiberBundle?.spec.cores.find(c => c.id === core.id);
      workspace.sources[id] = {
        ...old,
        enabled: prior?.role === 'emitter' ? old.enabled : true,
        rays: prior?.role === 'emitter' && prior.rays === core.rays ? old.rays : core.rays,
      };
    }
  return {...d, nscWorkspace: workspace};
}
export function addFiberBundle(
  d: Design,
  spec: FiberBundleSpec,
  name = 'Fiber bundle',
): {design: Design; component: NscComponent} {
  validateFiberBundle(spec);
  checkName(name);
  if (spec.cores.some(c => c.wavelength > d.wavelengths.length))
    throw new Error('Choose an available wavelength.');
  const anchor = (d.objects?.at(-1)?.index ?? 0) + 1,
    rows = newNscObjectRecords('NSC_NULL', anchor);
  rows[0] = ` NSOH NSC_NULL 0 0 ${name}`;
  const coreObjects = Object.fromEntries(spec.cores.map((c, i) => [c.id, anchor + i + 1]));
  const component: NscComponent = {
    id: crypto.randomUUID(),
    name,
    objects: [anchor, ...spec.cores.map(c => coreObjects[c.id])],
    fiberBundle: {spec: structuredClone(spec), anchor, coreObjects},
  };
  let design = writeNscObjects(d, new Map(), [
    rows,
    ...spec.cores.map(c => coreRecords(d, c, spec, coreObjects[c.id], anchor, name)),
  ]);
  design = {...design, nscComponents: [...(d.nscComponents ?? []), component]};
  return {design: syncSources(design, component), component};
}
/** Preserve surviving core identities, bundle placement, and external references. */
export function updateFiberBundle(d: Design, id: string, spec: FiberBundleSpec, name?: string): Design {
  validateFiberBundle(spec);
  let part = d.nscComponents?.find(p => p.id === id);
  if (!part?.fiberBundle) throw new Error('Edit this bundle before combining it with another component.');
  name = name ?? part.name;
  checkName(name);
  if (spec.cores.some(c => c.wavelength > d.wavelengths.length))
    throw new Error('Choose an available wavelength.');
  let next = d,
    fiber = part.fiberBundle;
  const keep = new Set(spec.cores.map(c => c.id)),
    removed = Object.entries(fiber.coreObjects)
      .filter(([id]) => !keep.has(id))
      .map(([, o]) => o);
  if (removed.length) {
    const removedSet = new Set(removed),
      retiringPorts = new Set(
        d.opticalGraph?.nodes.flatMap(n =>
          n.ports.filter(p => removedSet.has(p.object)).map(p => `${n.id}:${p.id}`),
        ),
      );
    const linked =
      d.opticalGraph?.connections.some(
        e =>
          retiringPorts.has(`${e.from.node}:${e.from.port}`) ||
          retiringPorts.has(`${e.to.node}:${e.to.port}`),
      ) ||
      d.opticalGraph?.nodes.some(n =>
        n.internalConnections?.some(
          e => retiringPorts.has(`${n.id}:${e.fromPort}`) || retiringPorts.has(`${n.id}:${e.toPort}`),
        ),
      );
    if (linked) throw new Error('Disconnect the retiring core ports before removing those cores.');
    const staged: NscComponent = {
      ...part,
      objects: part.objects.filter(o => !removedSet.has(o)),
      fiberBundle: {
        ...fiber,
        spec: {...fiber.spec, cores: fiber.spec.cores.filter(c => keep.has(c.id))},
        coreObjects: Object.fromEntries(Object.entries(fiber.coreObjects).filter(([c]) => keep.has(c))),
      },
    };
    if (!staged.fiberBundle!.spec.cores.length) delete staged.fiberBundle;
    next = {
      ...d,
      nscComponents: d.nscComponents!.map(p => (p.id === id ? staged : p)),
      opticalGraph: d.opticalGraph
        ? {
            ...d.opticalGraph,
            nodes: d.opticalGraph.nodes.map(n =>
              n.objects.some(o => removedSet.has(o))
                ? {
                    ...n,
                    objects: n.objects.filter(o => !removedSet.has(o)),
                    ports: n.ports.filter(p => !removedSet.has(p.object)),
                  }
                : n,
            ),
          }
        : undefined,
    };
    const deleted = deleteComponents(next, removed);
    next = deleted.design;
    part = next.nscComponents!.find(p => p.id === id)!;
    fiber = part.fiberBundle ?? {
      spec: fiber.spec,
      anchor: deleted.indexMap.get(fiber.anchor)!,
      coreObjects: {},
    };
  }
  const coreObjects: Record<string, number> = Object.assign(Object.create(null), fiber.coreObjects),
    replacements = new Map<number, string[]>(),
    append: string[][] = [];
  let nextId = next.objects!.at(-1)!.index + 1;
  const anchor = next.objects!.find(o => o.index === fiber.anchor)!,
    anchorRows = [...anchor.raw];
  anchorRows[0] = anchorRows[0].replace(/^(\s*NSOH\s+\S+\s+\S+\s+\S+).*$/, `$1 ${name}`);
  replacements.set(anchor.index, anchorRows);
  for (const core of spec.cores) {
    const exists = Object.hasOwn(coreObjects, core.id),
      object = exists ? coreObjects[core.id] : nextId++;
    coreObjects[core.id] = object;
    const rows = coreRecords(next, core, spec, object, fiber.anchor, name);
    if (exists) replacements.set(object, rows);
    else append.push(rows);
  }
  next = writeNscObjects(next, replacements, append);
  const updated: NscComponent = {
    ...part,
    name,
    objects: [fiber.anchor, ...spec.cores.map(c => coreObjects[c.id])],
    fiberBundle: {
      spec: structuredClone(spec),
      anchor: fiber.anchor,
      coreObjects: Object.fromEntries(Object.entries(coreObjects)),
    },
  };
  next = {
    ...next,
    nscComponents: next.nscComponents!.map(p => (p.id === id ? updated : p)),
    opticalGraph: next.opticalGraph
      ? {
          ...next.opticalGraph,
          nodes: next.opticalGraph.nodes.map(n =>
            n.anchor === fiber.anchor ? {...n, name, objects: updated.objects} : n,
          ),
        }
      : undefined,
  };
  return syncSources(next, updated, d);
}
