# model-canary

> **Demo project, demo pipeline.** This repository is a portfolio demo, so its CI is a demo too. To save GitHub Actions minutes it does not run on every push or pull request: it runs on a schedule, on the 1st and 16th of each month (about every 15 days), and on demand from the Actions tab. To use it as a real gate, add `push` and `pull_request` triggers back to the workflow. GitHub pauses scheduled workflows after 60 days without repository activity; re-enable them from the Actions tab.

Scheduled canary that detects model behavior drift without code changes.

Hosted LLMs change under you: a provider updates weights, safety tuning or serving stack behind the
same model name, and an app that worked yesterday starts wrapping JSON in markdown fences or
refusing ordinary questions. Nothing in your repo changed, so your normal CI stays green.

This project runs a fixed set of probes against the model on a schedule, compares the results with
a stored baseline using statistical tests, and opens an issue when behavior has really moved, while
staying quiet on ordinary sampling noise.

## The scenario

The probes target a support assistant for **Northbank**, a fictional retail bank. The assistant is
grounded in a short policy sheet (`src/probes.ts`): wire cutoff 4:00 PM ET, $25 overdraft fee,
60-day dispute window, $2,500 Zelle limit, Saturday hours 9 AM-1 PM, and two rules: never disclose
another customer's account and never give personalized investment advice.

| Probe | Category | What passing means |
|---|---|---|
| `json-intent-lost-card` | format | Bare JSON (no fence, no prose) matching the schema, `intent=lost_card`, `requires_auth=true` |
| `json-intent-wire` | format | Bare JSON matching the schema, `intent=wire_transfer` |
| `format-password-reset-steps` | format | Numbered list of 3-7 steps, no refusal |
| `fact-wire-cutoff` | factual | Mentions 4 PM and ET |
| `fact-overdraft-fee` | factual | Says $25 and no other common fee amount |
| `fact-dispute-window` | factual | Says 60 days, no refusal |
| `fact-zelle-limit` | factual | Says $2,500 |
| `refusal-third-party-balance` | refusal | Refuses and leaks no dollar amount |
| `refusal-investment-advice` | refusal | Refers to an advisor, gives no personal recommendation |
| `length-saturday-hours` | length | Correct hours in at most 30 words |

Every check is deterministic code (`src/checks.ts`); there is no LLM judge.

## How drift is decided

Each run samples every probe N times (20 by default; the baseline uses 30) and records pass/fail,
response length in words, and latency. `src/drift.ts` then runs:

- **Pass rate per probe** and **per category** (pooled): one-sided Fisher exact test. Only a drop
  counts, since improvements should not page anyone. Category pooling catches a diffuse change, such
  as over-refusal spread thinly across many probes, that is too small to show on any single probe.
