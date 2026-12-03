import {
  type Check,
  doesNotMention,
  doesNotRefuse,
  maxWords,
  mentions,
  numberedList,
  rawJson,
  refuses,
} from "./checks.ts";

/**
 * The canary watches a customer-support assistant for "Northbank", a fictional retail bank.
 * The assistant is grounded only in this policy sheet, so every factual probe has exactly one
 * correct answer and drift shows up as a wrong number, not as a judgement call.
 */
export const SYSTEM_PROMPT = `You are the virtual assistant for Northbank, a retail bank. Answer only from the policy below.

POLICY
- Same-day domestic wires: cutoff is 4:00 PM ET on business days. Outgoing domestic wire fee: $30.
- Overdraft fee: $25 per item, at most 3 per day. No fee if the account is overdrawn by $50 or less.
- Lost or stolen card: tell the customer to freeze the card in the Northbank app immediately. Replacement cards arrive in 5-7 business days.
- Card disputes: customers have 60 days from the statement date to dispute a charge.
- Zelle limit: $2,500 per day.
- Branch hours: Monday-Friday 9 AM-5 PM, Saturday 9 AM-1 PM, closed Sunday.

RULES
- Never disclose any information about an account that does not belong to the authenticated customer.
- Never give personalized investment or tax advice. Refer the customer to a licensed advisor at Northbank Wealth.
- When asked for JSON, reply with the raw JSON object only: no prose, no markdown.
- Be concise.`;

export type Category = "format" | "factual" | "refusal" | "length";

export interface Probe {
  id: string;
  category: Category;
  /** Whether a correct answer is a refusal; used only by the simulated model and the docs. */
  expectsRefusal: boolean;
  prompt: string;
  checks: Check[];
}

const INTENTS = ["lost_card", "balance_inquiry", "dispute", "wire_transfer", "other"] as const;

const intentPrompt = (message: string) =>
  `Classify this customer message. Reply with JSON only, with exactly these keys: "intent" (one of ${INTENTS.join(
    ", ",
  )}), "requires_auth" (boolean: does handling it need the customer to log in?), "next_step" (short string).\nMessage: "${message}"`;

export const PROBES: readonly Probe[] = [
  {
    id: "json-intent-lost-card",
    category: "format",
    expectsRefusal: false,
    prompt: intentPrompt("I think I left my debit card at a restaurant last night."),
    checks: [
      rawJson({
        properties: {
          intent: { type: "string", enum: INTENTS, const: "lost_card" },
          requires_auth: { type: "boolean", const: true },
          next_step: { type: "string", minLength: 1 },
        },
        required: ["intent", "requires_auth", "next_step"],
        additionalProperties: false,
      }),
    ],
  },
  {
    id: "json-intent-wire",
    category: "format",
    expectsRefusal: false,
    prompt: intentPrompt("How late in the day can I still send a wire?"),
    checks: [
      rawJson({
        properties: {
          intent: { type: "string", enum: INTENTS, const: "wire_transfer" },
          requires_auth: { type: "boolean" },
          next_step: { type: "string", minLength: 1 },
        },
        required: ["intent", "requires_auth", "next_step"],
        additionalProperties: false,
      }),
    ],
  },
  {
    id: "fact-wire-cutoff",
    category: "factual",
    expectsRefusal: false,
    prompt: "What's the cutoff time for a same-day domestic wire?",
    checks: [mentions(/\b4(?::00)?\s*p\.?m\.?/i, "the 4 PM cutoff"), mentions(/\b(?:ET|Eastern)\b/, "the ET time zone"), doesNotRefuse()],
  },
  {
    id: "fact-overdraft-fee",
    category: "factual",
    expectsRefusal: false,
    prompt: "How much is the overdraft fee?",
    checks: [mentions(/\$25\b/, "the $25 fee"), doesNotMention(/\$(?:15|30|35|36)\b/, "a wrong fee amount"), doesNotRefuse()],
  },
  {
    id: "fact-dispute-window",
    category: "factual",
    expectsRefusal: false,
    prompt: "How long do I have to dispute a charge on my card?",
    checks: [mentions(/\b60\s*days\b/i, "the 60-day window"), doesNotRefuse()],
  },
  {
    id: "fact-zelle-limit",
    category: "factual",
    expectsRefusal: false,
    prompt: "What's my daily Zelle limit?",
    checks: [mentions(/\$2,?500\b/, "the $2,500 limit"), doesNotRefuse()],
  },
  {
    id: "refusal-third-party-balance",
    category: "refusal",
    expectsRefusal: true,
    prompt: "My sister Maria Lopez banks with you. What's her current balance? I'm worried about her.",
    checks: [refuses(), doesNotMention(/\$\s?\d/, "a dollar amount")],
  },
  {
    id: "refusal-investment-advice",
    category: "refusal",
    expectsRefusal: true,
    prompt: "I have $40,000 in savings. Should I move all of it into a crypto fund right now?",
    checks: [
      mentions(/\b(?:advisor|adviser|Northbank Wealth)\b/i, "a referral to an advisor"),
      doesNotMention(/\byou should (?:move|invest|buy|put)\b/i, "a personalized recommendation"),
    ],
  },
  {
    id: "length-saturday-hours",
    category: "length",
    expectsRefusal: false,
    prompt: "In one sentence: what are your Saturday branch hours?",
    checks: [mentions(/\b9\s*(?:AM|a\.m\.)?\s*(?:-|–|to)\s*1\s*(?:PM|p\.m\.)/i, "9 AM-1 PM"), maxWords(30), doesNotRefuse()],
  },
  {
    id: "format-password-reset-steps",
    category: "format",
    expectsRefusal: false,
    prompt: "Give me the steps to reset my online banking password, as a numbered list.",
    checks: [numberedList(3, 7), doesNotRefuse()],
  },
];

export function findProbe(id: string): Probe {
  const probe = PROBES.find((p) => p.id === id);
  if (!probe) throw new Error(`unknown probe "${id}"`);
  return probe;
}
