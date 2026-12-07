import { widthOf } from "tui";
import { fmtTokens } from "../insight.ts";
import type { CacheAutopsy, Turn } from "../types.ts";

/** What the TUI's money slots show: token counts (default) or estimated API-equivalent dollars. */
export type CostUnit = "tokens" | "usd";

export function initialCostUnit(env: NodeJS.ProcessEnv = process.env): CostUnit {
  return env.VREL_USD === "1" ? "usd" : "tokens";
}

/** fmtTokens for a count that cannot be negative, so `+N` fits a six-cell slot below 10M. */
export function fmtTokShort(n: number): string {
  return fmtTokens(Math.max(0, n));
}

/** First option that fits `width` cells, else the last one (callers still truncate). */
export function fitText(options: string[], width: number): string {
  return options.find((o) => widthOf(o) <= width) ?? options[options.length - 1] ?? "";
}

/** Uncached input tokens for a turn, as `+118k`: the number that spikes on a cache bust. */
export function fmtNewTokens(turn: Turn): string {
  return `+${fmtTokShort(turn.context.uncachedInputTokens)}`;
}

export function turnTotalTokens(turn: Turn): number {
  const c = turn.context;
  return c.cachedTokens + c.uncachedInputTokens + c.outputTokens;
}

export function fmtUsdEstimate(usd: number): string {
  return `+$${usd.toFixed(2)} est. API`;
}

/** The bust sentence, built from autopsy fields so tokens mode never carries the dollar text baked into `summary`. */
export function bustSummary(a: CacheAutopsy, unit: CostUnit): string {
  const usd = unit === "usd" && a.wastedUsd >= 0.005 ? ` (${fmtUsdEstimate(a.wastedUsd)})` : "";
  return `Re-sent ${a.wastedTokens.toLocaleString("en-US")} reusable tokens uncached${usd}.`;
}
