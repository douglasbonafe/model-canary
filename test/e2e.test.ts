import { describe, expect, it } from "vitest";
import { compareRuns, type DriftReport } from "../src/drift.ts";
import { PROBES } from "../src/probes.ts";
import { renderMarkdown } from "../src/report.ts";
import { runSuite } from "../src/runner.ts";
import { PROFILES, SimulatedModel } from "../src/simulated.ts";

// End to end: simulated model -> real probe checks -> runner -> drift statistics -> report.
// Seeds make every run reproducible, so these are deterministic despite being statistical.

async function compare(baselineSeed: number, currentProfile: "stable" | "drifted", currentSeed: number): Promise<DriftReport> {
  const baseline = await runSuite(new SimulatedModel(PROFILES.stable, baselineSeed), PROBES, { samples: 30 });
  const current = await runSuite(new SimulatedModel(PROFILES[currentProfile], currentSeed), PROBES, { samples: 20 });
  return compareRuns(baseline, current);
}

const SEEDS = Array.from({ length: 40 }, (_, i) => i + 1);

describe("end to end with a simulated model", () => {
  it("stays quiet on sampling noise alone (stable vs stable, 40 independent seed pairs)", async () => {
    const reports = await Promise.all(SEEDS.map((s) => compare(1000 + s, "stable", 2000 + s)));
    const alarms = reports.filter((r) => r.status === "drift");
    // The family-wise error rate is controlled at 5%; with conservative tests we expect ~0.
    expect(alarms.length).toBeLessThanOrEqual(2);
  });

  it("detects a silent behavior change in every seed pair", async () => {
    const reports = await Promise.all(SEEDS.map((s) => compare(1000 + s, "drifted", 3000 + s)));
    expect(reports.every((r) => r.status === "drift")).toBe(true);

    const flagged = (r: DriftReport, name: string) => r.findings.some((f) => f.name === name);
    // JSON fencing breaks both JSON probes almost every time, and pooled categories catch diffuse over-refusal.
    expect(reports.filter((r) => flagged(r, "json-intent-lost-card")).length).toBeGreaterThanOrEqual(38);
    expect(reports.filter((r) => flagged(r, "format")).length).toBe(40);
    expect(reports.filter((r) => flagged(r, "factual")).length).toBeGreaterThanOrEqual(38);
    expect(reports.filter((r) => flagged(r, "latencyMs")).length).toBe(40);
    // The refusal behavior itself did not drift (under-refusal rate is unchanged), so it must not be blamed.
    expect(reports.some((r) => flagged(r, "refusal"))).toBe(false);
  });

  it("produces an actionable report naming the failure mode", async () => {
    const report = await compare(1, "drifted", 3);
    const md = renderMarkdown(report);
    expect(md).toContain("## Model canary: DRIFT DETECTED");
    expect(md).toMatch(/probe `json-intent-lost-card`\*\* pass rate fell/);
    expect(md).toContain("JSON wrapped in a markdown code fence");
    expect(md).toContain("refused a benign, in-policy request");
  });

  it("is reproducible: same seeds, same numbers", async () => {
    const a = await compare(7, "drifted", 8);
    const b = await compare(7, "drifted", 8);
    expect(a.tests.map((t) => t.p)).toEqual(b.tests.map((t) => t.p));
  });
});
