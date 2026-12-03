export interface Completion {
  text: string;
  latencyMs: number;
}

export interface ModelClient {
  /** Stable identifier used to pick the baseline file, e.g. "openai-compatible:gpt-4o-mini". */
  readonly id: string;
  complete(system: string, user: string): Promise<Completion>;
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface OpenAICompatibleOptions {
  apiKey: string;
  model: string;
  baseUrl?: string;
  temperature?: number;
  fetchImpl?: FetchLike;
  now?: () => number;
}

/**
 * Client for any OpenAI-compatible Chat Completions endpoint (OpenAI itself, or a gateway /
 * self-hosted server that speaks the same API). The model is called exactly as production
 * would call it; the canary never changes the prompt between runs.
 */
export class OpenAICompatibleClient implements ModelClient {
  readonly id: string;
  private readonly url: string;

  constructor(private readonly opts: OpenAICompatibleOptions) {
    const base = (opts.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.url = `${base}/chat/completions`;
    this.id = `openai-compatible:${opts.model}`;
  }

  async complete(system: string, user: string): Promise<Completion> {
    const fetchImpl = this.opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    const now = this.opts.now ?? (() => performance.now());
    const body: Record<string, unknown> = {
      model: this.opts.model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    };
    if (this.opts.temperature !== undefined) body.temperature = this.opts.temperature;

    const started = now();
    const res = await fetchImpl(this.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.opts.apiKey}` },
      body: JSON.stringify(body),
    });
    const raw = await res.text();
    const latencyMs = now() - started;
    if (!res.ok) throw new Error(`model call failed with HTTP ${res.status}: ${raw.slice(0, 300)}`);

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("model response was not JSON");
    }
    const content = (parsed as { choices?: Array<{ message?: { content?: unknown } }> }).choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new Error("model response had no choices[0].message.content string");
    return { text: content, latencyMs };
  }
}
