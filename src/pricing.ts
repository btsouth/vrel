// USD per million tokens, standard direct API text rates.
// platform.claude.com/docs/en/about-claude/pricing
// developers.openai.com/api/docs/pricing
// ai.google.dev/gemini-api/docs/pricing
export interface TokenPrice {
  input: number;
  cacheRead: number;
  cacheWrite5m: number;
  output: number;
}

function rate(input: number, cacheRead: number, output: number, cacheWrite5m = input): TokenPrice {
  return { input, cacheRead, cacheWrite5m, output };
}

const mythos52 = rate(8, 0.2, 40, 10);
const opus4 = rate(5, 0.5, 25, 6.25);
const oldOpus = rate(15, 1.5, 75, 18.75);
const sonnet4 = rate(3, 0.3, 15, 3.75);
const codex = rate(1.75, 0.175, 14);
const sol6 = rate(2, 0.1, 10);

export const MODEL_PRICES: Readonly<Record<string, TokenPrice>> = {
  "claude-mythos-5-2": mythos52,
  "claude-fable-5-2": mythos52,
  "claude-opus-5-5": rate(4, 0.2, 20, 5),
  "claude-opus-5": opus4,
  "claude-opus-4-8": opus4,
  "claude-opus-4-7": opus4,
  "claude-opus-4-6": opus4,
  "claude-opus-4-5": opus4,
  "claude-opus-4-1": oldOpus,
  "claude-opus-4": oldOpus,
  "claude-sonnet-5-5": rate(2, 0.1, 10, 2.5),
  "claude-sonnet-5": rate(2, 0.2, 10, 2.5),
  "claude-sonnet-4-6": sonnet4,
  "claude-sonnet-4-5": sonnet4,
  "claude-sonnet-4": sonnet4,
  "claude-haiku-5-5": rate(0.1, 0.01, 0.5, 0.125),
  "claude-haiku-4-5": rate(1, 0.1, 5, 1.25),
  "gpt-6.2-astra": rate(8, 0.4, 40),
  "gpt-6.2-sol": sol6,
  "gpt-6.1-sol": sol6,
  "gpt-6-sol": rate(2, 0.2, 10),
  "gpt-5.6-sol": rate(4, 0.4, 20),
  "gpt-5.5": rate(5, 0.5, 30),
  "gpt-5.4": rate(2.5, 0.25, 15),
  "gpt-5.4-mini": rate(0.75, 0.075, 4.5),
  "gpt-5.4-nano": rate(0.2, 0.02, 1.25),
  "gpt-5.3-codex": codex,
  "gpt-5.2-codex": codex,
  "gpt-5.2": codex,
  "gpt-5.1-codex": rate(1.25, 0.125, 10),
  "gpt-5.1-codex-max": rate(1.25, 0.125, 10),
  "gpt-5.1-codex-mini": rate(0.25, 0.025, 2),
  "gpt-5.1": rate(1.25, 0.125, 10),
  "gpt-5-codex": rate(1.25, 0.125, 10),
  "gpt-5": rate(1.25, 0.125, 10),
  "gpt-5-mini": rate(0.25, 0.025, 2),
  "gpt-5-nano": rate(0.05, 0.005, 0.4),
  "gpt-4.1": rate(2, 0.5, 8),
  "gpt-4.1-mini": rate(0.4, 0.1, 1.6),
  "gpt-4.1-nano": rate(0.1, 0.025, 0.4),
  "gpt-4o": rate(2.5, 1.25, 10),
  "gpt-4o-mini": rate(0.15, 0.075, 0.6),
  "gemini-4-argon": rate(4, 0.2, 20),
  "gemini-4-hydrogen": rate(1.5, 0.075, 7.5),
  "gemini-3.8-flash": rate(1.5, 0.15, 7.5),
  "gemini-4-neon": rate(3, 0.15, 15),
  "gemini-3.1-pro-preview": rate(2, 0.2, 12),
  "gemini-3.1-pro-preview-customtools": rate(2, 0.2, 12),
  "gemini-3.1-flash-lite": rate(0.25, 0.025, 1.5),
  "gemini-3-pro-preview": rate(2, 0.2, 12),
  "gemini-3-flash-preview": rate(0.5, 0.05, 3),
  "gemini-2.5-pro": rate(1.25, 0.125, 10),
  "gemini-2.5-flash": rate(0.3, 0.03, 2.5),
  "gemini-2.5-flash-lite": rate(0.1, 0.01, 0.4),
};

