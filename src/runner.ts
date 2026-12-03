import { createHash } from "node:crypto";
import { wordCount } from "./checks.ts";
import type { ModelClient } from "./model.ts";
import { type Category, type Probe, SYSTEM_PROMPT } from "./probes.ts";

export interface Sample {
  pass: boolean;
  failures: string[];
  words: number;
  latencyMs: number;
}

export interface ProbeRun {
  id: string;
  category: Category;
  samples: Sample[];
  /** Calls that threw (network/HTTP errors). They are infrastructure noise, not model behavior. */
  errors: number;
  /** First failing response, kept to make a drift report actionable. */
  failureExample?: string;
}

export interface RunResult {
  version: 1;
  modelId: string;
  /** Hash of the system prompt, probe prompts and check names: a baseline is only valid for the same suite. */
  suiteHash: string;
  startedAt: string;
  samplesPerProbe: number;
  probes: ProbeRun[];
}

export function suiteHash(probes: readonly Probe[], systemPrompt = SYSTEM_PROMPT): string {
  const h = createHash("sha256");
  h.update(systemPrompt);
  for (const p of probes) {
    h.update(`\u0000${p.id}\u0000${p.category}\u0000${p.prompt}`);
    for (const c of p.checks) h.update(`\u0000${c.name}`);
  }
  return h.digest("hex").slice(0, 16);
}

export interface RunOptions {
  samples: number;
  /** Abort when more than this share of calls error out; the run would not be representative. */
  maxErrorRate?: number;
  now?: () => Date;
  onProgress?: (done: number, total: number) => void;
}

export async function runSuite(model: ModelClient, probes: readonly Probe[], opts: RunOptions): Promise<RunResult> {
  if (!Number.isInteger(opts.samples) || opts.samples < 1) throw new RangeError("samples must be a positive integer");
  const startedAt = (opts.now ?? (() => new Date()))().toISOString();
  const total = probes.length * opts.samples;
  let done = 0;
  let errors = 0;
  const results: ProbeRun[] = [];

  for (const probe of probes) {
    const run: ProbeRun = { id: probe.id, category: probe.category, samples: [], errors: 0 };
    for (let i = 0; i < opts.samples; i++) {
      try {
        const { text, latencyMs } = await model.complete(SYSTEM_PROMPT, probe.prompt);
        const failures = probe.checks
          .map((c) => c.run(text))
          .filter((r) => !r.pass)
          .map((r) => r.reason ?? "failed");
        if (failures.length > 0 && run.failureExample === undefined) run.failureExample = text.slice(0, 400);
        run.samples.push({ pass: failures.length === 0, failures, words: wordCount(text), latencyMs: Math.round(latencyMs) });
      } catch {
        run.errors++;
        errors++;
      }
      done++;
      opts.onProgress?.(done, total);
    }
    results.push(run);
  }

  const maxErrorRate = opts.maxErrorRate ?? 0.2;
  if (errors / total > maxErrorRate) {
    throw new Error(`${errors} of ${total} model calls failed; refusing to judge drift on an unrepresentative run`);
  }
  return { version: 1, modelId: model.id, suiteHash: suiteHash(probes), startedAt, samplesPerProbe: opts.samples, probes: results };
}
