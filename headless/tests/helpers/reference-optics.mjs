// Independent reference optics for tests. Nothing here imports Optiland, the
// Python adapters or the compiled engine: rays are traced exactly through
// rotationally symmetric conic surfaces with vector Snell's law/reflection.

/** Schott N-BK7 Sellmeier coefficients (Schott optical glass data sheet). */
export const NBK7 = {B: [1.03961212, 0.231792344, 1.01046945], C: [0.00600069867, 0.0200179144, 103.560653]};
export function sellmeier({B, C}, wavelengthUm) {
  const l2 = wavelengthUm * wavelengthUm;
  return Math.sqrt(1 + B.reduce((sum, b, i) => sum + (b * l2) / (l2 - C[i]), 0));
}

/** Optiland-style hexapolar pupil: centre + ring k (1..n) at radius k/n with 6k points from angle 0. */
export function hexapolar(rings) {
  const points = [[0, 0]];
  for (let k = 1; k <= rings; k++)
    for (let j = 0; j < 6 * k; j++) {
      const theta = (2 * Math.PI * j) / (6 * k);
      points.push([(k / rings) * Math.cos(theta), (k / rings) * Math.sin(theta)]);
    }
  return points;
}

/** Area-weighted polar pupil (midpoint rule in rho^2): an unbiased uniform-pupil average. */
export function areaWeightedPupil(rings, arms) {
  const points = [];
  for (let k = 0; k < rings; k++) {
    const rho = Math.sqrt((k + 0.5) / rings);
    for (let j = 0; j < arms; j++) {
      const theta = (2 * Math.PI * (j + 0.5)) / arms;
      points.push([rho * Math.cos(theta), rho * Math.sin(theta), 1 / (rings * arms)]);
    }
  }
  return points;
}

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = a => {
  const n = Math.hypot(...a);
  return a.map(v => v / n);
};

/** Intersect p + t d with the conic c(x^2+y^2) + c(1+k) w^2 - 2w = 0, w = z - z0,
 * or with a plane {point, normal}. A conic vertex may be decentred to (dx, dy, z0). */
function intersect(p, d, s) {
  if (s.normal)
    return (
      dot(
        s.normal,
        s.point.map((v, i) => v - p[i]),
      ) / dot(s.normal, d)
    );
  return intersectConic(local(p, s), d, s);
}
const local = (p, s) => (s.decenter ? [p[0] - s.decenter[0], p[1] - s.decenter[1], p[2]] : p);
function intersectConic(p, d, {z0, c, k}) {
  const w = p[2] - z0;
  if (c === 0) return -w / d[2];
  const A = c * (d[0] * d[0] + d[1] * d[1] + (1 + k) * d[2] * d[2]);
  const B = 2 * c * (p[0] * d[0] + p[1] * d[1] + (1 + k) * w * d[2]) - 2 * d[2];
  const C = c * (p[0] * p[0] + p[1] * p[1] + (1 + k) * w * w) - 2 * w;
  const disc = B * B - 4 * A * C;
  if (disc < 0) return NaN;
  return (-2 * C) / (B + Math.sign(B || 1) * Math.sqrt(disc));
}

function normal(point, s) {
  if (s.normal) return unit(s.normal);
  const q = local(point, s),
    {z0, c, k} = s;
  if (c === 0) return [0, 0, 1];
  return unit([c * q[0], c * q[1], c * (1 + k) * (q[2] - z0) - 1]);
}

/** Trace one ray through surfaces to the plane z = zImage. A surface is a
 * conic {z0, c, k, decenter?: [dx, dy]} or a plane {point, normal}, with n
 * (index after) or mirror. */