export interface BillableTokens {
  uncachedInputTokens: number;
  cachedTokens: number;
  cacheWriteTokens?: number;
  cacheWrite1hTokens?: number;
  outputTokens: number;
}

export function getModelPrice(model: string, inputTokens = 0): TokenPrice | undefined {
  const base = model.toLowerCase().replace(/^models\//, "")
    .replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2}|latest)$/, "")
    .replace(/^(claude-[a-z]+-\d+)\.(\d+)$/, "$1-$2");
  const lookup = (key: string): TokenPrice | undefined => {
    if (key === "claude-haiku-5-5" && inputTokens > 100_000) return rate(0.5, 0.05, 2.5, 0.625);
    if (inputTokens > 200_000) {
      // Legacy 1M beta rates for Sonnet 4 and 4.5. Sonnet 4.6 bills at standard rates.
      if (key === "claude-sonnet-4" || key === "claude-sonnet-4-5") return rate(6, 0.6, 22.5, 7.5);
      if (key === "gemini-2.5-pro") return rate(2.5, 0.25, 15);
      if (key === "gemini-3.1-pro-preview" || key === "gemini-3.1-pro-preview-customtools" ||
          key === "gemini-3-pro-preview") return rate(4, 0.4, 18);
    }
    return Object.hasOwn(MODEL_PRICES, key) ? MODEL_PRICES[key] : undefined;
  };
  const exact = lookup(base);
  if (exact) return exact;
  const withoutEffort = base.replace(/-(?:low|medium|high|xhigh|max|ultra)$/, "");
  if (withoutEffort !== base) {
    const stripped = lookup(withoutEffort);
    if (stripped) return stripped;
  }
  const orch = /^gemini-pro-orchestrator-(neon|argon|hydrogen)$/.exec(withoutEffort);
  if (orch && orch[1]) return lookup(`gemini-4-${orch[1]}`);
  return undefined;
}

// uncachedInputTokens includes cache writes. outputTokens includes thinking where billed.
export function estimateTurnCost(model: string, tokens: BillableTokens): number {
  const price = getModelPrice(model, tokens.uncachedInputTokens + tokens.cachedTokens);
  if (!price) return 0;
  const writes = Math.min(tokens.uncachedInputTokens, tokens.cacheWriteTokens ?? 0);
  const hourWrites = Math.min(writes, tokens.cacheWrite1hTokens ?? 0);
  return (
    (tokens.uncachedInputTokens - writes) * price.input +
    (writes - hourWrites) * price.cacheWrite5m +
    hourWrites * price.input * 2 +
    tokens.cachedTokens * price.cacheRead +
    tokens.outputTokens * price.output
  ) / 1_000_000;
}

export function estimateCacheBustWasteUsd(
  model: string, missingTokens: number, writes = 0, hourWrites = 0, inputTokens = missingTokens,
): number {
  const price = getModelPrice(model, inputTokens);
  if (!price || missingTokens <= 0) return 0;
  const written = Math.min(missingTokens, writes);
  const writtenForHour = Math.min(written, hourWrites);
  return (
    (missingTokens - written) * (price.input - price.cacheRead) +
    (written - writtenForHour) * (price.cacheWrite5m - price.cacheRead) +
    writtenForHour * (2 * price.input - price.cacheRead)
  ) / 1_000_000;
}

export function estimateUncachedCost(model: string, tokens: BillableTokens): number {
  const totalIn = tokens.uncachedInputTokens + tokens.cachedTokens;
  const price = getModelPrice(model, totalIn);
  if (!price) return 0;
  return (totalIn * price.input + tokens.outputTokens * price.output) / 1_000_000;
}

/**
 * Net prompt-cache savings: what the turn would have cost with zero caching
 * minus its actual cost (which already includes any 5m or 1h cache-write premiums).
 */
