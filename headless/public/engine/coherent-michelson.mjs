// Generated from lib/optics/coherent-michelson.ts; run scripts/build-node-analysis.mjs.
const TAU = 2 * Math.PI,
  COS_LIMIT = Math.cos(Math.PI / 180),
  EPS = 1e-12;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const reflect = (d, n) => sub(d, scale(n, 2 * dot(d, n)));
const norm = a => Math.hypot(...a);
const finite = x => typeof x === 'number' && Number.isFinite(x);
const phase = a => Math.atan2(Math.sin(a), Math.cos(a));
const sinc = x => (Math.abs(x) < 1e-5 ? 1 - (x * x) / 6 + x ** 4 / 120 : Math.sin(x) / x);
const positive = x => finite(x) && x > 0;
function checkVector(v, name) {
  if (!Array.isArray(v) || v.length !== 3 || !v.every(finite))
    throw new Error(`${name} needs three finite coordinates.`);
}
function checkFrame(p, name) {
  checkVector(p.origin, name);
  for (const [key, axis] of [
    ['U', p.u],
    ['V', p.v],
    ['normal', p.normal],
  ]) {
    checkVector(axis, `${name} ${key}`);
    if (Math.abs(norm(axis) - 1) > 1e-8) throw new Error(`${name} axes must be normalized.`);
  }
  if (Math.max(Math.abs(dot(p.u, p.v)), Math.abs(dot(p.u, p.normal)), Math.abs(dot(p.v, p.normal))) > 1e-8)
    throw new Error(`${name} axes must be orthogonal.`);
}
function checkPlane(p, name) {
  checkFrame(p, name);
  if (!positive(p.halfWidth) || !positive(p.halfHeight))
    throw new Error(`${name} needs a positive rectangular aperture.`);
}
function validate(s) {
  if (
    !s?.source ||
    !s.splitter ||
    !s.mirrorA ||
    !s.mirrorB ||
    !Array.isArray(s.detectors) ||
    !s.detectors.length
  )
    throw new Error('Select one source, one splitter, two mirrors and at least one detector.');
  checkPlane({...s.source, normal: s.source.d}, 'Coherent source');
  if (!positive(s.source.power) || !positive(s.source.wavelengthMm))
    throw new Error('Coherent source power and wavelength must be positive.');
  checkPlane(s.splitter, 'Beam splitter');
  checkPlane(s.mirrorA, 'Mirror A');
  checkPlane(s.mirrorB, 'Mirror B');
  if (
    Math.abs(dot(s.source.d, s.splitter.normal)) < 1e-6 ||
    Math.abs(dot(s.source.d, reflect(s.source.d, s.splitter.normal))) > 0.999
  )
    throw new Error('The beam splitter must define two distinct Michelson arms.');
  const ids = new Set();
  for (const d of s.detectors) {
    checkFrame(d, `Detector ${d.object}`);
    if (
      !Number.isInteger(d.object) ||
      ids.has(d.object) ||
      !positive(d.width) ||
      !positive(d.height) ||
      !Number.isInteger(d.pixelsX) ||
      !Number.isInteger(d.pixelsY) ||
      d.pixelsX < 1 ||
      d.pixelsY < 1 ||
      d.pixelsX * d.pixelsY > 4194304
    )
      throw new Error('Detectors need unique integer IDs, positive sizes and at most 4,194,304 pixels.');
    if (d.frontOnly !== undefined && typeof d.frontOnly !== 'boolean')
      throw new Error(`Detector ${d.object} front-only setting must be boolean.`);
    ids.add(d.object);
  }
  if (s.edgeSamples !== undefined && ![2, 4, 8, 16].includes(s.edgeSamples))
    throw new Error('Choose 2, 4, 8 or 16 initial edge samples per pixel axis.');
}
function compileBranch(s, d, arm, sourcePort, inputIrradiance) {
  const interactions = [];
  let direction = [...s.source.d],
    phaseLength = 0,
    interfacePhase = 0;
  const encounter = (plane, reflected, mirror = false) => {
    const incoming = [...direction],
      outgoing = reflected ? reflect(incoming, plane.normal) : incoming;
    phaseLength += dot(sub(incoming, outgoing), sub(plane.origin, s.source.origin));
    interfacePhase += mirror ? Math.PI : reflected ? Math.PI / 2 : 0;
    interactions.push({plane, incoming, outgoing});
    direction = outgoing;
  };
  encounter(s.splitter, arm === 'B');
  encounter(arm === 'A' ? s.mirrorA : s.mirrorB, true, true);
  encounter(s.splitter, sourcePort ? arm === 'B' : arm === 'A');
  const incidence = Math.abs(dot(direction, d.normal));
  if (incidence < COS_LIMIT - 1e-12)
    throw new Error(
      `Arm ${arm} reaches detector ${d.object} at more than 1° from normal. This coherent scalar mode requires near-normal return beams.`,
    );
  const constraints = [];
  let origin = [...d.origin],
    u = [...d.u],
    v = [...d.v];
  const reverseProject = (plane, travel) => {
    const denominator = dot(plane.normal, travel);
    if (Math.abs(denominator) < 1e-12) throw new Error('A coherent path is parallel to a required plane.');
    const c = dot(plane.normal, sub(origin, plane.origin)) / denominator,
      a = dot(plane.normal, u) / denominator,
      b = dot(plane.normal, v) / denominator;
    constraints.push([c - EPS, a, b]); // Positive forward travel between successive encounters.
    origin = sub(origin, scale(travel, c));
    u = sub(u, scale(travel, a));
    v = sub(v, scale(travel, b));
    for (const [axis, half] of [
      [plane.u, plane.halfWidth],
      [plane.v, plane.halfHeight],
    ]) {
      const offset = dot(sub(origin, plane.origin), axis),
        au = dot(u, axis),
        av = dot(v, axis);
      constraints.push([half - offset, -au, -av], [half + offset, au, av]);
    }
  };
  for (let i = interactions.length - 1; i >= 0; i--)
    reverseProject(interactions[i].plane, interactions[i].outgoing);
  reverseProject({...s.source, normal: s.source.d}, s.source.d);
  // Native convention: detector local +Z is accepted propagation direction.
  const accepted = !d.frontOnly || dot(direction, d.normal) >= 0;
  return {
    arm,
    direction,
    interactions,
    constraints,
    phaseLength,
    interfacePhase,
    incidence,
    irradiance: accepted ? (inputIrradiance * incidence) / 4 : 0,
  };
}
/** Prune only inequalities provably true over the entire detector. Remaining
 * coefficients are flat to avoid millions of short-array iterator operations. */
