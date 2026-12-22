// Layout pictures: engine outlines and ray paths projected to SVG at a known
// scale, sequential surface profiles, input checks and the interfaces.
import test from 'node:test';
delete process.env.OWB_CATALOG_DIR;
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Workbench} from '../headless/api.mjs';
import {createDesign} from '../headless/design.mjs';
import {tools} from '../headless/mcp.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const labels = svg => [...svg.matchAll(/<text [^>]*class="label">([^<]*)<\/text>/g)].map(m => m[1]);
const polylines = svg =>
  [...svg.matchAll(/<polyline points="([^"]*)" stroke="([^"]*)"/g)].map(m => ({
    stroke: m[2],
    points: m[1].split(' ').map(p => p.split(',').map(Number)),
  }));

test('NSC layouts project the engine outlines and ray paths at the stated scale', async () => {
  const wb = new Workbench({threads: 1});
  try {
    const design = createDesign({preset: 'nsc-singlet'});
    // 740 px wide minus 40 px of margins over 70 mm: 10 px per mm, z across from 0.
    const r = await wb.execute({
      operation: 'layout',
      design,
      window: {across: [0, 70], up: [-10, 10]},
      width: 740,
      rays: {seed: 1},
    });
    assert.equal(r.scale, 10);
    assert.match(r.svg, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="740" height="304"/);
    assert.deepEqual(labels(r.svg), ['2', '3']);
    assert.equal(r.objects, 2);
    assert.ok(r.rays > 10, `${r.rays} rays`);
    assert.match(r.svg, /■ source 1/);
    const lines = polylines(r.svg);
    // The detector (orange) is the plane z = 65: x = 20 + 65 * 10 px.
    const detector = lines.filter(l => l.stroke === '#e67e00');
    assert.ok(detector.length && detector.every(l => l.points.every(([x]) => x === 670)));
    // The lens front vertex is at z = 15, its sag at the 5 mm clear radius 0.2506 mm.
    const lens = lines.filter(l => l.stroke === '#1f4fbf').flatMap(l => l.points);
    assert.equal(Math.min(...lens.map(([x]) => x)), 170);
    // Rays start at the source plane z = 0.
    assert.ok(lines.filter(l => l.stroke === '#d62828').every(l => l.points[0][0] === 20));

    const plain = await wb.execute({
      operation: 'layout',
      design,
      rays: false,
      labels: false,
      axes: ['x', 'y'],
    });
    assert.equal(plain.rays, 0);
    assert.deepEqual(labels(plain.svg), []);
    assert.deepEqual(plain.axes, ['x', 'y']);
    await assert.rejects(wb.execute({operation: 'layout', design, axes: ['z', 'z']}), /two different axes/);
    await assert.rejects(
      wb.execute({operation: 'layout', design, window: {across: [5, 1], up: [0, 1]}}),
      /window must be/,
    );
    await assert.rejects(wb.execute({operation: 'layout', design, width: 100}), /width must be/);
  } finally {
    await wb.close();
  }
});

test('sequential layouts draw surface profiles, element edges and rays per field', async () => {
  const wb = new Workbench();
  try {
    const design = createDesign({preset: 'doublet'});
    const r = await wb.execute({operation: 'layout', design});
    assert.deepEqual(labels(r.svg), ['s1', 's2', 's3', 'image']);
    assert.match(r.svg, /■ field 0.*■ field 1/);
    const one = await wb.execute({operation: 'layout', design, rays: {fields: [1], rings: 2}});
    assert.match(one.svg, /■ field 1/);
    assert.doesNotMatch(one.svg, /field 0/);
    assert.ok(one.rays > 0 && one.rays < r.rays);
    await assert.rejects(wb.execute({operation: 'layout', design, axes: ['z', 'x']}), /meridional y–z plane/);
    await assert.rejects(wb.execute({operation: 'layout', design, rays: {seed: 1}}), /take rings and fields/);
  } finally {
    await wb.close();
  }
});

test('layout is available from MCP and the CLI', async () => {
  assert.ok(tools.some(t => t.name === 'owb_layout') && tools.some(t => t.name === 'owb_inspect'));
  const dir = await mkdtemp(join(tmpdir(), 'owb-layout-'));
  try {
    await writeFile(join(dir, 'nsc.optics.json'), JSON.stringify(createDesign({preset: 'nsc-singlet'})));
    await writeFile(join(dir, 'spec.json'), JSON.stringify({rays: false, width: 600}));
    const code = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          join(root, 'bin/owb.mjs'),
          'layout',
          join(dir, 'nsc.optics.json'),
          '--spec',
          join(dir, 'spec.json'),
          '--out',
          join(dir, 'nsc.svg'),
        ],
        {stdio: 'ignore'},
      );
      child.on('error', reject);
      child.on('exit', resolve);
    });
    assert.equal(code, 0);
    assert.match(await readFile(join(dir, 'nsc.svg'), 'utf8'), /^<svg [^>]*width="600"/);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
