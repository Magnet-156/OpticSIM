// Layout pictures as standalone SVG: the engine's own part outlines (NSC) or
// surface profiles (sequential), recorded mounts, and traced ray paths,
// projected on the plane the caller names. The picture shows the design as the
// engine sees it; it adds nothing (no inferred parts or housings).
import {describeDesign} from './design.mjs';
import {OwbError} from './errors.mjs';
import {mountsOf, mountLines, crossesMountWall} from './envelope.mjs';

function fail(message) {
  throw new OwbError('INVALID_REQUEST', message);
}
const AXIS = {x: 0, y: 1, z: 2};
const RAY_COLOURS = ['#d62828', '#1f6fd1', '#2a9d3a', '#8e44ad', '#e67e00', '#795548', '#0e8a8a', '#c2185b'];
const PART_COLOURS = {
  lens: '#1f4fbf',
  block: '#0e8a8a',
  mirror: '#15803d',
  detector: '#e67e00',
  image: '#555',
  mount: '#8a8a8a',
  other: '#666',
};
const LENSES = new Set(['NSC_SLEN', 'NSC_EVAS', 'NSC_SPHE', 'NSC_ELLI', 'NSC_CYLENS', 'NSC_GRIN9']);
const BLOCKS = new Set(['NSC_RBLK', 'NSC_CBLK', 'NSC_POBJ']);
const escape = text =>
  String(text).replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c]);
const isMirror = material => String(material ?? '').toUpperCase() === 'MIRROR';
const isAir = material => ['', 'AIR'].includes(String(material ?? '').toUpperCase());

function niceLength(target) {
  const p = 10 ** Math.floor(Math.log10(target));
  return [5, 2, 1].map(m => m * p).find(v => v <= target) ?? p;
}

function checkInput(input) {
  const axes = input.axes ?? ['z', 'y'];
  if (
    !Array.isArray(axes) ||
    axes.length !== 2 ||
    !axes.every(a => Object.hasOwn(AXIS, a)) ||
    axes[0] === axes[1]
  )
    fail('axes must be two different axes from x, y, z: [across, up].');
  const width = input.width ?? 1000;
  if (!Number.isInteger(width) || width < 300 || width > 4000)
    fail('width must be an integer from 300 to 4000 (pixels).');
  if (input.labels !== undefined && typeof input.labels !== 'boolean') fail('labels must be a boolean.');
  const rays = input.rays ?? true;
  if (typeof rays !== 'boolean' && (!rays || typeof rays !== 'object' || Array.isArray(rays)))
    fail('rays must be a boolean or trace options.');
  const window = input.window;
  if (window !== undefined) {
    const range = r => Array.isArray(r) && r.length === 2 && r.every(Number.isFinite) && r[1] > r[0];
    if (
      !window ||
      typeof window !== 'object' ||
      !range(window.across) ||
      !range(window.up) ||
      Object.keys(window).some(k => !['across', 'up'].includes(k))
    )
      fail('window must be {across: [min, max], up: [min, max]} in mm.');
  }
  return {axes, width, labels: input.labels ?? true, rays, window};
}

/** NSC: inspect geometry plus display paths of a full trace, coloured by source. */
async function nscParts(design, {rays}, {inspect, trace}) {
  const geometry = (await inspect(design)).geometry ?? [];
  const materials = new Map(describeDesign(design).objects.map(o => [o.id, o.material]));
  const parts = geometry
    .filter(g => !['NSC_NULL', 'NSC_SR2A'].includes(g.type) && g.lines?.some(line => line.length))
    .map(g => ({
      label: String(g.object),
      lines: g.lines,
      kind: isMirror(materials.get(g.object))
        ? 'mirror'
        : g.type === 'NSC_DETE'
          ? 'detector'
          : LENSES.has(g.type)
            ? 'lens'
            : BLOCKS.has(g.type)
              ? 'block'
              : 'other',
    }));
  const mounts = mountsOf(design)
    .map(m => ({...m, row: geometry.find(g => g.object === m.frame)}))
    .filter(m => m.row);
  for (const m of mounts) parts.push({lines: mountLines(m.row, m.mount), kind: 'mount'});
  if (rays === false) return {parts, paths: [], keys: [], warnings: []};
  const result = await trace(design, rays === true ? {} : rays);
  const keys = [...new Set(result.paths.map(p => p.source))].sort((a, b) => a - b);
  // Mounts are not traced: report drawn rays that pass through a mount wall.
  const mountCrossings = mounts
    .map(m => ({
      mount: m.frame,
      name: `mount of ${m.name}`,
      bySource: Object.fromEntries(
        keys
          .map(k => [
            k,
            result.paths.filter(p => p.source === k && crossesMountWall(p.points, m.row, m.mount)).length,
          ])
          .filter(([, n]) => n),
      ),
    }))
    .filter(m => Object.keys(m.bySource).length);
  return {
    parts,
    paths: result.paths.map(p => ({points: p.points, group: keys.indexOf(p.source)})),
    keys: keys.map(k => `source ${k}`),
    warnings: result.warnings ?? [],
    mountCrossings,
    drawnRays: Object.fromEntries(keys.map(k => [k, result.paths.filter(p => p.source === k).length])),
  };
}