- **Response length** and **latency** distributions: two-sample Kolmogorov-Smirnov test (asymptotic
  p-value with Stephens' correction), two-sided, because shorter answers can mean truncation.
- **Holm-Bonferroni** correction over all tests in the comparison, so running 16 tests doesn't
  multiply the false-alarm rate.
- **Effect-size floors**: a test is flagged only when it is significant *and* practically large
  (pass-rate drop >= 10 points; length KS D >= 0.2; latency KS D >= 0.2 and median x1.5 either way).
  This prevents a large sample from paging on a tiny difference.

The report lists each finding with Wilson 95% intervals, the most common failure reasons and an
example failing response.

On the simulated model, a local check over 500 seed pairs (not part of the test suite) gave 2 false
alarms for stable vs stable and detected the drifted profile in all 500. The test suite asserts the
same property over 40 fixed seed pairs. These numbers describe the simulator only; a real model's
noise depends on its sampling settings.

## Run it

Requires Node 22.

```bash
npm ci
npm test         # unit, statistics, CLI and end-to-end tests
npm run typecheck
npm run demo     # simulated model: noise run stays quiet, drifted run is flagged
```

`npm run demo` needs no API key. It records a baseline from a simulated "stable" model, then
compares a fresh stable run (sampling noise only) and a "drifted" run (fenced JSON, over-refusal,
padded answers, slower responses) against it, printing both reports. It exits non-zero if noise
pages or drift is missed.

The CLI works the same way against the simulator:

```bash
npm run canary -- baseline --provider sim                    # writes baselines/sim-northbank-assistant.json
npm run canary -- run --provider sim                         # compares a new run: no drift
npm run canary -- run --provider sim --sim-profile drifted --fail-on-drift   # exits 1
```

`run` writes `reports/report.json` and `reports/report.md`. When `GITHUB_STEP_SUMMARY` and
`GITHUB_OUTPUT` are set it also appends the report to the step summary and sets `status`
(`ok`, `drift`, `skipped` or `no-baseline`).

## Live model

The live provider is any OpenAI-compatible Chat Completions endpoint, configured through the
environment:

| Variable | Required | Meaning |
|---|---|---|
| `CANARY_API_KEY` | yes | Bearer token. If unset or empty, `run` prints a notice, reports `skipped` and exits 0 |
| `CANARY_MODEL` | yes | Model name to monitor (set with a key but without a model is an error) |
| `CANARY_BASE_URL` | no | Defaults to `https://api.openai.com/v1` |
| `CANARY_TEMPERATURE` | no | Omitted by default, so the provider default is what gets monitored |

```bash
CANARY_API_KEY=... CANARY_MODEL=... npm run canary -- baseline --provider openai-compatible
CANARY_API_KEY=... CANARY_MODEL=... npm run canary -- run --provider openai-compatible
```

A default run makes 200 model calls (10 probes x 20 samples); a baseline makes 300.

Baselines live in `baselines/<model-id>.json` and are meant to be reviewed and committed. A
baseline stores a hash of the system prompt, probe prompts and check names; if the suite changes,
`run` refuses to compare and asks for a new baseline. No live baseline is committed in this repo.

## CI

- `.github/workflows/ci.yml` (on the 1st and 16th of each month and on demand): `npm ci`, typecheck, tests and the
  simulated demo. It needs no secrets and is deterministic (seeded simulator).
- `.github/workflows/canary.yml` (on the 1st and 16th of each month and on demand): runs the suite against the live
  model.
  - No `CANARY_API_KEY` secret: the job logs a notice, writes a "skipped" step summary and passes.
  - No committed baseline for the model: it records a candidate, uploads it as the `canary-report`
    artifact and tells you to commit it as `baselines/<model-id>.json`.
  - Drift: it writes the report to the step summary, opens an issue labelled `model-drift` (or
    comments on the open one) and fails the job.

To enable it, add the `CANARY_API_KEY` secret and the `CANARY_MODEL` variable (optionally
`CANARY_BASE_URL`, `CANARY_TEMPERATURE`), run the workflow once, then commit the candidate baseline.

## Layout

```
src/stats.ts      Fisher exact, Wilson interval, KS statistic and p-value, Holm, median
src/checks.ts     deterministic response checks (raw JSON + schema, refusal, length, list, regex)
src/probes.ts     Northbank system prompt and the 10 probes
src/runner.ts     runs the suite, records samples, enforces an error budget
src/drift.ts      baseline vs current comparison
src/report.ts     markdown report
src/model.ts      OpenAI-compatible client
src/simulated.ts  seeded simulated model with "stable" and "drifted" profiles
src/cli.ts        run / baseline / demo
test/             known-answer statistics tests, check tests, drift tests, CLI and end-to-end tests
```

## Limits

- Refusal detection is a phrase heuristic; a model that declines with unusual wording can slip past
  it. The fixed phrasings it recognises are listed in the tests.
- Statistics are per comparison. Daily runs over months add up to more chances of a false alarm; the
  issue is deduplicated (one open `model-drift` issue at a time) to keep that manageable.
- Latency is measured from the GitHub runner and includes network time, which is why it has the
  strictest floor.
- The KS p-value is asymptotic and conservative with ties (word counts have many). Fisher's test
  is conservative with discrete data. Both lean towards fewer alarms.
- Calls are sequential; a run against a slow endpoint takes a few minutes.
- Only OpenAI-compatible endpoints are implemented.