function prepareMask(constraints, halfWidth, halfHeight, enabled) {
  if (!enabled) return {data: new Float64Array(0), empty: true};
  const active = [];
  for (let i = 0; i < constraints.length; i++) {
    const c = constraints[i][0],
      a = constraints[i][1],
      b = constraints[i][2];
    const extent = Math.abs(a) * halfWidth + Math.abs(b) * halfHeight;
    if (c + extent < -EPS) return {data: new Float64Array(0), empty: true};
    if (c - extent < -EPS) active.push(c, a, b);
  }
  return {data: new Float64Array(active), empty: false};
}
/** Intersection of every affine half-plane along a detector row. margin=+1
 * gives possibly intersecting pixel centres, -1 gives wholly contained pixel
 * centres, and zero gives exact point membership used by edge quadrature.
 * This is the original min/max cell test algebraically solved for row X. */
function rowSpan(mask, v, hu, hv, margin) {
  if (mask.empty) return [Infinity, -Infinity];
  let lo = -Infinity,
    hi = Infinity;
  const data = mask.data;
  for (let i = 0; i < data.length; i += 3) {
    const a = data[i + 1],
      b = data[i + 2];
    const value = data[i] + b * v + margin * (Math.abs(a) * hu + Math.abs(b) * hv) + EPS;
    if (a === 0) {
      if (value < 0) return [Infinity, -Infinity];
    } else if (a > 0) lo = Math.max(lo, -value / a);
    else hi = Math.min(hi, -value / a);
    if (lo > hi) return [Infinity, -Infinity];
  }
  return [lo, hi];
}
function centralPath(s, detector, branch) {
  let point = [...s.source.origin],
    valid = true;
  const points = [[...point]];
  for (const interaction of branch.interactions) {
    const plane = interaction.plane,
      denominator = dot(interaction.incoming, plane.normal);
    const t = dot(sub(plane.origin, point), plane.normal) / denominator;
    if (!finite(t) || t <= EPS) {
      valid = false;
      break;
    }
    point = add(point, scale(interaction.incoming, t));
    points.push(point);
    const q = sub(point, plane.origin);
    if (
      Math.abs(dot(q, plane.u)) > plane.halfWidth + EPS ||
      Math.abs(dot(q, plane.v)) > plane.halfHeight + EPS
    )
      valid = false;
  }
  if (points.length === 4) {
    const t = dot(sub(detector.origin, point), detector.normal) / dot(branch.direction, detector.normal);
    if (finite(t) && t > EPS) {
      point = add(point, scale(branch.direction, t));
      points.push(point);
      const q = sub(point, detector.origin);
      if (
        Math.abs(dot(q, detector.u)) > detector.width / 2 + EPS ||
        Math.abs(dot(q, detector.v)) > detector.height / 2 + EPS
      )
        valid = false;
    } else valid = false;
  }
  const accepted = !detector.frontOnly || dot(branch.direction, detector.normal) >= 0;
  return {
    detectorObject: detector.object,
    arm: branch.arm,
    points,
    centralRayPassedApertures: valid && accepted,
    direction: branch.direction,
    amplitudeMagnitude: accepted ? 0.5 : 0,
    interfacePhaseRadians: phase(branch.interfacePhase),
  };
}
export function coherentMichelson(scene) {
  validate(scene);
  const source = scene.source,
    inputIrradiance = source.power / (4 * source.halfWidth * source.halfHeight),
    k = TAU / source.wavelengthMm;
  if (!positive(inputIrradiance) || !finite(k))
    throw new Error('Source dimensions, power or wavelength exceed the supported numeric range.');
  const branches = [],
    detectorMetadata = [];
  const nominalSourcePort = scale(source.d, -1),
    nominalSidePort = scale(reflect(source.d, scene.splitter.normal), -1),
    edgeN = scene.edgeSamples ?? 4;
  // Two monitors on the same output would record that power twice. Reject it
  // before any detector frame is calculated rather than suggesting a closure.
  const outputs = new Set();
  const outputAssignments = scene.detectors.map(d => {
    const sourceMatch = Math.abs(dot(d.normal, nominalSourcePort)),
      sideMatch = Math.abs(dot(d.normal, nominalSidePort));
    if (Math.max(sourceMatch, sideMatch) < COS_LIMIT)
      throw new Error(`Detector ${d.object} must face a Michelson output within 1° of normal.`);
    const sourcePort = sourceMatch >= sideMatch;
    if (outputs.has(sourcePort))
      throw new Error(
        `More than one detector is assigned to the ${sourcePort ? 'source' : 'side'} output port. Use one monitor per Michelson output to avoid counting the same output power twice.`,
      );
    outputs.add(sourcePort);
    return sourcePort;
  });
  const detectors = scene.detectors.map((d, detectorIndex) => {
    const sourcePort = outputAssignments[detectorIndex];
    const a = compileBranch(scene, d, 'A', sourcePort, inputIrradiance),
      b = compileBranch(scene, d, 'B', sourcePort, inputIrradiance);
    branches.push(centralPath(scene, d, a), centralPath(scene, d, b));
    const deltaDirection = sub(a.direction, b.direction);
    const centrePhase = phase(
      k * (dot(deltaDirection, sub(d.origin, source.origin)) + a.phaseLength - b.phaseLength) +
        a.interfacePhase -
        b.interfacePhase,
    );
    const ku = k * dot(deltaDirection, d.u),
      kv = k * dot(deltaDirection, d.v),
      crossAmplitude = 2 * Math.sqrt(a.irradiance * b.irradiance);
    detectorMetadata.push({
      object: d.object,
      output: sourcePort ? 'source-port' : 'side-port',
      centreRelativePhaseRadians: centrePhase,
      fringeWavevectorPerMm: [ku, kv],
      maximumIncidenceDegrees: (Math.acos(Math.min(a.incidence, b.incidence, 1)) * 180) / Math.PI,
    });
    const du = d.width / d.pixelsX,
      dv = d.height / d.pixelsY,
      hu = du / 2,
      hv = dv / 2;
    const x = Array.from({length: d.pixelsX}, (_, ix) => -d.width / 2 + (ix + 0.5) * du),
      y = Array.from({length: d.pixelsY}, (_, iy) => -d.height / 2 + (iy + 0.5) * dv);
    const maskA = prepareMask(a.constraints, d.width / 2, d.height / 2, a.irradiance > 0),
      maskB = prepareMask(b.constraints, d.width / 2, d.height / 2, b.irradiance > 0);
    const fullCross = crossAmplitude * sinc(ku * hu) * sinc(kv * hv);
    const coarseCross = crossAmplitude * sinc((ku * hu) / edgeN) * sinc((kv * hv) / edgeN),
      fineN = edgeN * 2;
    const fineCross = crossAmplitude * sinc((ku * hu) / fineN) * sinc((kv * hv) / fineN);
    let power = 0,
      cx = 0,
      cy = 0,
      peak = 0,
      variance = 0,
      edgeDifference = 0;
    const grid = new Array(y.length);
    for (let iy = 0; iy < y.length; iy++) {
      const v = y[iy],
        row = new Array(x.length).fill(0);
      grid[iy] = row;
      const outerA = rowSpan(maskA, v, hu, hv, 1),
        innerA = rowSpan(maskA, v, hu, hv, -1);
      const outerB = rowSpan(maskB, v, hu, hv, 1),
        innerB = rowSpan(maskB, v, hu, hv, -1);
      if (outerA[0] > outerA[1] && outerB[0] > outerB[1]) continue;
      let coarseRows, fineRows;
      const edgeRows = n => {
        const rows = new Array(n * 5),
          sv = dv / n;
        for (let j = 0; j < n; j++) {
          const cv = v - hv + (j + 0.5) * sv,
            sa = rowSpan(maskA, cv, 0, 0, 0),
            sb = rowSpan(maskB, cv, 0, 0, 0),
            offset = j * 5;
          rows[offset] = cv;
          rows[offset + 1] = sa[0];
          rows[offset + 2] = sa[1];
          rows[offset + 3] = sb[0];
          rows[offset + 4] = sb[1];
        }
        return rows;
      };
      const quadrature = (u, n, rows, cross) => {
        const su = du / n;
        let sum = 0;
        for (let j = 0; j < n; j++) {
          const offset = j * 5,
            cv = rows[offset],
            rowPhase = centrePhase + kv * cv;
          const alo = rows[offset + 1],
            ahi = rows[offset + 2],
            blo = rows[offset + 3],
            bhi = rows[offset + 4];
          for (let i = 0; i < n; i++) {
            const cu = u - hu + (i + 0.5) * su,
              hasA = cu >= alo && cu <= ahi,
              hasB = cu >= blo && cu <= bhi;
            sum +=
              (hasA ? a.irradiance : 0) +
              (hasB ? b.irradiance : 0) +
              (hasA && hasB ? cross * Math.cos(rowPhase + ku * cu) : 0);
          }
        }
        return Math.max(0, sum / (n * n));
      };
      const rowPhase = centrePhase + kv * v;
      for (let ix = 0; ix < x.length; ix++) {
        const u = x[ix];
        const ca = u < outerA[0] || u > outerA[1] ? -1 : u >= innerA[0] && u <= innerA[1] ? 1 : 0;
        const cb = u < outerB[0] || u > outerB[1] ? -1 : u >= innerB[0] && u <= innerB[1] ? 1 : 0;
        if (ca === -1 && cb === -1) continue;
        let value;
        if (ca !== 0 && cb !== 0)
          value = Math.max(
            0,
            (ca === 1 ? a.irradiance : 0) +
              (cb === 1 ? b.irradiance : 0) +
              (ca === 1 && cb === 1 ? fullCross * Math.cos(rowPhase + ku * u) : 0),
          );
        else {
          coarseRows ??= edgeRows(edgeN);
          fineRows ??= edgeRows(fineN);
          const coarse = quadrature(u, edgeN, coarseRows, coarseCross);
          value = quadrature(u, fineN, fineRows, fineCross);
          edgeDifference += Math.abs(coarse - value) * du * dv;
        }
        if (!finite(value))
          throw new Error('Coherent detector integration exceeded the supported numeric range.');
        const w = value * du * dv;
        if (w > 0) {
          const next = power + w,
            dx = u - cx,
            dy = v - cy;
          cx += (w * dx) / next;
          cy += (w * dy) / next;
          variance += w * (dx * (u - cx) + dy * (v - cy));
          power = next;
        }
        peak = Math.max(peak, value);
        row[ix] = value;
      }
    }
    return {
      object: d.object,
      name: d.name,
      width: d.width,
      height: d.height,
      x,
      y,
      grid,
      power,
      centroid: power > 0 ? [cx, cy] : [null, null],
      rmsRadius: power > 0 ? Math.sqrt(Math.max(0, variance / power)) : null,
      peakIrradiance: peak,
      displayMaxIrradiance: inputIrradiance,
      irradianceUnit: 'W/mm²',
      edgeQuadraturePowerDifferenceW: edgeDifference,
    };
  });
  return {
    detectors,
    displayMaxIrradiance: inputIrradiance,
    branches,
    metadata: {
      method:
        'Ideal scalar coherent planar Michelson; deterministic phase transport and finite-aperture projection.',
      wavelengthMm: source.wavelengthMm,
      inputPowerW: source.power,
      sourceIrradianceWmm2: inputIrradiance,
      phaseConvention: 'exp(+i k·x); balanced splitter t=1/√2, r=i/√2; ideal mirror amplitude −1.',
      edgeSamples: edgeN * 2,
      detectors: detectorMetadata,
      assumptions: [
        'Monochromatic plane wave with uniform rectangular source aperture and a common polarization.',
        'Ideal zero-thickness lossless 50/50 splitter and ideal flat mirrors in air; no imported coating data.',
        'Scalar power-normalized interference, limited to return beams within 1° of detector normal; no vector polarization prediction.',
        'Geometric aperture clipping; diffraction, finite coherence and material dispersion are excluded.',
        'Output detectors are ideal direction-selective monitors of the returning modes; a source-port monitor does not absorb the outward incident beam.',
        'At most one detector monitors each output port. Front-only detectors accept propagation along detector local +Z; they record zero for the reverse direction.',
        'Pixel phase integrals are analytic away from aperture edges; edge coverage uses finite quadrature. Coarse/fine differences are observed differences, not certified error bounds.',
        'Detector images retain the fixed source irradiance scale across frames.',
      ],
    },
  };
}