/** Sequential: surface profiles and ray paths of full traces (one per field), coloured by field. */
async function sequentialParts(design, {rays}, {trace}) {
  const spec = rays === true || rays === false ? {} : rays;
  for (const key of Object.keys(spec))
    if (!['rings', 'fields'].includes(key))
      fail(`Sequential layout rays take rings and fields (got ${key}).`);
  const fields =
    spec.fields === undefined || spec.fields === 'all' ? design.fields.map((_, i) => i) : spec.fields;
  if (
    !Array.isArray(fields) ||
    !fields.length ||
    fields.some(f => !Number.isInteger(f) || f < 0 || f >= design.fields.length)
  )
    fail(`fields must be "all" or field indices 0–${design.fields.length - 1}.`);
  const traces = [];
  for (const field of rays === false ? [0] : fields)
    traces.push(await trace(design, {rings: spec.rings ?? 3, field}));
  const surfaces = traces[0].surfaces,
    parts = [];
  surfaces.forEach((s, i) => {
    const last = i === surfaces.length - 1;
    parts.push({
      label: last ? 'image' : (design.surfaces[s.surface]?.id ?? String(s.surface)),
      lines: [s.points],
      kind: last ? 'image' : isMirror(s.material) ? 'mirror' : 'lens',
    });
    // Element edges: join the rims of consecutive surfaces with glass between them.
    const next = surfaces[i + 1];
    if (next && !isAir(s.material) && !isMirror(s.material))
      parts.push({
        lines: [
          [s.points[0], next.points[0]],
          [s.points.at(-1), next.points.at(-1)],
        ],
        kind: 'lens',
      });
  });
  const paths =
    rays === false ? [] : traces.flatMap((t, k) => t.paths.map(p => ({points: p.points, group: k})));
  return {
    parts,
    paths,
    keys: rays === false ? [] : fields.map(f => `field ${f}`),
    warnings: traces.flatMap(t => t.warnings ?? []),
  };
}

