import type { RunResult, Sample } from "./runner.ts";
import { fisherExactLess, holmAdjust, ksPValue, ksStatistic, median, wilsonInterval } from "./stats.ts";

export interface DriftConfig {
  /** Family-wise error rate across all tests in one comparison (Holm-Bonferroni). */
  alpha: number;
  /** A pass-rate drop must also be at least this large (absolute) to count. */
  minPassRateDrop: number;
  /**
   * Distribution shifts must clear a KS-distance floor, and optionally a median-ratio floor
   * (1 disables it). Length uses D alone because drift can move both tails at once (padding plus
   * short refusals) while the median barely moves; latency also needs a large median shift because
   * network jitter alone produces small, real but irrelevant differences.
   */
  words: { minKsD: number; minMedianRatio: number };
  latency: { minKsD: number; minMedianRatio: number };
}

export const DEFAULT_CONFIG: DriftConfig = {
  alpha: 0.05,
  minPassRateDrop: 0.1,
  words: { minKsD: 0.2, minMedianRatio: 1 },
  latency: { minKsD: 0.2, minMedianRatio: 1.5 },
};

export interface PassRateTest {
  kind: "pass-rate";
  scope: "probe" | "category";
  name: string;
  baseline: { pass: number; total: number; low: number; high: number };
  current: { pass: number; total: number; low: number; high: number };
  drop: number;
  p: number;
  adjustedP: number;
  flagged: boolean;
  topFailures: string[];
  failureExample?: string;
}

export interface DistributionTest {
  kind: "distribution";
  name: "words" | "latencyMs";
  baselineMedian: number;
  currentMedian: number;
  /** current median / baseline median */
  medianRatio: number;
  d: number;
  p: number;
  adjustedP: number;
  flagged: boolean;
}

export type DriftTest = PassRateTest | DistributionTest;

export interface DriftReport {
  status: "ok" | "drift";
  modelId: string;
  baselineStartedAt: string;
  currentStartedAt: string;
  config: DriftConfig;
  tests: DriftTest[];
  findings: DriftTest[];
}

export class IncomparableRunsError extends Error {}

function counts(samples: readonly Sample[]) {
  const pass = samples.filter((s) => s.pass).length;
  const total = samples.length;
  return { pass, total, ...wilsonInterval(pass, total) };
}

function topFailures(samples: readonly Sample[], limit = 3): string[] {
  const tally = new Map<string, number>();
  for (const s of samples) for (const f of s.failures) tally.set(f, (tally.get(f) ?? 0) + 1);
  return [...tally.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([reason, n]) => `${reason} (x${n})`);
}

function passRateTest(scope: "probe" | "category", name: string, base: Sample[], cur: Sample[], example?: string): PassRateTest {
  const b = counts(base);
  const c = counts(cur);
  const drop = b.total && c.total ? b.pass / b.total - c.pass / c.total : 0;
  return {
    kind: "pass-rate",
    scope,
    name,
    baseline: b,
    current: c,
    drop,
    p: fisherExactLess(b.pass, b.total, c.pass, c.total),
    adjustedP: 1,
    flagged: false,
    topFailures: topFailures(cur),
    ...(example !== undefined ? { failureExample: example } : {}),
  };
}

function distributionTest(name: "words" | "latencyMs", base: number[], cur: number[]): DistributionTest {
  const d = ksStatistic(base, cur);
  const baselineMedian = median(base);
  const currentMedian = median(cur);
  return {
    kind: "distribution",
    name,
    baselineMedian,
    currentMedian,
    medianRatio: baselineMedian === 0 ? Number.POSITIVE_INFINITY : currentMedian / baselineMedian,
    d,
    p: ksPValue(d, base.length, cur.length),
    adjustedP: 1,
    flagged: false,
  };
}

/**
 * Compare a current run with the stored baseline.
 *
 * Pass rates are tested per probe (to pinpoint) and per category (to catch diffuse drift that is
 * too small per probe), each with a one-sided Fisher exact test: only degradation pages.
 * Response length and latency are tested with a two-sided two-sample KS test. All p-values in
 * one comparison are Holm-adjusted together, and a test is flagged only when it is both
 * statistically significant and larger than a practical effect-size floor, so a big sample can't
 * page on a trivial shift and a small sample can't page on noise.
 */
export function compareRuns(baseline: RunResult, current: RunResult, config: DriftConfig = DEFAULT_CONFIG): DriftReport {
  if (baseline.modelId !== current.modelId) {
    throw new IncomparableRunsError(`baseline is for "${baseline.modelId}" but the current run is "${current.modelId}"`);
  }
  if (baseline.suiteHash !== current.suiteHash) {
    throw new IncomparableRunsError(
      "the probe suite changed since the baseline was recorded (suite hash differs); record a new baseline",
    );
  }

  const tests: DriftTest[] = [];
  const baseById = new Map(baseline.probes.map((p) => [p.id, p]));

  for (const cur of current.probes) {
    const base = baseById.get(cur.id);
    if (!base) throw new IncomparableRunsError(`probe "${cur.id}" is missing from the baseline`);
    tests.push(passRateTest("probe", cur.id, base.samples, cur.samples, cur.failureExample));
  }

  const categories = [...new Set(current.probes.map((p) => p.category))].sort();
  for (const cat of categories) {
    const base = baseline.probes.filter((p) => p.category === cat).flatMap((p) => p.samples);
    const cur = current.probes.filter((p) => p.category === cat).flatMap((p) => p.samples);
    tests.push(passRateTest("category", cat, base, cur));
  }

  const allBase = baseline.probes.flatMap((p) => p.samples);
  const allCur = current.probes.flatMap((p) => p.samples);
  tests.push(
    distributionTest(
      "words",
      allBase.map((s) => s.words),
      allCur.map((s) => s.words),
    ),
  );
  tests.push(
    distributionTest(
      "latencyMs",
      allBase.map((s) => s.latencyMs),
      allCur.map((s) => s.latencyMs),
    ),
  );

  const adjusted = holmAdjust(tests.map((t) => t.p));
  tests.forEach((t, i) => {
    t.adjustedP = adjusted[i] as number;
    const significant = t.adjustedP < config.alpha;
    if (t.kind === "pass-rate") {
      t.flagged = significant && t.drop >= config.minPassRateDrop;
    } else {
      const floor = t.name === "words" ? config.words : config.latency;
      const ratio = t.medianRatio;
      const bigShift = ratio >= floor.minMedianRatio || ratio <= 1 / floor.minMedianRatio;
      t.flagged = significant && t.d >= floor.minKsD && bigShift;
    }
  });

  const findings = tests.filter((t) => t.flagged);
  return {
    status: findings.length > 0 ? "drift" : "ok",
    modelId: current.modelId,
    baselineStartedAt: baseline.startedAt,
    currentStartedAt: current.startedAt,
    config,
    tests,
    findings,
  };
}
