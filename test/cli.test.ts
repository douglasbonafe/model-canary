import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { baselinePathFor, main } from "../src/cli.ts";

function harness(env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "canary-cli-"));
  const out: string[] = [];
  const err: string[] = [];
  const summary = join(dir, "summary.md");
  const ghOutput = join(dir, "gh-output");
  const fullEnv = { GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: ghOutput, ...env };
  const exec = (...argv: string[]) => main(argv, fullEnv, { out: (l) => out.push(l), err: (l) => err.push(l) }, dir);
  const read = (p: string) => readFileSync(join(dir, p), "utf8");
  return { dir, out, err, exec, read };
}

describe("cli", () => {
  it("no-ops cleanly with a clear message when the live provider has no API key", async () => {
    // GitHub Actions passes an unset secret as an empty string.
    const h = harness({ CANARY_API_KEY: "", CANARY_MODEL: "" });
    const code = await h.exec("run", "--provider", "openai-compatible", "--fail-on-drift");
    expect(code).toBe(0);
    expect(h.out.join("\n")).toContain("::notice title=Model canary skipped::CANARY_API_KEY is not set");
    expect(h.read("summary.md")).toContain("## Model canary: skipped");
    expect(h.read("gh-output")).toBe("status=skipped\n");
    expect(JSON.parse(h.read("reports/report.json")).status).toBe("skipped");
  });

  it("fails loudly on a key without a model (misconfiguration, not a skip)", async () => {
    const h = harness({ CANARY_API_KEY: "sk-test" });
    expect(await h.exec("run", "--provider", "openai-compatible")).toBe(2);
    expect(h.err[0]).toMatch(/CANARY_MODEL is not/);
  });

  it("records a candidate baseline when none exists, then detects drift against a committed one", async () => {
    const h = harness();

    expect(await h.exec("run", "--provider", "sim")).toBe(0);
    expect(h.read("gh-output")).toBe("status=no-baseline\n");
    const candidate = h.read("reports/baseline-candidate.json");
    expect(JSON.parse(candidate).samplesPerProbe).toBe(30);

    // "Commit" the candidate, as the README instructs.
    const baselineFile = join(h.dir, baselinePathFor("sim:northbank-assistant"));
    expect(baselineFile.endsWith(join("baselines", "sim-northbank-assistant.json"))).toBe(true);
    expect(await h.exec("baseline", "--provider", "sim", "--seed", "11")).toBe(0);
    expect(existsSync(baselineFile)).toBe(true);

    expect(await h.exec("run", "--provider", "sim", "--seed", "12", "--fail-on-drift")).toBe(0);
    expect(JSON.parse(h.read("reports/report.json")).status).toBe("ok");

    expect(await h.exec("run", "--provider", "sim", "--sim-profile", "drifted", "--seed", "13", "--fail-on-drift")).toBe(1);
    expect(JSON.parse(h.read("reports/report.json")).status).toBe("drift");
    expect(h.read("reports/report.md")).toContain("DRIFT DETECTED");
    expect(h.read("gh-output")).toBe("status=no-baseline\nstatus=ok\nstatus=drift\n");
    expect(h.read("summary.md")).toContain("## Model canary: DRIFT DETECTED");

    // Without --fail-on-drift the job reports drift but exits 0.
    expect(await h.exec("run", "--provider", "sim", "--sim-profile", "drifted", "--seed", "13")).toBe(0);
  });

  it("rejects a baseline recorded for a different probe suite", async () => {
    const h = harness();
    expect(await h.exec("baseline", "--provider", "sim")).toBe(0);
    const path = join(h.dir, baselinePathFor("sim:northbank-assistant"));
    const stale = JSON.parse(readFileSync(path, "utf8"));
    stale.suiteHash = "0000000000000000";
    writeFileSync(path, JSON.stringify(stale));
    expect(await h.exec("run", "--provider", "sim")).toBe(2);
    expect(h.err.join("\n")).toMatch(/probe suite changed/);
  });

  it("rejects unknown commands and options with usage", async () => {
    const h = harness();
    expect(await h.exec("explode")).toBe(2);
    expect(await h.exec("run", "--samples", "0")).toBe(2);
    expect(await h.exec("run", "--bogus")).toBe(2);
    expect(h.err.join("\n")).toContain("Usage:");
  });

  it("demo exits 0 because noise stays quiet and drift is flagged", async () => {
    const h = harness();
    expect(await h.exec("demo")).toBe(0);
    expect(h.out.join("\n")).toContain("Demo result: noise stayed quiet, real drift was flagged.");
  });
});
