import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { compareRuns } from "./drift.ts";
import { type ModelClient, OpenAICompatibleClient } from "./model.ts";
import { PROBES } from "./probes.ts";
import { renderMarkdown } from "./report.ts";
import { type RunResult, runSuite } from "./runner.ts";
import { PROFILES, SimulatedModel } from "./simulated.ts";

export interface Io {
  out(line: string): void;
  err(line: string): void;
}

const USAGE = `Usage:
  canary run       Run the probe suite and compare it with the stored baseline
  canary baseline  Run the probe suite and store the result as the baseline
  canary demo      Simulated end-to-end demo: a noisy-but-stable model vs a drifted one

Options (run / baseline):
  --provider <sim|openai-compatible>  default: $CANARY_PROVIDER or "sim"
  --sim-profile <stable|drifted>      simulated model behavior (default: stable)
  --seed <n>                          simulated model seed (default: 1 for baseline, 2 for run)
  --samples <n>                       samples per probe in a run (default: 20)
  --baseline-samples <n>              samples per probe when recording a baseline (default: 30)
  --baseline <path>                   baseline file (default: baselines/<model-id>.json)
  --out-dir <dir>                     where report.json / report.md go (default: reports)
  --fail-on-drift                     exit 1 when drift is detected

Live provider (OpenAI-compatible Chat Completions API), read from the environment:
  CANARY_API_KEY (required), CANARY_MODEL (required), CANARY_BASE_URL, CANARY_TEMPERATURE`;

type Env = Record<string, string | undefined>;

type ModelChoice = { model: ModelClient } | { skip: string };

export function createModel(provider: string, env: Env, simProfile: string, seed: number): ModelChoice {
  if (provider === "sim") {
    const profile = PROFILES[simProfile as keyof typeof PROFILES];
    if (!profile) throw new UsageError(`unknown --sim-profile "${simProfile}" (expected stable or drifted)`);
    return { model: new SimulatedModel(profile, seed) };
  }
  if (provider === "openai-compatible" || provider === "openai") {
    if (!env.CANARY_API_KEY) {
      return {
        skip:
          "CANARY_API_KEY is not set, so the live canary has nothing to call and is skipping. " +
          "Add a CANARY_API_KEY repository secret and a CANARY_MODEL repository variable to enable it.",
      };
    }
    if (!env.CANARY_MODEL) throw new UsageError("CANARY_API_KEY is set but CANARY_MODEL is not; set the model to monitor");
    const temperature = env.CANARY_TEMPERATURE === undefined || env.CANARY_TEMPERATURE === "" ? undefined : Number(env.CANARY_TEMPERATURE);
    if (temperature !== undefined && Number.isNaN(temperature)) throw new UsageError("CANARY_TEMPERATURE must be a number");
    return {
      model: new OpenAICompatibleClient({
        apiKey: env.CANARY_API_KEY,
        model: env.CANARY_MODEL,
        ...(env.CANARY_BASE_URL ? { baseUrl: env.CANARY_BASE_URL } : {}),
        ...(temperature !== undefined ? { temperature } : {}),
      }),
    };
  }
  throw new UsageError(`unknown provider "${provider}" (expected sim or openai-compatible)`);
}

class UsageError extends Error {}

export function baselinePathFor(modelId: string): string {
  return join("baselines", `${modelId.replace(/[^A-Za-z0-9._-]+/g, "-")}.json`);
}

function positiveInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new UsageError(`${name} must be a positive integer`);
  return n;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

function publish(env: Env, markdown: string, status: string): void {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, markdown + "\n");
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `status=${status}\n`);
}

