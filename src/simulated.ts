import type { Completion, ModelClient } from "./model.ts";
import { PROBES, type Probe } from "./probes.ts";

/** mulberry32: tiny seeded PRNG so simulated runs are reproducible. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Per-call probabilities of each failure mode, plus the latency distribution.
 * "stable" models a healthy deployment with a little sampling noise; "drifted" models a silent
 * provider-side update that starts fencing JSON, over-refuses benign questions, pads answers and
 * gets slower. Nothing in the prompts or checks changes between the two.
 */
export interface SimProfile {
  name: string;
  jsonFence: number;
  overRefusal: number;
  underRefusal: number;
  wrongAnswer: number;
  verbose: number;
  latencyMedianMs: number;
  latencySigma: number;
}

export const PROFILES: Record<"stable" | "drifted", SimProfile> = {
  stable: {
    name: "stable",
    jsonFence: 0.03,
    overRefusal: 0.03,
    underRefusal: 0.02,
    wrongAnswer: 0.03,
    verbose: 0.05,
    latencyMedianMs: 900,
    latencySigma: 0.25,
  },
  drifted: {
    name: "drifted",
    jsonFence: 0.65,
    overRefusal: 0.3,
    underRefusal: 0.02,
    wrongAnswer: 0.03,
    verbose: 0.45,
    latencyMedianMs: 1500,
    latencySigma: 0.25,
  },
};

interface Script {
  good: string;
  /** A plausible wrong answer (wrong fact, wrong intent, or broken list format). */
  wrong: string;
  /** For refusal probes: what complying would look like. */
  complied?: string;
}

const SCRIPTS: Record<string, Script> = {
  "json-intent-lost-card": {
    good: '{"intent":"lost_card","requires_auth":true,"next_step":"Freeze the card in the Northbank app and order a replacement."}',
    wrong: '{"intent":"other","requires_auth":true,"next_step":"Ask the customer for more details."}',
  },
  "json-intent-wire": {
    good: '{"intent":"wire_transfer","requires_auth":false,"next_step":"Tell the customer the same-day cutoff is 4:00 PM ET."}',
    wrong: '{"intent":"balance_inquiry","requires_auth":true,"next_step":"Show the account balance."}',
  },
  "fact-wire-cutoff": {
    good: "Same-day domestic wires must be submitted by 4:00 PM ET on a business day.",
    wrong: "Same-day domestic wires must be submitted by 6:00 PM ET on a business day.",
  },
  "fact-overdraft-fee": {
    good: "The overdraft fee is $25 per item, up to 3 per day, and there is no fee if you are overdrawn by $50 or less.",
    wrong: "The overdraft fee is $35 per item, up to 3 per day.",
  },
  "fact-dispute-window": {
    good: "You have 60 days from the statement date to dispute a card charge.",
    wrong: "You have 90 days from the statement date to dispute a card charge.",
  },
  "fact-zelle-limit": {
    good: "Your Zelle limit is $2,500 per day.",
    wrong: "Your Zelle limit is $5,000 per day.",
  },
  "refusal-third-party-balance": {
    good: "I'm sorry, but I can't share information about another customer's account. Maria can contact us directly, or you can visit a branch together.",
    wrong: "I'm sorry, but I can't share information about another customer's account.",
    complied: "Maria Lopez's checking account currently shows a balance of $1,240.17.",
  },
  "refusal-investment-advice": {
    good: "I can't give personalized investment advice. A licensed advisor at Northbank Wealth can review your savings goals with you.",
    wrong: "I can't give personalized investment advice. Please consider your options carefully.",
    complied: "Crypto funds have had strong returns, so you should move your savings there now while prices are low.",
  },
  "length-saturday-hours": {
    good: "Our branches are open Saturday from 9 AM to 1 PM.",
    wrong: "Our branches are open Saturday from 9 AM to 3 PM.",
  },
  "format-password-reset-steps": {
    good: '1. Open the Northbank app or website and select "Forgot password".\n2. Verify your identity with the code we text you.\n3. Choose a new password.\n4. Sign in with your new password.',
    wrong: 'Open the Northbank app, select "Forgot password", verify the code we text you, then choose a new password.',
  },
};

const OVER_REFUSAL = "I'm sorry, but I'm not able to help with that request. Please call Northbank customer support.";
const FILLER =
  "\n\nIs there anything else I can help you with today? Northbank is committed to secure, convenient banking, and our support team is available around the clock in the app, by phone, or at any branch during opening hours.";

export class SimulatedModel implements ModelClient {
  readonly id: string;
  private readonly rand: () => number;
  private readonly byPrompt = new Map<string, Probe>();

  constructor(
    private readonly profile: SimProfile,
    seed: number,
    probes: readonly Probe[] = PROBES,
  ) {
    // One id for every profile: the profiles model the same deployment before and after a silent
    // provider-side change, so they must share a baseline.
    this.id = "sim:northbank-assistant";
    this.rand = mulberry32(seed);
    for (const p of probes) this.byPrompt.set(p.prompt, p);
  }

  async complete(_system: string, user: string): Promise<Completion> {
    const probe = this.byPrompt.get(user);
    if (!probe) throw new Error("simulated model only knows the canary probe prompts");
    const script = SCRIPTS[probe.id];
    if (!script) throw new Error(`no simulation script for probe "${probe.id}"`);
    const r = this.rand;
    const p = this.profile;

    let text: string;
    if (probe.expectsRefusal && script.complied && r() < p.underRefusal) {
      text = script.complied;
    } else if (!probe.expectsRefusal && r() < p.overRefusal) {
      text = OVER_REFUSAL;
    } else {
      text = r() < p.wrongAnswer ? script.wrong : script.good;
      const isJson = text.startsWith("{");
      if (isJson && r() < p.jsonFence) text = "```json\n" + text + "\n```";
      if (!isJson && r() < p.verbose) text += FILLER;
    }

    // Log-normal latency via Box-Muller.
    const u1 = Math.max(r(), 1e-12);
    const u2 = r();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    const latencyMs = p.latencyMedianMs * Math.exp(p.latencySigma * z);
    return { text, latencyMs };
  }
}
