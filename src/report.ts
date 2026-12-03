import type { DriftReport, DriftTest } from "./drift.ts";

const pct = (x: number) => `${(x * 100).toFixed(0)}%`;
const pval = (p: number) => (p < 0.0001 ? "<0.0001" : p.toFixed(4));

function rate(c: { pass: number; total: number; low: number; high: number }): string {
  return `${c.pass}/${c.total} (${pct(c.pass / c.total)}, 95% CI ${pct(c.low)}-${pct(c.high)})`;
}

function describe(t: DriftTest): string {
  if (t.kind === "pass-rate") {
    const why = t.topFailures.length ? ` Top failures: ${t.topFailures.join("; ")}.` : "";
    return `**${t.scope} \`${t.name}\`** pass rate fell from ${rate(t.baseline)} to ${rate(t.current)} (Holm-adjusted p=${pval(
      t.adjustedP,
    )}).${why}`;
  }
  const label = t.name === "words" ? "Response length (words)" : "Latency (ms)";
  return `**${label}** distribution shifted: median ${t.baselineMedian} -> ${t.currentMedian} (x${t.medianRatio.toFixed(
    2,
  )}), KS D=${t.d.toFixed(3)}, Holm-adjusted p=${pval(t.adjustedP)}.`;
}

export function renderMarkdown(report: DriftReport): string {
  const lines: string[] = [];
  const headline = report.status === "drift" ? "DRIFT DETECTED" : "No drift detected";
  lines.push(`## Model canary: ${headline}`);
  lines.push("");
  lines.push(`- Model: \`${report.modelId}\``);
  lines.push(`- Baseline recorded: ${report.baselineStartedAt}`);
  lines.push(`- Current run: ${report.currentStartedAt}`);
  const floor = (f: { minKsD: number; minMedianRatio: number }) =>
    `KS D >= ${f.minKsD}` + (f.minMedianRatio > 1 ? ` and median x${f.minMedianRatio}` : "");
  const c = report.config;
  lines.push(
    `- Rule: flag when Holm-adjusted p < ${c.alpha} **and** the effect clears its floor ` +
      `(pass-rate drop >= ${pct(c.minPassRateDrop)}; length ${floor(c.words)}; latency ${floor(c.latency)}).`,
  );
  lines.push("");

  if (report.findings.length > 0) {
    lines.push("### Findings");
    for (const f of report.findings) {
      lines.push(`- ${describe(f)}`);
      if (f.kind === "pass-rate" && f.failureExample) {
        lines.push(`  - Example failing response: \`${f.failureExample.replace(/\s+/g, " ").slice(0, 160)}\``);
      }
    }
    lines.push("");
  }

  lines.push("### All tests");
  lines.push("| Test | Baseline | Current | Effect | p (raw) | p (Holm) | Flagged |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const t of report.tests) {
    if (t.kind === "pass-rate") {
      lines.push(
        `| ${t.scope}: ${t.name} | ${t.baseline.pass}/${t.baseline.total} | ${t.current.pass}/${t.current.total} | ${
          t.drop >= 0 ? "-" : "+"
        }${pct(Math.abs(t.drop))} | ${pval(t.p)} | ${pval(t.adjustedP)} | ${t.flagged ? "yes" : "no"} |`,
      );
    } else {
      lines.push(
        `| distribution: ${t.name} | median ${t.baselineMedian} | median ${t.currentMedian} | D=${t.d.toFixed(3)} | ${pval(
          t.p,
        )} | ${pval(t.adjustedP)} | ${t.flagged ? "yes" : "no"} |`,
      );
    }
  }
  return lines.join("\n") + "\n";
}
