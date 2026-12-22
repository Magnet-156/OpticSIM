import test from 'node:test';
import assert from 'node:assert/strict';
import {Workbench} from '../headless/api.mjs';
import {createDesign, patchDesign} from '../headless/design.mjs';

function nearTree(actual, expected, path = 'result') {
  if (typeof expected === 'number') {
    assert.ok(
      Math.abs(actual - expected) <= 1e-12 * Math.max(1, Math.abs(expected)),
      `${path}: ${actual} != ${expected}`,
    );
    return;
  }
  if (expected && typeof expected === 'object') {
    assert.deepEqual(Object.keys(actual), Object.keys(expected));
    for (const key of Object.keys(expected)) nearTree(actual[key], expected[key], `${path}.${key}`);
    return;
  }
  assert.equal(actual, expected, path);
}

test('real compiled NSC tracing honors ray count, is repeatable and survives a rejected prescription', async () => {
  const wb = new Workbench({threads: 2});
  try {
    const design = createDesign();
    const request = {operation: 'trace', design, options: {rays: 1000, seed: 42}, full: true};
    const first = await wb.execute(request),
      repeat = await wb.execute(request);
    assert.equal(first.executionEngine, 'compiled-wasm');
    assert.equal(first.metrics.launched, 1000);
    nearTree(first.metrics, repeat.metrics);
    nearTree(first.detectors, repeat.detectors);
    assert.ok(first.detectors[0].power > 0.8 && first.detectors[0].power < 1);
    assert.ok(Number.isFinite(first.detectors[0].rmsRadius));
    const invalid = patchDesign(design, [{target: 'object', id: 2, material: 'NONEXISTENT_GLASS'}]);
    await assert.rejects(() => wb.execute({...request, design: invalid}), /material|glass|catalog/i);
    const valid = await wb.execute(request);
    nearTree(valid.metrics, first.metrics);
    await assert.rejects(() => wb.execute({...request, options: {rays: 1.5}}), /integer/i);
  } finally {
    await wb.close();
  }
});

test('real sequential coordinate search improves defocus within bounds without losing rays', async () => {
  const wb = new Workbench();
  try {
    const design = patchDesign(createDesign({preset: 'singlet'}), [
      {target: 'surface', id: 's2', thickness: 35},
    ]);
    const result = await wb.execute({
      operation: 'optimize',
      design,
      variables: [{target: 'surface', id: 's2', property: 'thickness', min: 30, max: 65, step: 5}],
      options: {rings: 3},
      maxEvaluations: 20,
    });
    assert.ok(
      result.best.value < result.baseline.value / 5,
      JSON.stringify({baseline: result.baseline, best: result.best}),
    );
    assert.ok(result.evaluations <= 20);
    assert.ok(result.best.throughput >= result.baseline.throughput);
    const thickness = result.bestDesign.surfaces.find(s => s.id === 's2').thickness;
    assert.ok(thickness >= 30 && thickness <= 65);
    assert.equal(design.surfaces[2].thickness, 35);
  } finally {
    await wb.close();
  }
});

test('explicit Python reference and compiled backend agree on total detector power', async () => {
  const compiled = new Workbench({threads: 2}),
    reference = new Workbench({backend: 'reference'});
  try {
    const request = {operation: 'trace', design: createDesign(), options: {rays: 200, seed: 21}, full: true};
    const a = await compiled.execute(request),
      b = await reference.execute(request);
    assert.equal(b.executionEngine, 'native-python-reference');
    assert.equal(a.metrics.launched, b.metrics.launched);
    assert.ok(Math.abs(a.detectors[0].power - b.detectors[0].power) < 1e-10);
    assert.ok(Math.abs(a.detectors[0].rmsRadius - b.detectors[0].rmsRadius) < 1e-9);
  } finally {
    await compiled.close();
    await reference.close();
  }
});
