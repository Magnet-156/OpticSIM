// In-process native C++ sequential ray-tracing adapter for Optical Workbench headless.
// Uses headless/native/owb_native.node + optiland-glasses.json to evaluate sequential
// spot merit and full traces directly in Node.js with zero Python IPC overhead.
// Falls back cleanly (returns null) for unsupported surface types, non-paraxial aiming,
// wavefront metrics, or unresolved/non-formula materials so Python handles them identically.
import {readFileSync, existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {getNativeAddon} from './native-addon.mjs';

const SCALE = {MM: 1.0, CM: 10.0, M: 1000.0, IN: 25.4, INCH: 25.4};
const RAD = Math.PI / 180.0;
const NSC_RE = /^\s*(?:MODE\s+NSC\b|TYPE\s+NONSEQCO\b|NSOH\s+)/im;

let glassDb;
let glassDbLoaded = false;

function getGlassDb() {
  if (glassDbLoaded) return glassDb;
  glassDbLoaded = true;
  try {
    const dbPath = fileURLToPath(new URL('./native/optiland-glasses.json', import.meta.url));
    if (existsSync(dbPath)) glassDb = JSON.parse(readFileSync(dbPath, 'utf8'));
    else glassDb = null;
  } catch {
    glassDb = null;
  }
  return glassDb;
}

// Evaluate AGF dispersion formula 1..13 (exact copy of bridge.py::CatalogueGlass._calculate_n).
function evalCustomGlass(data, wavelength) {
  if (data.formula < 1 || data.formula > 13 || !Number.isInteger(data.formula)) return null;
  if (data.thermal && data.thermal.length >= 7 && Math.abs(data.thermal[6] - 20) > 1e-9) return null;
  const w = wavelength;
  if (w < data.min || w > data.max) return null;
  const c = data.coefficients;
  const need = {1: 6, 2: 6, 3: 6, 4: 5, 5: 3, 6: 8, 7: 4, 8: 4, 9: 5, 10: 8, 11: 10, 12: 8, 13: 9}[
    data.formula
  ];
  if (!c || c.length < need) return null;
  const q = w * w;
  const code = data.formula;
  let n2;
  if (code === 1) {
    n2 = c[0] + c[1] * q + c[2] / q + c[3] / q ** 2 + c[4] / q ** 3 + c[5] / q ** 4;
  } else if (code === 2) {
    n2 = 1 + (c[0] * q) / (q - c[1]) + (c[2] * q) / (q - c[3]) + (c[4] * q) / (q - c[5]);
  } else if (code === 3) {
    const L = 1 / (q - 0.028);
    const n = c[0] + c[1] * L + c[2] * L ** 2 + c[3] * q + c[4] * q ** 2 + c[5] * q ** 3;
    return Number.isFinite(n) && n > 0 ? n : null;
  } else if (code === 4) {
    n2 = 1 + c[0] + (c[1] * q) / (q - c[2] ** 2) + c[3] / (q - c[4] ** 2);
  } else if (code === 5) {
    const n = c[0] + c[1] / w + c[2] / w ** 3.5;
    return Number.isFinite(n) && n > 0 ? n : null;
  } else if (code === 6) {
    n2 =
      1 +
      (c[0] * q) / (q - c[1]) +
      (c[2] * q) / (q - c[3]) +
      (c[4] * q) / (q - c[5]) +
      (c[6] * q) / (q - c[7]);
  } else if (code === 7 || code === 8) {
    n2 = c[0] + c[1] / (q - c[2]) - c[3] * q;
  } else if (code === 9) {
    n2 = c[0] + c[1] / (q - c[2]) + (c[3] * q) / (q - c[4]);
  } else if (code === 10) {
    n2 = c[0] + c[1] * q;
    for (let j = 2; j < 8; j++) n2 += c[j] / q ** (j - 1);
  } else if (code === 11) {
    n2 =
      1 +
      (c[0] * q) / (q - c[1]) +
      (c[2] * q) / (q - c[3]) +
      (c[4] * q) / (q - c[5]) +
      (c[6] * q) / (q - c[7]) +
      (c[8] * q) / (q - c[9]);
  } else if (code === 12) {
    n2 = c[0] + c[1] * q + c[6] * q ** 2 + c[7] * q ** 3;
    for (let j = 2; j < 6; j++) n2 += c[j] / q ** (j - 1);
  } else if (code === 13) {
    n2 = c[0] + c[1] * q + c[2] * q ** 2;
    for (let j = 3; j < 9; j++) n2 += c[j] / q ** (j - 2);
  }
  if (!Number.isFinite(n2) || n2 <= 0) return null;
  const n = Math.sqrt(n2);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// Evaluate Optiland refractiveindex.info formula 1..5.
function evalOptilandGlass(rec, w) {
  const c = rec.c;
  const f = rec.f;
  const w2 = w * w;
  if (f === 1) {
    let n2 = 1 + c[0];
    for (let k = 1; k < c.length; k += 2) n2 += (c[k] * w2) / (w2 - c[k + 1] * c[k + 1]);
    return n2 > 0 ? Math.sqrt(n2) : null;
  }
  if (f === 2) {
    let n2 = 1 + c[0];
    for (let k = 1; k < c.length; k += 2) n2 += (c[k] * w2) / (w2 - c[k + 1]);
    return n2 > 0 ? Math.sqrt(n2) : null;
  }
  if (f === 3) {
    let n2 = c[0];
    for (let k = 1; k < c.length; k += 2) n2 += c[k] * w ** c[k + 1];
    return n2 > 0 ? Math.sqrt(n2) : null;
  }
  if (f === 4) {
    let n2 =
      c[0] +
      (c[1] * w ** c[2]) / (w2 - c[3] ** c[4]) +
      (c[5] * w ** c[6]) / (w2 - c[7] ** c[8]);
    for (let k = 9; k < c.length; k += 2) n2 += c[k] * w ** c[k + 1];
    return n2 > 0 ? Math.sqrt(n2) : null;
  }
  if (f === 5) {
    let n = c[0];
    for (let k = 1; k < c.length; k += 2) n += c[k] * w ** c[k + 1];
    return n > 0 ? n : null;
  }
  return null;
}

function usedWavelengths(d) {
  const rows = d.wavelengths ?? [];
  const vals = [];
  for (const w of rows) if ((w.weight ?? 1) > 0) vals.push(w.value);
  const p = d.primary;
  if (Number.isInteger(p) && p >= 0 && p < rows.length) vals.push(rows[p].value);
  return vals.length ? vals : rows.map(w => w.value);
}

const matIndexCache = new Map();

/** Resolve a material name for all design wavelengths.
 * Returns {kind: 'air'|'mirror'|'glass', n: number[], warning?: string}, or null to fall back to Python. */
function resolveMaterialFast(rawName, d, allWls, usedMin, usedMax) {
  const name = String(rawName ?? '').toUpperCase();
  if (name === 'AIR' || name === '') {
    return {kind: 'air', n: allWls.map(() => 1.0)};
  }
  if (name === 'MIRROR') {
    return {kind: 'mirror', n: null};
  }
  const glasses = d.glasses ?? [];
  const custom = glasses.filter(g => String(g.name ?? '').toUpperCase() === name);
  if (custom.length > 1) return null; // ambiguous -> let Python raise exact error
  if (custom.length === 1) {
    const g = custom[0];
    // Evaluate on all used wavelengths (and allWls if in range; zero-weight wls outside range get 1.0 since unused)
    const n = [];
    for (let i = 0; i < allWls.length; i++) {
      const w = allWls[i];
      const isUsed = (d.wavelengths[i].weight ?? 1) > 0 || i === d.primary;
      const val = evalCustomGlass(g, w);
      if (val === null) {
        if (isUsed) return null;
        n.push(1.0);
      } else {
        n.push(val);
      }
    }
    return {kind: 'glass', n};
  }

  const db = getGlassDb();
  if (!db) return null;
  if (!d.catalogs?.length) return null;
  const catalogs = d.catalogs.map(c => c.toLowerCase());
  const cacheKey = `${name}|${catalogs.join(',')}|${allWls.join(',')}|${usedMin}|${usedMax}`;
  if (matIndexCache.has(cacheKey)) return matIndexCache.get(cacheKey);

  let lookupName = name;
  let warning;
  let candidates = db[lookupName];
  if (!candidates && name === 'BK7') {
    lookupName = 'N-BK7';
    candidates = db[lookupName];
    warning =
      'BK7 resolved to the catalogue data of N-BK7: BK7 is accepted as a name for SCHOTT N-BK7, the only alias. Name the glass N-BK7, or import the AGF data of the glass that is meant.';
  }
  if (!candidates) return null;

  let chosen = null;
  for (const cat of catalogs) {
    for (const rec of candidates) {
      if (cat && rec.cat !== cat) continue;
      if (rec.min <= usedMin && rec.max >= usedMax) {
        chosen = rec;
        break;
      }
    }
    if (chosen) break;
  }
  if (!chosen) return null; // out of range or missing -> fall back to Python for exact error

  const n = [];
  for (let i = 0; i < allWls.length; i++) {
    const w = allWls[i];
    const isUsed = (d.wavelengths[i].weight ?? 1) > 0 || i === d.primary;
    const val = evalOptilandGlass(chosen, w);
    if (val === null || !Number.isFinite(val) || val <= 0) {
      if (isUsed) return null;
      n.push(1.0);
    } else {
      n.push(val);
    }
  }
  const resolved = {kind: 'glass', n, warning};
  if (matIndexCache.size > 4096) matIndexCache.clear();
  matIndexCache.set(cacheKey, resolved);
  return resolved;
}

// 3x3 matrix helpers (row-major flat length-9 arrays).
function matMul(A, B) {
  return [
    A[0] * B[0] + A[1] * B[3] + A[2] * B[6],
    A[0] * B[1] + A[1] * B[4] + A[2] * B[7],
    A[0] * B[2] + A[1] * B[5] + A[2] * B[8],
    A[3] * B[0] + A[4] * B[3] + A[5] * B[6],
    A[3] * B[1] + A[4] * B[4] + A[5] * B[7],
    A[3] * B[2] + A[4] * B[5] + A[5] * B[8],
    A[6] * B[0] + A[7] * B[3] + A[8] * B[6],
    A[6] * B[1] + A[7] * B[4] + A[8] * B[7],
    A[6] * B[2] + A[7] * B[5] + A[8] * B[8],
  ];
}

function matVec(A, v) {
  return [
    A[0] * v[0] + A[1] * v[1] + A[2] * v[2],
    A[3] * v[0] + A[4] * v[1] + A[5] * v[2],
    A[6] * v[0] + A[7] * v[1] + A[8] * v[2],
  ];
}

function rotX(deg) {
  const a = deg * RAD,
    c = Math.cos(a),
    s = Math.sin(a);
  return [1, 0, 0, 0, c, -s, 0, s, c];
}
function rotY(deg) {
  const a = deg * RAD,
    c = Math.cos(a),
    s = Math.sin(a);
  return [c, 0, s, 0, 1, 0, -s, 0, c];
}
function rotZ(deg) {
  const a = deg * RAD,
    c = Math.cos(a),
    s = Math.sin(a);
  return [c, -s, 0, s, c, 0, 0, 0, 1];
}

function rotationBreak(params) {
  const rx = rotX(params[2] ?? 0);
  const ry = rotY(params[3] ?? 0);
  const rz = rotZ(params[4] ?? 0);
  return (params[5] ?? 0) === 0 ? matMul(matMul(rx, ry), rz) : matMul(matMul(rz, ry), rx);
}

/** Build the flat SeqSystem object for C++ N-API, or return null to fall back to Python. */
function buildNativeSeqSystem(d) {
  const retained = (d.source?.text ?? '') + '\n' + (d.header ?? []).join('\n');
  if (
    (d.mode ?? 'SEQ') !== 'SEQ' ||
    d.objects?.length ||
    (d.surfaces ?? []).some(s => String(s.type ?? '').toUpperCase() === 'NONSEQCO') ||
    NSC_RE.test(retained)
  ) {
    return null;
  }
  if (d.aiming !== 'paraxial') return null;
  const scale = SCALE[d.units];
  if (!scale) return null;
  if (d.fieldType !== 0 && d.fieldType !== 1) return null;
  const apTypeMap = {EPD: 0, imageFNO: 1, objectNA: 2};
  const sysApType = apTypeMap[d.aperture?.type];
  if (sysApType === undefined) return null;

  const allWls = (d.wavelengths ?? []).map(w => w.value);
  if (!allWls.length) return null;
  const used = usedWavelengths(d);
  const usedMin = Math.min(...used);
  const usedMax = Math.max(...used);

  const warnings = [];
  const addWarn = msg => {
    if (msg && !warnings.includes(msg)) warnings.push(msg);
  };

  let R = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  let pos = [0, 0, 0];
  let currentN = allWls.map(() => 1.0);
  let stopIndex = 1;
  let mirrorCount = 0;
  let centered = true;
  const surfaces = [];

  for (let original = 0; original < d.surfaces.length; original++) {
    const s = d.surfaces[original];
    const thick = s.thickness === 'Infinity' ? Infinity : s.thickness * scale;
    if (original === 0) {
      const mat = resolveMaterialFast(s.material, d, allWls, usedMin, usedMax);
      if (!mat || mat.kind === 'mirror') return null;
      addWarn(mat.warning);
      currentN = mat.n;
      surfaces.push({
        originalIndex: 0,
        type: 0,
        radius: Infinity,
        conic: 0,
        thickness: thick,
        semiDiameter: (s.semiDiameter ?? 0) * scale,
        isStop: false,
        isMirror: false,
        material: s.material ?? '',
        origin: [0, 0, -thick],
        R: [1, 0, 0, 0, 1, 0, 0, 0, 1],
        apType: 0,
        apP0: 0,
        apP1: 0,
        tol: 1e-10,
        maxIter: 100,
        nPost: currentN,
      });
      continue;
    }
    if (s.type === 'COORDBRK') {
      const p = s.params ?? [];
      if (p.slice(0, 5).some(v => v)) centered = false;
      const rb = rotationBreak(p);
      const v = [(p[0] ?? 0) * scale, (p[1] ?? 0) * scale, 0];
      const dv = matVec(R, (p[5] ?? 0) === 0 ? v : matVec(rb, v));
      pos = [pos[0] + dv[0], pos[1] + dv[1], pos[2] + dv[2]];
      R = matMul(R, rb);
      const dz = matVec(R, [0, 0, thick]);
      pos = [pos[0] + dz[0], pos[1] + dz[1], pos[2] + dz[2]];
      continue;
    }

    const isImage = original === d.surfaces.length - 1;
    let isMirror = false;
    let nPost;
    if (isImage) {
      nPost = currentN;
    } else {
      const mat = resolveMaterialFast(s.material, d, allWls, usedMin, usedMax);
      if (!mat) return null;
      addWarn(mat.warning);
      if (mat.kind === 'mirror') {
        isMirror = true;
        mirrorCount++;
        nPost = currentN;
      } else {
        nPost = mat.n;
      }
    }

    let stCode;
    let coeffs = [];
    let tol = 1e-10;
    let rmax = 1,
      zs = 0,
      za = 0,
      zc = 0,
      theta = 0;
    let Rs = R;
    let ps = pos;

    if (s.type === 'STANDARD') {
      stCode = 0;
    } else if (s.type === 'EVENASPH') {
      stCode = 1;
      const params = s.params ?? [];
      if (params.length > 16) return null;
      coeffs = params.map((c, j) => c * scale ** (1 - 2 * (j + 1)));
    } else if (s.type === 'ODDASPHE') {
      stCode = 2;
      const params = s.params ?? [];
      if (params.length > 16) return null;
      coeffs = params.map((c, j) => c * scale ** (1 - (j + 1)));
    } else if (s.type === 'IRREGULA') {
      const p = s.params ?? [];
      if (!(s.semiDiameter > 0)) return null;
      if (p.slice(0, 4).some(v => v)) {
        const dv = matVec(R, [(p[0] ?? 0) * scale, (p[1] ?? 0) * scale, 0]);
        ps = [pos[0] + dv[0], pos[1] + dv[1], pos[2] + dv[2]];
        Rs = matMul(R, rotationBreak([0, 0, p[2] ?? 0, p[3] ?? 0, 0, 0]));
      }
      if ((p[4] ?? 0) !== 0 || (p[5] ?? 0) !== 0 || (p[6] ?? 0) !== 0) {
        stCode = 3;
        tol = 1e-12;
        rmax = s.semiDiameter * scale;
        zs = (p[4] ?? 0) * scale;
        za = (p[5] ?? 0) * scale;
        zc = (p[6] ?? 0) * scale;
        theta = p[7] ?? 0;
      } else {
        stCode = 0;
      }
    } else {
      return null; // TOROIDAL, BICONICX, PARAXIAL -> fallback to Python
    }

    const a = s.aperture ?? {type: 'none'};
    let apType = 0,
      apP0 = 0,
      apP1 = 0;
    if (a.type === 'circular') {
      apType = 1;
      apP0 = (a.min ?? 0) * scale;
      apP1 = (a.max ?? 0) * scale;
    } else if (a.type === 'rectangular') {
      apType = 2;
      apP0 = (a.x ?? 0) * scale;
      apP1 = (a.y ?? 0) * scale;
    } else if (a.type === 'elliptical') {
      apType = 3;
      apP0 = (a.x ?? 0) * scale;
      apP1 = (a.y ?? 0) * scale;
    }

    const engIndex = surfaces.length;
    if (s.stop) stopIndex = engIndex;

    surfaces.push({
      originalIndex: original,
      type: stCode,
      radius: s.radius ? s.radius * scale : Infinity,
      conic: s.conic ?? 0,
      thickness: thick,
      semiDiameter: (s.semiDiameter ?? 0) * scale,
      isStop: Boolean(s.stop),
      isMirror,
      material: s.material ?? '',
      origin: ps,
      R: Rs,
      apType,
      apP0,
      apP1,
      tol,
      maxIter: 100,
      nPost,
      coeffs,
      rmax,
      zs,
      za,
      zc,
      theta,
    });

    if (!isMirror && !isImage) currentN = nPost;
    const dz = matVec(R, [0, 0, thick]);
    pos = [pos[0] + dz[0], pos[1] + dz[1], pos[2] + dz[2]];
  }

  const fields = (d.fields ?? []).map(f => ({
    x: f.x * (d.fieldType === 0 ? 1 : scale),
    y: f.y * (d.fieldType === 0 ? 1 : scale),
    weight: f.weight ?? 1,
  }));
  const maxField = Math.max(...fields.map(f => Math.hypot(f.x, f.y)), 0) || 1;
  const sysApValue = d.aperture.type === 'EPD' ? d.aperture.value * scale : d.aperture.value;

  return {
    sys: {
      surfaces,
      fields,
      wavelengths: d.wavelengths.map(w => ({value: w.value, weight: w.weight})),
      primaryWl: d.primary ?? 0,
      fieldType: d.fieldType,
      sysApType,
      sysApValue,
      centered,
      stopIndex,
      mirrorCount,
      maxField,
      unitScale: scale,
    },
    warnings,
  };
}

function prepareNativeSequential(payload) {
  const addon = getNativeAddon();
  if (!addon?.seqMerit || !addon?.seqTraceFull) return null;
  const action = payload.action;
  if (action !== 'merit' && action !== 'trace') return null;
  const options = payload.options ?? {};
  if (action === 'merit' && (options.metric ?? 'rms') !== 'rms') return null;

  const built = buildNativeSeqSystem(payload.design);
  if (!built) return null;
  const {sys, warnings} = built;

  if (action === 'merit') {
    const rings = Number(options.rings ?? 8);
    if (!Number.isInteger(rings) || rings < 2 || rings > 100) return null;
    const fields = options.fields ?? [0];
    if (!Array.isArray(fields) || !fields.length) return null;
    const sampling = options.pupilSampling ?? 'hexapolar';
    const arms = Number(options.arms ?? 12);
    if (sampling !== 'hexapolar' && sampling !== 'gaussian') return null;
    if (!Number.isInteger(arms) || arms < 4 || arms > 64) return null;
    const residuals = Boolean(options.residuals);
    const gaussian = sampling === 'gaussian';
    return {addon, action, sys, warnings, fields, rings, sampling, arms, residuals, gaussian};
  }

  const field = Number(options.field ?? 0);
  const rings = Number(options.rings ?? 8);
  if (!Number.isInteger(rings) || rings < 2 || rings > 100) return null;
  return {addon, action, sys, warnings, field, rings};
}

function formatMeritResult(prep, raw) {
  return {
    fields: raw.fields,
    rings: prep.rings,
    pupil: {
      sampling: prep.sampling,
      ...(prep.gaussian
        ? {radialNodes: prep.rings, arms: prep.arms, raysPerWavelength: prep.rings * prep.arms}
        : {raysPerWavelength: 1 + 3 * prep.rings * (prep.rings + 1)}),
    },
    elapsedMs: raw.elapsedMs,
    engine: 'Optiland 0.6.2 · NumPy float64 · native Python',
    scope: 'Spot metrics only; validation rays identical to a full trace are traced and checked.',
    warnings: prep.warnings,
  };
}

function formatTraceFullResult(prep, raw) {
  return {
    spots: raw.spots,
    paths: raw.paths,
    surfaces: raw.surfaces,
    metrics: raw.metrics,
    fans: raw.fans,
    encircled: raw.encircled,
    elapsedMs: raw.elapsedMs,
    engine: 'Optiland 0.6.2 · NumPy float64 · native Python',
    executionEngine: 'native-python-reference',
    field: raw.field,
    rings: raw.rings,
    warnings: prep.warnings,
  };
}

/** Try executing a sequential `merit` or `trace` request natively in C++ (synchronous).
 * Returns the exact result object, or null if Python fallback is needed.
 * Throws Error on physics rejection (same messages/codes as Python). */
export function tryNativeSequential(payload) {
  const prep = prepareNativeSequential(payload);
  if (!prep) return null;
  if (prep.action === 'merit') {
    const raw = prep.addon.seqMerit(
      prep.sys,
      prep.fields,
      prep.rings,
      prep.gaussian,
      prep.arms,
      prep.residuals,
    );
    return formatMeritResult(prep, raw);
  }
  const raw = prep.addon.seqTraceFull(prep.sys, prep.field, prep.rings);
  return formatTraceFullResult(prep, raw);
}

/** Execute a sequential `merit` or `trace` request asynchronously on a libuv worker thread
 * with optional cancellation handle (created via addon.seqCreateCancel()).
 * Returns null synchronously if Python fallback is needed; otherwise returns {promise, cancel}. */
export function startNativeSequentialAsync(payload) {
  const prep = prepareNativeSequential(payload);
  if (!prep || !prep.addon.seqMeritAsync || !prep.addon.seqTraceFullAsync) return null;
  const token = prep.addon.seqCreateCancel ? prep.addon.seqCreateCancel() : undefined;
  const cancel = () => {
    if (token && prep.addon.seqCancel) prep.addon.seqCancel(token);
  };
  const rawPromise =
    prep.action === 'merit'
      ? prep.addon.seqMeritAsync(
          prep.sys,
          prep.fields,
          prep.rings,
          prep.gaussian,
          prep.arms,
          prep.residuals,
          token,
        )
      : prep.addon.seqTraceFullAsync(prep.sys, prep.field, prep.rings, token);
  const promise = rawPromise.then(raw =>
    prep.action === 'merit' ? formatMeritResult(prep, raw) : formatTraceFullResult(prep, raw),
  );
  return {promise, cancel};
}

const AXIS_INDEX = {x: 0, y: 1, z: 2};
const isAirMaterial = m => ['', 'AIR'].includes(String(m ?? '').toUpperCase());
const isMirrorMaterial = m => String(m ?? '').toUpperCase() === 'MIRROR';

export function computeLiveBounds(elements, rays, axes) {
  const h = AXIS_INDEX[axes[0]] ?? 2;
  const v = AXIS_INDEX[axes[1]] ?? 1;
  let uMin = Infinity,
    uMax = -Infinity,
    vMin = Infinity,
    vMax = -Infinity;
  for (let ei = 0; ei < elements.length; ei++) {
    const polys = elements[ei].polylines;
    for (let pi = 0; pi < polys.length; pi++) {
      const poly = polys[pi];
      for (let k = 0; k < poly.length; k++) {
        const pt = poly[k];
        const u = pt[h];
        const w = pt[v];
        if (Number.isFinite(u) && Number.isFinite(w)) {
          if (u < uMin) uMin = u;
          if (u > uMax) uMax = u;
          if (w < vMin) vMin = w;
          if (w > vMax) vMax = w;
        }
      }
    }
  }
  const rc = rays?.coords;
  if (rc && rc.length >= 3) {
    for (let i = 0; i < rc.length; i += 3) {
      const u = rc[i + h];
      const w = rc[i + v];
      if (Number.isFinite(u) && Number.isFinite(w)) {
        if (u < uMin) uMin = u;
        if (u > uMax) uMax = u;
        if (w < vMin) vMin = w;
        if (w > vMax) vMax = w;
      }
    }
  }
  if (!Number.isFinite(uMin) || !Number.isFinite(vMin)) return [-10, 10, -10, 10];
  const uPad = Math.max(0.04 * (uMax - uMin), 0.5);
  const vPad = Math.max(0.04 * (vMax - vMin), 0.5);
  return [uMin - uPad, uMax + uPad, vMin - vPad, vMax + vPad];
}

function buildSeqElements(design, surfaces) {
  const elements = [];
  const surfId = idx => design.surfaces[surfaces[idx].surface]?.id ?? String(surfaces[idx].surface);
  for (let i = 0; i < surfaces.length; i++) {
    const s = surfaces[i];
    const isLast = i === surfaces.length - 1;
    if (isLast) {
      const id = surfId(i);
      elements.push({
        id,
        kind: 'image',
        label: 'image',
        draggable: true,
        position: s.vertex,
        polylines: [s.points],
        stop: Boolean(s.stop),
        material: s.material ?? '',
        surfaceIds: [id],
      });
      continue;
    }
    if (isMirrorMaterial(s.material)) {
      const id = surfId(i);
      elements.push({
        id,
        kind: 'mirror',
        label: id,
        draggable: true,
        position: s.vertex,
        polylines: [s.points],
        stop: Boolean(s.stop),
        material: s.material,
        surfaceIds: [id],
      });
      continue;
    }
    if (!isAirMaterial(s.material) && i + 1 < surfaces.length) {
      let j = i;
      while (j < surfaces.length - 1 && !isAirMaterial(surfaces[j].material) && !isMirrorMaterial(surfaces[j].material)) {
        j++;
      }
      const polylines = [];
      const surfaceIds = [];
      const materials = [];
      let hasStop = false;
      for (let k = i; k <= j; k++) {
        surfaceIds.push(surfId(k));
        if (surfaces[k].stop) hasStop = true;
        if (k < j) {
          if (!isAirMaterial(surfaces[k].material)) materials.push(surfaces[k].material);
          const front = surfaces[k].points;
          const back = surfaces[k + 1].points;
          if (front?.length && back?.length) {
            const closed = new Array(front.length + back.length + 1);
            for (let p = 0; p < front.length; p++) closed[p] = front[p];
            for (let p = 0; p < back.length; p++) closed[front.length + p] = back[back.length - 1 - p];
            closed[front.length + back.length] = front[0];
            polylines.push(closed);
          }
        }
      }
      const id = surfaceIds[0];
      elements.push({
        id,
        kind: 'lens',
        label: surfaceIds.length > 1 ? `${surfaceIds[0]}–${surfaceIds[surfaceIds.length - 1]}` : id,
        draggable: true,
        position: s.vertex,
        polylines,
        stop: hasStop,
        material: materials.join(' / '),
        surfaceIds,
      });
      i = j;
      continue;
    }
    const id = surfId(i);
    elements.push({
      id,
      kind: s.stop ? 'stop' : 'other',
      label: id,
      draggable: true,
      position: s.vertex,
      polylines: [s.points],
      stop: Boolean(s.stop),
      material: s.material ?? 'AIR',
      surfaceIds: [id],
    });
  }
  return elements;
}

/** Pack a sequential full trace result (native C++ or Python fallback) into the liveFrame contract. */
export function packSeqLiveFrame(design, rawTrace, options, preparation, ms) {
  const axes = options.axes ?? ['z', 'y'];
  const wantRays = options.rays !== false;
  const wantSpots = options.wantSpots !== false;
  const maxPathRays = Math.max(0, options.maxPathRays ?? 120);
  const seqField = rawTrace.field ?? options.seqField ?? 0;

  const elements = buildSeqElements(design, rawTrace.surfaces ?? []);

  // Pack rays into flat Float32Array / Uint32Array buffers.
  let rays;
  if (!wantRays || maxPathRays <= 0 || !rawTrace.paths?.length) {
    rays = {
      count: 0,
      coords: new Float32Array(0),
      offsets: new Uint32Array([0]),
      wavelengths: new Float32Array(0),
    };
  } else {
    const validPaths = [];
    let totalVerts = 0;
    const srcPaths = rawTrace.paths;
    for (let i = 0; i < srcPaths.length; i++) {
      const p = srcPaths[i];
      const pts = p.points ?? [];
      let len = 0;
      while (len < pts.length) {
        const pt = pts[len];
        if (!pt || pt[0] == null || pt[1] == null || pt[2] == null) break;
        if (!Number.isFinite(pt[0]) || !Number.isFinite(pt[1]) || !Number.isFinite(pt[2])) break;
        len++;
      }
      if (len >= 2) validPaths.push({wavelength: p.wavelength, pts, len});
    }
    const total = validPaths.length;
    const take = Math.min(total, maxPathRays);
    const chosen = new Array(take);
    for (let i = 0; i < take; i++) {
      const idx = take === total ? i : Math.floor((i * total) / take);
      chosen[i] = validPaths[idx];
      totalVerts += chosen[i].len;
    }
    const coords = new Float32Array(totalVerts * 3);
    const offsets = new Uint32Array(take + 1);
    const wavelengths = new Float32Array(take);
    let vOff = 0;
    offsets[0] = 0;
    for (let i = 0; i < take; i++) {
      const row = chosen[i];
      wavelengths[i] = row.wavelength;
      const pts = row.pts;
      for (let k = 0; k < row.len; k++) {
        const pt = pts[k];
        const base = vOff * 3;
        coords[base] = pt[0];
        coords[base + 1] = pt[1];
        coords[base + 2] = pt[2];
        vOff++;
      }
      offsets[i + 1] = vOff;
    }
    rays = {count: take, coords, offsets, wavelengths};
  }

  const m = rawTrace.metrics ?? {};
  const metrics = {
    rms: m.rms ?? null,
    geometricRadius: m.geometricRadius ?? null,
    centroid: m.centroid ?? [null, null],
    efl: m.efl ?? null,
    bfl: m.bfl ?? null,
    fno: m.fno ?? null,
    launched: m.launched ?? 0,
    lost: m.lost ?? 0,
    encircled80: m.encircled80 ?? null,
  };

  let spots;
  if (wantSpots) {
    const srcSpots = rawTrace.spots ?? [];
    const nw = srcSpots.length;
    let totalPts = 0;
    for (let w = 0; w < nw; w++) {
      const pts = srcSpots[w].points ?? [];
      for (let k = 0; k < pts.length; k++) {
        const pt = pts[k];
        if (pt && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) totalPts++;
      }
    }
    const coords = new Float32Array(totalPts * 2);
    const offsets = new Uint32Array(nw + 1);
    const wavelengths = new Float32Array(nw);
    let pOff = 0;
    offsets[0] = 0;
    for (let w = 0; w < nw; w++) {
      wavelengths[w] = srcSpots[w].wavelength;
      const pts = srcSpots[w].points ?? [];
      for (let k = 0; k < pts.length; k++) {
        const pt = pts[k];
        if (pt && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
          coords[pOff * 2] = pt[0];
          coords[pOff * 2 + 1] = pt[1];
          pOff++;
        }
      }
      offsets[w + 1] = pOff;
    }
    spots = {
      count: pOff,
      field: seqField,
      coords,
      offsets,
      wavelengths,
      rms: metrics.rms,
      geometricRadius: metrics.geometricRadius,
      centroid: metrics.centroid,
    };
  }

  const bounds = computeLiveBounds(elements, rays, axes);
  return {
    mode: 'SEQ',
    ms,
    preparation,
    bounds,
    elements,
    rays,
    metrics,
    ...(spots ? {spots} : {}),
    warnings: rawTrace.warnings ?? [],
  };
}

/** Fast synchronous native C++ liveFrame for sequential designs. Returns null if Python fallback is needed. */
export function tryNativeSequentialLive(design, options) {
  const started = performance.now();
  const fieldCount = design.fields?.length ?? 1;
  const field = Math.max(0, Math.min(fieldCount - 1, Math.trunc(options.seqField ?? 0)));
  const rings = options.seqRings ?? 6;
  const raw = tryNativeSequential({action: 'trace', design, options: {field, rings}});
  if (!raw) return null;
  return packSeqLiveFrame(design, raw, {...options, seqField: field}, 'native-seq', performance.now() - started);
}
