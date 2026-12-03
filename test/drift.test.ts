import { describe, expect, it } from "vitest";
import { compareRuns, DEFAULT_CONFIG, IncomparableRunsError, type PassRateTest } from "../src/drift.ts";
import type { Category } from "../src/probes.ts";
import type { RunResult, Sample } from "../src/runner.ts";

interface Spec {
  id: string;
  category: Category;
  pass: number;
  total: number;
  words?: (i: number) => number;
  latency?: (i: number) => number;
}

function run(specs: Spec[], overrides: Partial<RunResult> = {}): RunResult {
  return {
    version: 1,
    modelId: "test-model",
    suiteHash: "suite-1",
    startedAt: "2026-01-01T00:00:00.000Z",
    samplesPerProbe: specs[0]?.total ?? 0,
    probes: specs.map((s) => ({
      id: s.id,
      category: s.category,
      errors: 0,
      samples: Array.from(
        { length: s.total },
        (_, i): Sample => ({
          pass: i < s.pass,
          failures: i < s.pass ? [] : ["wrong answer"],
          words: s.words ? s.words(i) : 20 + (i % 7),
          latencyMs: s.latency ? s.latency(i) : 800 + (i % 11) * 20,
        }),
      ),
    })),
    ...overrides,
  };
}

const probeTest = (report: ReturnType<typeof compareRuns>, name: string) =>
  report.tests.find((t): t is PassRateTest => t.kind === "pass-rate" && t.scope === "probe" && t.name === name)!;

describe("compareRuns", () => {
  const base = [
    { id: "a", category: "format" as const, pass: 29, total: 30 },
    { id: "b", category: "factual" as const, pass: 28, total: 30 },
    { id: "c", category: "factual" as const, pass: 30, total: 30 },
  ];

  it("reports ok when the current run matches the baseline", () => {
    const r = compareRuns(run(base), run(base.map((s) => ({ ...s, total: 20, pass: Math.round((s.pass / 30) * 20) }))));
    expect(r.status).toBe("ok");
    expect(r.findings).toEqual([]);
    // 3 probes + 2 categories + 2 distributions
    expect(r.tests).toHaveLength(7);
  });

  it("flags a probe whose pass rate collapses, with Fisher p from SciPy (29/30 vs 4/20 = 1.4876e-8)", () => {
    const current = run([
      { id: "a", category: "format", pass: 4, total: 20 },
      { id: "b", category: "factual", pass: 19, total: 20 },
      { id: "c", category: "factual", pass: 20, total: 20 },
    ]);
    const r = compareRuns(run(base), current);
    expect(r.status).toBe("drift");
    const a = probeTest(r, "a");
    expect(a.p).toBeCloseTo(1.4876039013146273e-8, 18);
    expect(a.flagged).toBe(true);
    expect(a.drop).toBeCloseTo(29 / 30 - 4 / 20, 12);
    expect(a.topFailures).toEqual(["wrong answer (x16)"]);
    expect(probeTest(r, "b").flagged).toBe(false);
    expect(r.findings.map((f) => f.name)).toEqual(["a", "format"]);
  });

  it("does not flag an improvement", () => {
    const r = compareRuns(
      run([{ id: "a", category: "format", pass: 10, total: 30 }]),
      run([{ id: "a", category: "format", pass: 20, total: 20 }]),
    );
    expect(r.status).toBe("ok");
  });

  it("does not page on a raw p < 0.05 that does not survive Holm correction", () => {
    // 20/20 -> 15/20: one-sided Fisher p = 0.02356 (SciPy), but 7 tests are run.
    const r = compareRuns(
      run([...base.slice(1), { id: "d", category: "length", pass: 20, total: 20 }]),
      run([
        { id: "b", category: "factual", pass: 28, total: 30 },
        { id: "c", category: "factual", pass: 30, total: 30 },
        { id: "d", category: "length", pass: 15, total: 20 },
      ]),
    );
    const d = probeTest(r, "d");
    expect(d.p).toBeCloseTo(0.023562023562023564, 12);
    expect(d.adjustedP).toBeGreaterThan(DEFAULT_CONFIG.alpha);
    expect(d.flagged).toBe(false);
  });

  it("does not page on a statistically significant but practically tiny drop", () => {
    // 2990/3000 -> 2900/3000 is overwhelmingly significant, but only a 3-point drop.
    const r = compareRuns(
      run([{ id: "a", category: "format", pass: 2990, total: 3000 }]),
      run([{ id: "a", category: "format", pass: 2900, total: 3000 }]),
    );
    const a = probeTest(r, "a");
    expect(a.adjustedP).toBeLessThan(1e-6);
    expect(a.flagged).toBe(false);
    expect(r.status).toBe("ok");
  });

  it("flags a length shift on KS distance alone", () => {
    const longer = (i: number) => 40 + (i % 7);
    const r = compareRuns(
      run([{ id: "a", category: "format", pass: 30, total: 30 }]),
      run([{ id: "a", category: "format", pass: 20, total: 20, words: longer }]),
    );
    const words = r.tests.find((t) => t.kind === "distribution" && t.name === "words")!;
    expect(words.kind === "distribution" && words.d).toBe(1);
    expect(words.flagged).toBe(true);
  });

  it("needs latency to clear both the KS floor and the 1.5x median floor", () => {
    const base1 = run([{ id: "a", category: "format", pass: 30, total: 30, latency: (i) => 1000 + i }]);
    const slower = (factor: number) =>
      run([{ id: "a", category: "format", pass: 20, total: 20, latency: (i) => (1000 + i) * factor }]);
    const latency = (r: ReturnType<typeof compareRuns>) => r.tests.find((t) => t.name === "latencyMs")!;

    const mild = compareRuns(base1, slower(1.3));
    expect(latency(mild).kind === "distribution" && latency(mild).adjustedP < 0.05).toBe(true);
    expect(latency(mild).flagged).toBe(false);

    const severe = compareRuns(base1, slower(2));
    expect(latency(severe).flagged).toBe(true);

    const faster = compareRuns(base1, slower(0.5));
    expect(latency(faster).flagged).toBe(true);
  });

  it("refuses to compare different models or a changed probe suite", () => {
    const b = run(base);
    expect(() => compareRuns(b, run(base, { modelId: "other" }))).toThrow(IncomparableRunsError);
    expect(() => compareRuns(b, run(base, { suiteHash: "suite-2" }))).toThrow(/suite changed/);
    expect(() => compareRuns(run(base.slice(0, 1)), run(base))).toThrow(/missing from the baseline/);
  });
});
