// Damped least squares (bounded Levenberg-Marquardt) on ray residuals, with
// its Cholesky solver. optimizeSingle (optimize.mjs) supplies the evaluation
// callbacks and the budget.
import {Stop} from './optimize.mjs';

/** Solve the symmetric positive definite system M x = b (Cholesky); null if not SPD. */
function choleskySolve(M, b) {
  const n = b.length,
    L = Array.from({length: n}, () => new Float64Array(n));
  for (let i = 0; i < n; i++)
    for (let j = 0; j <= i; j++) {
      let sum = M[i][j];
      for (let k = 0; k < j; k++) sum -= L[i][k] * L[j][k];
      if (i === j) {
        if (!(sum > 0)) return null;
        L[i][i] = Math.sqrt(sum);
      } else L[i][j] = sum / L[j][j];
    }
  const y = new Float64Array(n),
    x = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let sum = b[i];
    for (let k = 0; k < i; k++) sum -= L[i][k] * y[k];
    y[i] = sum / L[i][i];
  }
  for (let i = n - 1; i >= 0; i--) {
    let sum = y[i];
    for (let k = i + 1; k < n; k++) sum -= L[k][i] * x[k];
    x[i] = sum / L[i][i];
  }
  return x;
}

/** Bounded Levenberg-Marquardt on F(u) = 1/2 |r(u)|^2 in normalised variables
 * u_i = (x_i - min_i) / range_i. The residual vector r holds sqrt(weight) x
 * (ray position - field centroid) for every launched ray, so |r| equals the
 * objective value (weighted quadratic-mean RMS).
 * - Jacobian: forward differences of fdStep x range per variable (backward at
 *   the upper bound, or when the forward probe is infeasible); a probe must be
 *   feasible and keep the same lost-ray population, otherwise the variable is
 *   held for that iteration.
 * - Step: (A + lambda diag(A)) h = -g on the free set, A = J^T J, g = J^T r;
 *   variables at a bound whose gradient points outward are held; the step is
 *   projected onto the bounds.
 * - Acceptance: a trial must be feasible (same throughput, constraint and
 *   validity rules as every other evaluation) and better than the current
 *   point. lambda follows Nielsen's gain-ratio rule.
 */
export async function dampedLeastSquares({
  variables,
  fdStep,
  tolerance,
  improvementTolerance,
  evaluateValues,
  evaluateMany,
  accept,
  stalled,
  lm,
  current,
}) {
  const n = variables.length,
    span = variables.map(v => v.max - v.min);
  const clampX = (i, value) => Math.max(variables[i].min, Math.min(variables[i].max, value));
  let lambda = lm.damping,
    nu = 2;
  for (let iteration = 1; ; iteration++) {
    const [x, point] = current();
    const r = point.residuals,
      m = r.length;
    const u = x.map((v, i) => (v - variables[i].min) / span[i]);
    // Jacobian probes are independent: all preferred-side probes form one
    // batch, then the other side is tried for the variables that failed.
    const J = Array.from({length: n}, () => null),
      held = new Array(n).fill(false);
    const signs = u.map(ui => (ui + fdStep <= 1 ? [1, -1] : [-1, 1]));
    for (const round of [0, 1]) {
      const probes = [];
      for (let i = 0; i < n; i++) {
        if (J[i]) continue;
        const values = [...x];
        values[i] = clampX(i, x[i] + signs[i][round] * fdStep * span[i]);
        const du = (values[i] - x[i]) / span[i];
        if (du !== 0) probes.push({i, values, du});
      }
      const {results, stop} = await evaluateMany(
        probes.map(p => p.values),
        'jacobian',
      );
      probes.forEach(({i, du}, j) => {
        const probe = results[j];
        if (
          probe &&
          probe.valid &&
          probe.residuals &&
          probe.residuals.length === m &&
          probe.raySignature === point.raySignature
        )
          J[i] = probe.residuals.map((v, k) => (v - r[k]) / du);
      });
      if (stop) throw new Stop(stop);
    }
    for (let i = 0; i < n; i++) if (!J[i]) held[i] = true;
    const g = new Float64Array(n),
      A = Array.from({length: n}, () => new Float64Array(n));
    for (let i = 0; i < n; i++) {
      if (held[i]) continue;
      for (let k = 0; k < m; k++) g[i] += J[i][k] * r[k];
      for (let j = 0; j <= i; j++) {
        if (held[j]) continue;
        let sum = 0;
        for (let k = 0; k < m; k++) sum += J[i][k] * J[j][k];
        A[i][j] = A[j][i] = sum;
      }
    }
    for (;;) {
      const free = [...Array(n).keys()].filter(
        i => !held[i] && !(u[i] <= 0 && g[i] > 0) && !(u[i] >= 1 && g[i] < 0),
      );
      if (!free.length) throw new Stop('no-free-variables');
      const floor = 1e-12 * Math.max(...free.map(i => A[i][i]), Number.MIN_VALUE);
      const M = free.map(i => free.map(j => A[i][j] + (i === j ? lambda * Math.max(A[i][i], floor) : 0)));
      const solved = choleskySolve(
        M,
        free.map(i => -g[i]),
      );
      const h = new Float64Array(n),
        next = [...x];
      let largest = 0;
      if (solved)
        free.forEach((i, f) => {
          next[i] = clampX(i, x[i] + solved[f] * span[i]);
          h[i] = (next[i] - x[i]) / span[i];
          largest = Math.max(largest, Math.abs(h[i]));
        });
      if (solved && largest <= tolerance) throw new Stop('step-tolerance');
      // Gauss-Newton model reduction for the projected step.
      let predicted = 0;
      for (let i = 0; i < n; i++) {
        predicted -= g[i] * h[i];
        for (let j = 0; j < n; j++) predicted -= 0.5 * h[i] * A[i][j] * h[j];
      }
      const trial = solved && predicted > 0 ? await evaluateValues(next, 'trial') : null;
      if (trial && trial.valid && accept(trial, next)) {
        const rho = (0.5 * (point.value ** 2 - trial.value ** 2)) / predicted;
        lambda *= Math.max(1 / 3, 1 - (2 * rho - 1) ** 3);
        nu = 2;
        lm.iterations.push({
          iteration,
          value: trial.value,
          damping: lambda,
          gainRatio: rho,
          step: largest,
          held: held.flatMap((v, i) => (v ? [i] : [])),
        });
        lm.damping = lambda;
        if (stalled(point.value)) throw new Stop('objective-tolerance');
        break;
      }
      lambda *= nu;
      nu *= 2;
      lm.damping = lambda;
      if (lambda > 1e16) throw new Stop('damping-limit');
    }
  }
}
