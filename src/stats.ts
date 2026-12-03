/**
 * Small, dependency-free statistics used by the drift detector.
 *
 * Every function here has known-answer tests in test/stats.test.ts whose
 * expected values were computed independently (by hand or with SciPy).
 */

const logFactorialCache: number[] = [0];

/** ln(n!) computed exactly by summation and cached; fine for n in the low thousands. */
export function logFactorial(n: number): number {
  if (!Number.isInteger(n) || n < 0) throw new RangeError(`logFactorial needs a non-negative integer, got ${n}`);
  for (let i = logFactorialCache.length; i <= n; i++) {
    logFactorialCache[i] = (logFactorialCache[i - 1] as number) + Math.log(i);
  }
  return logFactorialCache[n] as number;
}

export function logChoose(n: number, k: number): number {
  if (k < 0 || k > n) return Number.NEGATIVE_INFINITY;
  return logFactorial(n) - logFactorial(k) - logFactorial(n - k);
}

/**
 * One-sided Fisher exact test for "the current pass rate is LOWER than the baseline pass rate".
 *
 * 2x2 table:            pass        fail
 *   baseline       basePass   baseTotal-basePass
 *   current        curPass    curTotal-curPass
 *
 * Under H0 (same pass rate), with the margins fixed, the number of current passes X follows a
 * hypergeometric distribution. The p-value is P(X <= curPass).
 */
export function fisherExactLess(basePass: number, baseTotal: number, curPass: number, curTotal: number): number {
  for (const [name, v] of [
    ["basePass", basePass],
    ["baseTotal", baseTotal],
    ["curPass", curPass],
    ["curTotal", curTotal],
  ] as const) {
    if (!Number.isInteger(v) || v < 0) throw new RangeError(`${name} must be a non-negative integer, got ${v}`);
  }
  if (basePass > baseTotal || curPass > curTotal) throw new RangeError("passes cannot exceed totals");
  if (baseTotal === 0 || curTotal === 0) return 1;

  const N = baseTotal + curTotal;
  const K = basePass + curPass; // total passes
  const n = curTotal; // draws that land in the "current" row
  const denom = logChoose(N, n);
  const kMin = Math.max(0, n - (N - K));
  let p = 0;
  for (let k = kMin; k <= curPass; k++) {
    p += Math.exp(logChoose(K, k) + logChoose(N - K, n - k) - denom);
  }
  return Math.min(1, p);
}

const Z_95 = 1.959963984540054;

/** Wilson score interval for a binomial proportion (default 95%). */
export function wilsonInterval(successes: number, total: number, z = Z_95): { low: number; high: number } {
  if (total === 0) return { low: 0, high: 1 };
  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
  return { low: Math.max(0, center - half), high: Math.min(1, center + half) };
}

/** Two-sample Kolmogorov-Smirnov statistic D = sup |F_a(x) - F_b(x)|, with correct tie handling. */
export function ksStatistic(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || b.length === 0) throw new RangeError("ksStatistic needs two non-empty samples");
  const x = [...a].sort((p, q) => p - q);
  const y = [...b].sort((p, q) => p - q);
  let i = 0;
  let j = 0;
  let d = 0;
  while (i < x.length && j < y.length) {
    const v = Math.min(x[i] as number, y[j] as number);
    while (i < x.length && x[i] === v) i++;
    while (j < y.length && y[j] === v) j++;
    d = Math.max(d, Math.abs(i / x.length - j / y.length));
  }
  return d;
}

/** Kolmogorov distribution survival function Q(lambda) = P(K > lambda). */
export function kolmogorovQ(lambda: number): number {
  if (lambda <= 0) return 1;
  if (lambda < 1.18) {
    // Small-lambda form of the CDF converges fast here: CDF = sqrt(2pi)/lambda * sum exp(-(2j-1)^2 pi^2 / (8 lambda^2)).
    let cdf = 0;
    for (let j = 1; j <= 50; j++) {
      const k = 2 * j - 1;
      cdf += Math.exp((-k * k * Math.PI * Math.PI) / (8 * lambda * lambda));
    }
    cdf *= Math.sqrt(2 * Math.PI) / lambda;
    return Math.min(1, Math.max(0, 1 - cdf));
  }
  // Large-lambda alternating series: Q = 2 * sum (-1)^(j-1) exp(-2 j^2 lambda^2).
  let q = 0;
  for (let j = 1; j <= 100; j++) {
    const term = Math.exp(-2 * j * j * lambda * lambda);
    q += j % 2 === 1 ? term : -term;
    if (term < 1e-16) break;
  }
  return Math.min(1, Math.max(0, 2 * q));
}

/**
 * Two-sided asymptotic p-value for the two-sample KS test, using Stephens' small-sample
 * correction (as in Numerical Recipes): lambda = (sqrt(ne) + 0.12 + 0.11/sqrt(ne)) * D,
 * ne = n*m/(n+m). Conservative when the data has ties (word counts do).
 */
export function ksPValue(d: number, n: number, m: number): number {
  const en = Math.sqrt((n * m) / (n + m));
  return kolmogorovQ((en + 0.12 + 0.11 / en) * d);
}

/** Holm-Bonferroni step-down adjustment. Returns adjusted p-values in the input order. */
export function holmAdjust(pValues: readonly number[]): number[] {
  const m = pValues.length;
  const order = pValues.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  const adjusted = new Array<number>(m);
  let running = 0;
  order.forEach(({ p, i }, rank) => {
    running = Math.max(running, Math.min(1, (m - rank) * p));
    adjusted[i] = running;
  });
  return adjusted;
}

export function median(values: readonly number[]): number {
  if (values.length === 0) throw new RangeError("median of empty sample");
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}