export function traceRay(origin, direction, surfaces, zImage, n0 = 1) {
  let p = origin,
    d = unit(direction),
    n1 = n0;
  for (const s of surfaces) {
    const t = intersect(p, d, s);
    if (!Number.isFinite(t)) return null;
    p = [p[0] + t * d[0], p[1] + t * d[1], p[2] + t * d[2]];
    let N = normal(p, s);
    if (dot(N, d) > 0) N = N.map(v => -v);
    const cosi = -dot(N, d);
    if (s.mirror) d = d.map((v, i) => v + 2 * cosi * N[i]);
    else {
      const eta = n1 / s.n,
        sin2t = eta * eta * (1 - cosi * cosi);
      if (sin2t > 1) return null;
      d = d.map((v, i) => eta * v + (eta * cosi - Math.sqrt(1 - sin2t)) * N[i]);
      n1 = s.n;
    }
  }
  const t = (zImage - p[2]) / d[2];
  return [p[0] + t * d[0], p[1] + t * d[1]];
}

/** Weighted RMS radius about the weighted centroid. rows: [[x, y, w], ...]. */
export function rmsAboutCentroid(rows) {
  const W = rows.reduce((s, r) => s + r[2], 0);
  const cx = rows.reduce((s, r) => s + r[2] * r[0], 0) / W,
    cy = rows.reduce((s, r) => s + r[2] * r[1], 0) / W;
  return Math.sqrt(rows.reduce((s, r) => s + r[2] * ((r[0] - cx) ** 2 + (r[1] - cy) ** 2), 0) / W);
}

/** On-axis collimated beam of radius `pupilRadius` (entrance pupil at z = zPupil). */
export function onAxisSpot({surfaces, zImage, pupilRadius, pupil, zStart = -10}) {
  return pupil
    .map(([px, py, w = 1]) => {
      const hit = traceRay([px * pupilRadius, py * pupilRadius, zStart], [0, 0, 1], surfaces, zImage);
      return hit ? [hit[0], hit[1], w] : null;
    })
    .filter(Boolean);
}

/** Rotation about x by `degrees` applied to the local z axis (scipy rotvec convention). */
export const tiltedNormalX = degrees => [
  0,
  -Math.sin((degrees * Math.PI) / 180),
  Math.cos((degrees * Math.PI) / 180),
];

/** Lateral displacement of a ray parallel to the normal-incidence axis by a
 * plate of thickness t and index n tilted by theta: t sin(theta) (1 - cos(theta) / sqrt(n^2 - sin^2(theta))). */
export function plateDisplacement(t, n, degrees) {
  const a = (degrees * Math.PI) / 180;
  return t * Math.sin(a) * (1 - Math.cos(a) / Math.sqrt(n * n - Math.sin(a) ** 2));
}

/** Gauss-Legendre nodes in u = rho^2 times equally spaced azimuths (an
 * independent implementation: Newton iteration on Legendre polynomials).
 * Returns [[px, py, weight], ...] with weights summing to one. */
export function gaussPupil(radial, arms) {
  const nodes = [];
  for (let i = 1; i <= radial; i++) {
    let x = Math.cos((Math.PI * (i - 0.25)) / (radial + 0.5)),
      dp = 0;
    for (let iter = 0; iter < 100; iter++) {
      let p0 = 1,
        p1 = x;
      for (let k = 2; k <= radial; k++) [p0, p1] = [p1, ((2 * k - 1) * x * p1 - (k - 1) * p0) / k];
      dp = (radial * (x * p1 - p0)) / (x * x - 1);
      const dx = p1 / dp;
      x -= dx;
      if (Math.abs(dx) < 1e-16) break;
    }
    nodes.push([x, 2 / ((1 - x * x) * dp * dp)]);
  }
  const points = [];
  for (const [x, w] of nodes) {
    const rho = Math.sqrt((x + 1) / 2);
    for (let j = 0; j < arms; j++) {
      const theta = (2 * Math.PI * (j + 0.5)) / arms;
      points.push([rho * Math.cos(theta), rho * Math.sin(theta), w / 2 / arms]);
    }
  }
  return points;
}

/** Trace one ray exactly, accumulating optical path n*t, to just after the
 * last surface: {p, d, opl, n} (n is the index magnitude there). */