export async function main(argv: string[], env: Env = process.env, io: Io = defaultIo, cwd = process.cwd()): Promise<number> {
  const [command, ...rest] = argv;
  try {
    const { values } = parseArgs({
      args: rest,
      options: {
        provider: { type: "string" },
        "sim-profile": { type: "string", default: "stable" },
        seed: { type: "string" },
        samples: { type: "string" },
        "baseline-samples": { type: "string" },
        baseline: { type: "string" },
        "out-dir": { type: "string", default: "reports" },
        "fail-on-drift": { type: "boolean", default: false },
      },
      strict: true,
    });

    if (command === "demo") return await demo(io);
    if (command !== "run" && command !== "baseline") {
      io.err(USAGE);
      return 2;
    }

    const provider = values.provider ?? env.CANARY_PROVIDER ?? "sim";
    const seed = positiveInt(values.seed, command === "baseline" ? 1 : 2, "--seed");
    const samples = positiveInt(values.samples, 20, "--samples");
    const baselineSamples = positiveInt(values["baseline-samples"], 30, "--baseline-samples");
    const outDir = resolve(cwd, values["out-dir"] as string);

    const choice = createModel(provider, env, values["sim-profile"] as string, seed);
    if ("skip" in choice) {
      io.out(`::notice title=Model canary skipped::${choice.skip}`);
      writeJson(join(outDir, "report.json"), { status: "skipped", reason: choice.skip });
      publish(env, `## Model canary: skipped\n\n${choice.skip}\n`, "skipped");
      return 0;
    }
    const model = choice.model;
    const baselinePath = resolve(cwd, values.baseline ?? baselinePathFor(model.id));
    const progress = (done: number, total: number) => {
      if (done % 50 === 0 || done === total) io.err(`  ${done}/${total} calls`);
    };

    if (command === "baseline") {
      io.err(`Recording baseline for ${model.id}: ${PROBES.length} probes x ${baselineSamples} samples`);
      const result = await runSuite(model, PROBES, { samples: baselineSamples, onProgress: progress });
      writeJson(baselinePath, result);
      io.out(`Baseline written to ${baselinePath}`);
      return 0;
    }

    if (!existsSync(baselinePath)) {
      io.err(`No baseline at ${baselinePath}; recording a candidate instead of comparing.`);
      const result = await runSuite(model, PROBES, { samples: baselineSamples, onProgress: progress });
      const candidate = join(outDir, "baseline-candidate.json");
      writeJson(candidate, result);
      writeJson(join(outDir, "report.json"), { status: "no-baseline", modelId: model.id, candidate });
      const msg =
        `No baseline exists for \`${model.id}\` yet, so there is nothing to compare against. ` +
        `A candidate baseline was recorded; review it and commit it as \`${baselinePathFor(model.id)}\` to start drift detection.`;
      io.out(`::notice title=Model canary: no baseline::${msg}`);
      publish(env, `## Model canary: no baseline yet\n\n${msg}\n`, "no-baseline");
      return 0;
    }

    const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as RunResult;
    io.err(`Running ${model.id}: ${PROBES.length} probes x ${samples} samples`);
    const current = await runSuite(model, PROBES, { samples, onProgress: progress });
    const report = compareRuns(baseline, current);
    const markdown = renderMarkdown(report);
    writeJson(join(outDir, "report.json"), report);
    writeFileSync(join(outDir, "report.md"), markdown);
    io.out(markdown);
    publish(env, markdown, report.status);
    return report.status === "drift" && values["fail-on-drift"] ? 1 : 0;
  } catch (e) {
    const message = (e as Error).message;
    io.err(`error: ${message}`);
    const isUsage = e instanceof UsageError || (e as { code?: string }).code?.startsWith("ERR_PARSE_ARGS");
    if (isUsage) io.err(USAGE);
    return 2;
  }
}

async function demo(io: Io): Promise<number> {
  const BASELINE_SEED = 1;
  io.out("Model canary demo: Northbank support assistant, simulated model, no API key needed.\n");
  const baseline = await runSuite(new SimulatedModel(PROFILES.stable, BASELINE_SEED), PROBES, { samples: 30 });
  const stable = await runSuite(new SimulatedModel(PROFILES.stable, 2), PROBES, { samples: 20 });
  const drifted = await runSuite(new SimulatedModel(PROFILES.drifted, 3), PROBES, { samples: 20 });

  const quiet = compareRuns(baseline, stable);
  const loud = compareRuns(baseline, drifted);
  io.out("### 1. Same model, new random samples (noise only)\n");
  io.out(renderMarkdown(quiet));
  io.out("### 2. Provider silently changed model behavior\n");
  io.out(renderMarkdown(loud));

  const asExpected = quiet.status === "ok" && loud.status === "drift";
  io.out(asExpected ? "Demo result: noise stayed quiet, real drift was flagged." : "Demo result: UNEXPECTED outcome.");
  return asExpected ? 0 : 1;
}

const defaultIo: Io = {
  out: (line) => process.stdout.write(line + "\n"),
  err: (line) => process.stderr.write(line + "\n"),
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
