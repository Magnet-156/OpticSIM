import {designMode, validateDesign} from '../lib/optics/model.ts';
import {describeDesign} from './design.mjs';
import {sequentialGeometry} from './geometry.mjs';
import {elementsOf, elementType} from './component.mjs';
import {optimize, summarizeResult} from './search.mjs';
import {errorObject} from './errors.mjs';
import {nscEnvelope} from './envelope.mjs';

/** One-call overview of a design for an agent: what it is, how it performs,
 * what is wrong or risky, and what to try next. Every number comes from the
 * engine or the prescription; suggestions are heuristics and say so. */
export async function designReport(engine, design, {focusCheck = true} = {}) {
  const mode = designMode(design),
    description = describeDesign(design),
    suggestions = [];
  if (mode === 'NSC') {
    let trace = null,
      layout = {};
    try {
      trace = summarizeResult(
        await engine.request(
          {action: 'trace', design, options: {rays: 10000, seed: 42}},
          {detail: 'summary'},
        ),
      );
    } catch (error) {
      trace = {error: errorObject(error)};
    }
    try {
      layout = nscEnvelope((await engine.request({action: 'inspect', design, options: {}})).geometry, design);
    } catch (error) {
      layout = {layoutError: errorObject(error)};
    }
    // Each enabled source alone: what reaches every detector (and fibre core).
    const sources = description.objects
      .filter(o => o.type === 'NSC_SR2A' && o.parameters[1]?.value > 0 && o.parameters[2]?.value > 0)
      .map(o => o.id);
    const perSource = [];
    if (sources.length > 1)
      for (const source of sources) {
        try {
          const r = summarizeResult(
            await engine.request(
              {
                action: 'trace',
                design,
                options: {sources: sources.map(s => ({object: s, rays: s === source ? 10000 : 0})), seed: 42},
              },
              {detail: 'summary'},
            ),
          );
          perSource.push({
            source,
            inputPower: r.metrics.inputPower,
            unresolvedPower: r.metrics.unresolvedPower,
            detectors: r.detectors.map(d => ({
              object: d.object,
              power: d.power,
              ...(d.fiber ? {fiberAcceptedPower: d.fiber.acceptedPower} : {}),
            })),
          });
        } catch (error) {
          perSource.push({source, error: errorObject(error)});
        }
      }
    for (const d of trace?.detectors ?? [])
      if (Number.isFinite(d.rmsInPixels) && d.rmsInPixels < 2)
        suggestions.push(
          `Detector ${d.object}: RMS is ${d.rmsInPixels.toFixed(2)} pixels; the grid-based RMS is resolution-limited. Use a finer detector before optimising detectorRms.`,
        );
    for (const o of layout.boxOverlaps ?? [])
      suggestions.push(
        `${o.names.join(' and ')} (${[...o.objects.map(id => `object ${id}`), ...o.mounts.map(id => `mount on ${id}`)].join(', ')}) intersect by ${o.depth.toPrecision(3)} mm: check for a collision (inspect boxOverlaps).`,
      );
    if (trace?.metrics?.unresolvedRays > 0)
      suggestions.push(
        `${trace.metrics.unresolvedRays} rays stopped at interactions the engine could not resolve (see trace unresolved); look for grazing rims or touching solids.`,
      );
    return {
      name: design.name,
      mode,
      units: description.units,
      objects: description.objects.map(({parameters, ...o}) => o),
      ...(description.fibers ? {fibers: description.fibers} : {}),
      ...(description.mounts ? {mounts: description.mounts} : {}),
      ...layout,
      trace10k: trace,
      ...(perSource.length ? {perSource} : {}),
      compatibilityIssues: description.compatibilityIssues,
      suggestions,
    };
  }
  const issues = validateDesign(design),
    blockers = issues.filter(i => i.severity === 'error');
  const stop = design.surfaces.find(s => s.stop)?.id ?? null;
  const elements = elementsOf(design.surfaces.slice(1, -1)).map(e => ({
    from: e.from,
    to: e.to,
    type: elementType(e),
    glasses: e.glasses,
    radii: e.surfaces.map(s => s.radius),
    clearDiameter: 2 * Math.max(...e.surfaces.map(s => s.semiDiameter)),
  }));
  const geometry = sequentialGeometry(design);
  const report = {
    name: design.name,
    mode,
    units: description.units,
    system: {
      aperture: design.aperture,
      fieldType: design.fieldType === 0 ? 'angle (deg)' : 'object height',
      fields: design.fields,
      wavelengths: design.wavelengths,
      primary: design.primary,
      aiming: design.aiming,
      stop,
    },
    elements,
    geometry: geometry.supported
      ? {totalTrack: geometry.totalTrack, elements: geometry.elements, gaps: geometry.gaps}
      : {supported: false, reason: geometry.reason},
    compatibilityIssues: issues,
  };
  if (blockers.length) {
    suggestions.push('Resolve the compatibility errors before tracing (see compatibilityIssues).');
    return {...report, suggestions};
  }
  try {
    const all = design.fields.map((_, i) => i);
    const [gauss, hex, audit, wave] = await Promise.all([
      engine.request({
        action: 'merit',
        design,
        options: {rings: 6, pupilSampling: 'gaussian', arms: 12, fields: all},
      }),
      engine.request({action: 'merit', design, options: {rings: 8, fields: all}}),
      engine.request({action: 'inspect', design, options: {}}),
      engine
        .request({action: 'wavefront', design, options: {fields: all}})
        .catch(error => ({error: errorObject(error)})),
    ]);
    const first = gauss.fields[0].metrics;
    const section = (gauss.warnings ?? []).find(w => /^First-order values .* y section/.test(w));
    report.firstOrder = {
      efl: first.efl,
      bfl: first.bfl,
      fNumber: first.fno,
      unit: 'mm',
      ...(section ? {note: section} : {}),
    };
    report.performance = {
      unit: 'mm',
      measurement:
        'Polychromatic RMS spot radius about each field centroid. gaussianRms: Gaussian 6x12 pupil quadrature (converged estimate); hexapolarRms: equal-weight 8-ring hexapolar (the website convention, biased high).',
      fields: gauss.fields.map((row, i) => ({
        field: row.field,
        x: design.fields[row.field].x,
        y: design.fields[row.field].y,
        gaussianRms: row.metrics.rms,
        hexapolarRms: hex.fields[i].metrics.rms,
        centroid: row.metrics.centroid,
        raysLost: row.metrics.lost,
        raysLaunched: row.metrics.launched,
        ...(wave.fields
          ? {wavefrontRmsWaves: wave.fields[i].wavefrontRms, strehl: wave.fields[i].strehl}
          : {}),
      })),
      ...(wave.fields
        ? {
            wavefront:
              'wavefrontRmsWaves: polychromatic RMS wavefront error, piston and tilt removed (waves); strehl: pupil integral, null when the RMS exceeds 0.35 waves.',
          }
        : {wavefrontError: wave.error}),
    };
    // Airy radius at the primary wavelength: compare the geometric spot with diffraction.
    const primary = design.wavelengths[design.primary]?.value;
    if (Number.isFinite(report.firstOrder.fNumber) && primary) {
      const airy = 1.22 * primary * 1e-3 * report.firstOrder.fNumber;
      report.performance.airyRadius = airy;
      if (report.performance.fields.some(f => f.gaussianRms < 2 * airy))
        suggestions.push(
          `At least one field has an RMS spot within two Airy radii (${(airy * 1e3).toFixed(2)} um): the system is near the diffraction limit, so spot size understates its quality differences. Optimise with objective.metric "wavefront" and judge with the wavefront and mtf operations.`,
        );
    }
    report.materials = audit.materials ?? [];
    for (const m of report.materials) if (m.warning) suggestions.push(m.warning);
    if (report.performance.fields.some(f => f.raysLost > 0))
      suggestions.push(
        'Some rays are vignetted: check apertures before optimising, and keep the default throughput guard.',
      );
  } catch (error) {
    report.traceError = errorObject(error);
    suggestions.push('The design does not trace; see traceError.');
    return {...report, suggestions};
  }
  if (geometry.supported) {
    const bad = geometry.elements.filter(e => !e.toImage && (!Number.isFinite(e.edge) || e.edge < 0));
    for (const e of bad)
      suggestions.push(
        `${e.material} element ${e.from}->${e.to} has ${Number.isFinite(e.edge) ? `a negative edge thickness (${e.edge.toFixed(3)} ${geometry.units})` : 'a surface that does not reach its semi-diameter'} at semi-diameter ${e.edgeHeight}: reduce the semi-diameter or add minEdgeThickness constraints when optimising.`,
      );
  }
  // Best focus: the image distance is the usual free compensator.
  const last = design.surfaces.at(-2);
  if (focusCheck && typeof last.thickness === 'number' && last.thickness > 0) {
    const span = Math.max(0.1 * last.thickness, 1);
    try {
      const focus = await optimize(engine, {
        design,
        variables: [
          {
            target: 'surface',
            id: last.id,
            property: 'thickness',
            min: Math.max(0, last.thickness - span),
            max: last.thickness + span,
          },
        ],
        objective: {fields: 'all'},
        options: {rings: 6, pupilSampling: 'gaussian', arms: 12},
        algorithm: 'dls',
        maxEvaluations: 20,
      });
      report.focus = {
        variable: `${last.id}.thickness`,
        current: last.thickness,
        best: focus.best.values[0],
        rmsCurrent: focus.baseline.value,
        rmsBest: focus.best.value,
        unit: description.units.length,
      };
      if (focus.best.value < 0.95 * focus.baseline.value)
        suggestions.push(
          `The image is not at best focus: ${last.id}.thickness ${last.thickness} -> ${focus.best.values[0].toFixed(4)} lowers the all-field RMS from ${focus.baseline.value.toPrecision(4)} to ${focus.best.value.toPrecision(4)} mm. Include it as a variable (or tolerance compensator).`,
        );
    } catch (error) {
      report.focus = {error: errorObject(error)};
    }
  }
  if (design.fields.length > 1)
    suggestions.push(
      'Optimise with objective.fields "all" and options.pupilSampling "gaussian"; use algorithm "dls" for radii/thicknesses and add geometry constraints (minCenterThickness, minEdgeThickness, minEdgeAirGap).',
    );
  suggestions.push(
    'Before reporting a result: verify (denser sampling) and tolerance (manufacturing, alignment and glass deviations with a focus compensator).',
  );
  return {
    ...report,
    suggestions,
    suggestionNote: 'Suggestions are heuristics; the numbers above are computed.',
  };
}