export function traceOpl(origin, direction, surfaces, n0 = 1) {
  let p = origin,
    d = unit(direction),
    n1 = n0,
    opl = 0;
  for (const s of surfaces) {
    const t = intersect(p, d, s);
    if (!Number.isFinite(t)) return null;
    p = [p[0] + t * d[0], p[1] + t * d[1], p[2] + t * d[2]];
    opl += n1 * t;
    let N = normal(p, s);
    if (dot(N, d) > 0) N = N.map(v => -v);
    const cosi = -dot(N, d);
    if (s.mirror) d = d.map((v, i) => v + 2 * cosi * N[i]);
    else {
      const eta = n1 / s.n,
        sin2t = eta * eta * (1 - cosi * cosi);
      if (sin2t > 1) return null;
      d = d.map((v, i) => eta * v + (eta * cosi - Math.sqrt(1 - sin2t)) * N[i]);
      n1 = s.n;
    }
  }
  return {p, d, opl, n: n1};
}

/** On-axis collimated wavefront (entrance pupil of radius `pupilRadius` at
 * z = 0) referenced to the sphere centred on the axial image point
 * (0, 0, zImage) through the exit-pupil centre (0, 0, zExitPupil). Returns
 * per-ray OPD in waves (chief minus ray, as Optiland) with the pupil weights,
 * and the RMS after removing piston and after removing piston and tilt. */
export function onAxisWavefront({
  surfaces,
  zImage,
  zExitPupil,
  pupilRadius,
  wavelengthUm,
  pupil,
  zStart = -10,
}) {
  const C = [0, 0, zImage],
    R = Math.abs(zImage - zExitPupil);
  const toSphere = ray => {
    const o = ray.p.map((v, i) => v - C[i]),
      b = dot(o, ray.d),
      c = dot(o, o) - R * R;
    const roots = [-b - Math.sqrt(b * b - c), -b + Math.sqrt(b * b - c)];
    const s = Math.abs(roots[0]) < Math.abs(roots[1]) ? roots[0] : roots[1];
    return {opl: ray.opl + ray.n * s, at: ray.p.map((v, i) => v + s * ray.d[i])};
  };
  const chief = toSphere(traceOpl([0, 0, zStart], [0, 0, 1], surfaces));
  const rows = pupil.map(([px, py, w]) => {
    const ray = traceOpl([px * pupilRadius, py * pupilRadius, zStart], [0, 0, 1], surfaces);
    const hit = toSphere(ray);
    return {w, x: hit.at[0], y: hit.at[1], opd: (chief.opl - hit.opl) / (wavelengthUm * 1e-3)};
  });
  const W = rows.reduce((s, r) => s + r.w, 0),
    mean = rows.reduce((s, r) => s + r.w * r.opd, 0) / W;
  const rms = Math.sqrt(rows.reduce((s, r) => s + r.w * (r.opd - mean) ** 2, 0) / W);
  // Weighted least-squares plane a + b x + c y (normal equations, 3x3).
  const S = [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ],
    v = [0, 0, 0];
  for (const r of rows) {
    const f = [1, r.x, r.y];
    for (let i = 0; i < 3; i++) {
      v[i] += r.w * f[i] * r.opd;
      for (let j = 0; j < 3; j++) S[i][j] += r.w * f[i] * f[j];
    }
  }
  const det3 = m =>
    m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) -
    m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) +
    m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  const D = det3(S),
    coef = [0, 1, 2].map(k => det3(S.map((row, i) => row.map((x, j) => (j === k ? v[i] : x)))) / D);
  const residual = rows.map(r => r.opd - coef[0] - coef[1] * r.x - coef[2] * r.y);
  const rmsTilt = Math.sqrt(rows.reduce((s, r, i) => s + r.w * residual[i] ** 2, 0) / W);
  const re = rows.reduce((s, r, i) => s + r.w * Math.cos(2 * Math.PI * residual[i]), 0) / W,
    im = rows.reduce((s, r, i) => s + r.w * Math.sin(2 * Math.PI * residual[i]), 0) / W;
  return {rows, rms, rmsTiltRemoved: rmsTilt, strehl: re * re + im * im};
}