export function estimateCacheSavingsUsd(model: string, tokens: BillableTokens, actualCostUsd: number): number {
  if (tokens.cachedTokens <= 0 && actualCostUsd <= 0) return 0;
  const uncached = estimateUncachedCost(model, tokens);
  if (uncached <= 0) return 0;
  return uncached - actualCostUsd;
}

/** The model name a turn gets when its transcript names none (UNKNOWN_MODEL in cache-diff.ts). */
export const UNKNOWN_MODEL_NAME = "Unknown model";

/** A Claude session has a 200k or a 1M context window, and nothing Claude Code writes says which one. Current models
 * (Opus 4.7 and later, Sonnet 5 and later, Haiku 5.5, Fable) run with 1M by default; Opus 4.6 and Sonnet 4.6 need the
 * [1m] variant, and CLAUDE_CODE_DISABLE_1M_CONTEXT or a gateway can hold any model at 200k. */
export const CLAUDE_BASE_WINDOW = 200_000;
export const CLAUDE_LARGE_WINDOW = 1_000_000;

/** What transcripts show about one agent's use of one model: the evidence a context window is decided from. */
export interface WindowEvidence {
  /** Largest prompt sent to the model (input plus cache reads). */
  peakTokens: number;
  /** Smallest context size at which the agent compacted the history on its own; 0 when it never did. */
  autoCompactAt: number;
}

/** How a context window is known: recorded in the transcript, shown by this session's own requests, or the model's
 * own default where it has only one (claudeDefaultWindow). Not known is window 0. One session never decides another's
 * window: for the models that come in two sizes the id does not say which one an account has, so two sessions on the
 * same model can have different ones. */
export type WindowSource = "recorded" | "session" | "model";

/**
 * The window a Claude model has by default, 0 when the model id does not decide it. Fable and Mythos, Opus 4.7 and
 * later, Sonnet 5 and later and Haiku 5.5 run with 1M by default, with no [1m] variant to select
 * (code.claude.com/docs/en/model-config). Opus 4.6 and Sonnet 4.6 are 200k or 1M depending on the variant, which no
 * transcript records, so they stay unknown. A session held at 200k (CLAUDE_CODE_DISABLE_1M_CONTEXT, or a gateway)
 * shows it by compacting at or below 200k, and that evidence is used before this default.
 */
export function claudeDefaultWindow(model: string): number {
  const m = /^claude-(fable|mythos|opus|sonnet|haiku)-(\d+)(?:[-.](\d{1,2}))?(?![0-9])/.exec(model.toLowerCase().replace(/^models\//, ""));
  if (!m) return 0;
  const family = m[1]!;
  const major = Number(m[2]);
  const minor = Number(m[3] ?? 0);
  const atLeast = (maj: number, min: number): boolean => major > maj || (major === maj && minor >= min);
  if (family === "fable" || family === "mythos") return CLAUDE_LARGE_WINDOW;
  if (family === "opus") return atLeast(4, 7) ? CLAUDE_LARGE_WINDOW : 0;
  if (family === "sonnet") return atLeast(5, 0) ? CLAUDE_LARGE_WINDOW : 0;
  return atLeast(5, 5) ? CLAUDE_LARGE_WINDOW : 0;
}

export function isClaudeModel(model: string): boolean {
  return model.toLowerCase().replace(/^models\//, "").startsWith("claude-");
}

/**
 * A Claude model's window from evidence, 0 when the evidence does not decide it. A prompt above 200k proves the 1M
 * window; Claude Code compacting on its own at or below 200k shows the 200k one (with the 1M window it compacts near
 * 400k by default, or wherever /autocompact is set). On the machine this was written on, every automatic compaction
 * fired above 300k and none at or below 200k, so only the first rule has been seen in real transcripts. Other models' windows come only from the transcript's own
 * record (Codex writes model_context_window); Gemini CLI and Antigravity write none, so theirs are unknown.
 */
export function claudeWindowFrom(evidence: WindowEvidence | undefined): number {
  if (!evidence) return 0;
  if (evidence.peakTokens > CLAUDE_BASE_WINDOW) return CLAUDE_LARGE_WINDOW;
  if (evidence.autoCompactAt > 0 && evidence.autoCompactAt <= CLAUDE_BASE_WINDOW) return CLAUDE_BASE_WINDOW;
  return 0;
}