/** {svg, axes, scale, window, objects, rays}. trace and inspect run engine requests. */
export async function layoutPicture(design, input, engine) {
  const options = checkInput(input);
  const sequential = design.mode !== 'NSC';
  if (sequential && !(options.axes.includes('y') && options.axes.includes('z')))
    fail('Sequential layouts are drawn in the meridional y–z plane: axes ["z","y"] or ["y","z"].');
  const {
    parts,
    paths,
    keys,
    warnings,
    mountCrossings = [],
    drawnRays,
  } = await (sequential ? sequentialParts : nscParts)(design, options, engine);
  const [h, v] = options.axes.map(a => AXIS[a]);
  let window = options.window;
  if (!window) {
    const points = [...parts.flatMap(p => p.lines.flat()), ...paths.flatMap(p => p.points)];
    if (!points.length) fail('Nothing to draw: the design has no drawn parts or rays.');
    const span = i => {
      let lo = Infinity,
        hi = -Infinity;
      for (const p of points) {
        lo = Math.min(lo, p[i]);
        hi = Math.max(hi, p[i]);
      }
      const pad = Math.max(0.04 * (hi - lo), 0.5);
      return [lo - pad, hi + pad];
    };
    window = {across: span(h), up: span(v)};
  }
  const margin = {left: 20, right: 20, top: 46, bottom: 58};
  let scale = (options.width - margin.left - margin.right) / (window.across[1] - window.across[0]);
  scale = Math.min(scale, 3000 / (window.up[1] - window.up[0]));
  const plotW = (window.across[1] - window.across[0]) * scale,
    plotH = Math.max((window.up[1] - window.up[0]) * scale, 60);
  const W = Math.round(plotW + margin.left + margin.right),
    H = Math.round(plotH + margin.top + margin.bottom);
  const X = p => (margin.left + (p[h] - window.across[0]) * scale).toFixed(2);
  const Y = p => (margin.top + (window.up[1] - p[v]) * scale).toFixed(2);
  const poly = (points, attrs) =>
    `<polyline points="${points.map(p => `${X(p)},${Y(p)}`).join(' ')}" ${attrs}/>`;
  const body = [];
  for (const p of paths)
    body.push(
      poly(
        p.points,
        `stroke="${RAY_COLOURS[p.group % RAY_COLOURS.length]}" stroke-width="0.7" stroke-opacity="0.55"`,
      ),
    );
  for (const part of parts)
    for (const line of part.lines)
      if (line.length > 1)
        body.push(
          poly(
            line,
            `stroke="${PART_COLOURS[part.kind]}" stroke-width="${part.kind === 'mount' ? 1 : 1.3}"${part.kind === 'mount' ? ' stroke-dasharray="4 3"' : ''}`,
          ),
        );
  if (options.labels)
    for (const part of parts) {
      if (part.label === undefined) continue;
      const points = part.lines.flat(),
        top = points.reduce((a, b) => (b[v] > a[v] ? b : a));
      const centre = points.reduce((sum, p) => sum + p[h], 0) / points.length;
      body.push(
        `<text x="${X({[h]: centre})}" y="${(Number(Y(top)) - 4).toFixed(2)}" class="label">${escape(part.label)}</text>`,
      );
    }
  const bar = niceLength((window.across[1] - window.across[0]) / 5),
    by = H - 22;
  const legend = keys
    .map((key, i) => `<tspan fill="${RAY_COLOURS[i % RAY_COLOURS.length]}">■ ${escape(key)}</tspan>`)
    .join('  ');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Helvetica, Arial, sans-serif">
<style>polyline{fill:none} .label{font-size:11px;fill:#111;text-anchor:middle;paint-order:stroke;stroke:#fff;stroke-width:3px} .t{font-size:15px;font-weight:600;fill:#111} .s{font-size:11.5px;fill:#444}</style>
<rect width="100%" height="100%" fill="#fff"/>
<text x="${margin.left}" y="20" class="t">${escape(design.name ?? 'Design')}</text>
<text x="${margin.left}" y="37" class="s">${options.axes[0]} across, ${options.axes[1]} up (mm). ${sequential ? 'Surface profiles at their semi-diameters' : `Engine outlines; lenses at their clear aperture; ${parts.some(p => p.kind === 'mount') ? 'mounts dashed' : 'no mounts'}`}.</text>
<clipPath id="plot"><rect x="${margin.left}" y="${margin.top}" width="${plotW.toFixed(2)}" height="${plotH.toFixed(2)}"/></clipPath>
<g clip-path="url(#plot)">
${body.join('\n')}
</g>
<line x1="${margin.left}" y1="${by}" x2="${(margin.left + bar * scale).toFixed(2)}" y2="${by}" stroke="#111" stroke-width="2"/>
<text x="${margin.left}" y="${by + 15}" class="s">${bar} mm</text>
<text x="${W - margin.right}" y="${by + 4}" class="s" text-anchor="end">${legend}</text>
</svg>
`;
  return {
    svg,
    axes: options.axes,
    scale,
    window,
    objects: parts.filter(p => p.label !== undefined).length,
    rays: paths.length,
    ...(drawnRays ? {drawnRays} : {}),
    ...(mountCrossings.length
      ? {
          mountCrossings,
          mountCrossingsNote:
            'Drawn rays (per source) that pass through a mount wall. Mounts are not traced, so this light is not blocked in traces: move the part or the mount, or treat it as lost.',
        }
      : {}),
    ...(warnings.length ? {warnings} : {}),
  };
}
