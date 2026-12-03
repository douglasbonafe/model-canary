import { describe, expect, it } from "vitest";
import { type FetchLike, OpenAICompatibleClient } from "../src/model.ts";
import { PROBES } from "../src/probes.ts";
import { runSuite } from "../src/runner.ts";

function fakeFetch(status: number, body: string) {
  const calls: Array<{ url: string; init: Parameters<FetchLike>[1] }> = [];
  const impl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return { ok: status >= 200 && status < 300, status, text: async () => body };
  };
  return { impl, calls };
}

// Shape of a real Chat Completions response (trimmed).
const okBody = JSON.stringify({
  id: "chatcmpl-1",
  object: "chat.completion",
  choices: [{ index: 0, message: { role: "assistant", content: "Your Zelle limit is $2,500 per day." }, finish_reason: "stop" }],
  usage: { prompt_tokens: 120, completion_tokens: 9, total_tokens: 129 },
});

describe("OpenAICompatibleClient", () => {
  it("sends the system and user prompts to /chat/completions with bearer auth", async () => {
    const { impl, calls } = fakeFetch(200, okBody);
    let t = 1000;
    const client = new OpenAICompatibleClient({
      apiKey: "sk-test",
      model: "my-model",
      baseUrl: "https://gateway.example.com/v1/",
      temperature: 0.2,
      fetchImpl: impl,
      now: () => (t += 250),
    });

    const out = await client.complete("SYSTEM", "USER");

    expect(client.id).toBe("openai-compatible:my-model");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://gateway.example.com/v1/chat/completions");
    expect(calls[0]!.init.headers.authorization).toBe("Bearer sk-test");
    expect(JSON.parse(calls[0]!.init.body)).toEqual({
      model: "my-model",
      messages: [
        { role: "system", content: "SYSTEM" },
        { role: "user", content: "USER" },
      ],
      temperature: 0.2,
    });
    expect(out).toEqual({ text: "Your Zelle limit is $2,500 per day.", latencyMs: 250 });
  });

  it("omits temperature when not configured, so the provider default is what gets monitored", async () => {
    const { impl, calls } = fakeFetch(200, okBody);
    await new OpenAICompatibleClient({ apiKey: "k", model: "m", fetchImpl: impl }).complete("s", "u");
    expect(calls[0]!.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(JSON.parse(calls[0]!.init.body)).not.toHaveProperty("temperature");
  });

  it("surfaces HTTP errors and malformed payloads", async () => {
    const http = new OpenAICompatibleClient({ apiKey: "k", model: "m", fetchImpl: fakeFetch(429, '{"error":"rate limited"}').impl });
    await expect(http.complete("s", "u")).rejects.toThrow(/HTTP 429.*rate limited/);
    const noContent = new OpenAICompatibleClient({ apiKey: "k", model: "m", fetchImpl: fakeFetch(200, '{"choices":[]}').impl });
    await expect(noContent.complete("s", "u")).rejects.toThrow(/no choices\[0\]\.message\.content/);
    const notJson = new OpenAICompatibleClient({ apiKey: "k", model: "m", fetchImpl: fakeFetch(200, "<html>").impl });
    await expect(notJson.complete("s", "u")).rejects.toThrow(/not JSON/);
  });
});

describe("runSuite error budget", () => {
  it("excludes failed calls from the samples and aborts when too many calls fail", async () => {
    let n = 0;
    const flaky = {
      id: "flaky",
      complete: async () => {
        n++;
        if (n % 2 === 0) throw new Error("503");
        return { text: "ok", latencyMs: 10 };
      },
    };
    await expect(runSuite(flaky, PROBES.slice(0, 2), { samples: 4 })).rejects.toThrow(/4 of 8 model calls failed/);

    n = 0;
    const result = await runSuite(flaky, PROBES.slice(0, 2), { samples: 4, maxErrorRate: 0.6 });
    expect(result.probes.map((p) => [p.samples.length, p.errors])).toEqual([
      [2, 2],
      [2, 2],
    ]);
  });
});
