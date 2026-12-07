import { redactSecrets } from "./bundle.ts";
import { fmtTokens, primaryArg } from "./insight.ts";
import type { ContextBlock, ContextSource, ProviderKind, Turn } from "./types.ts";

/**
 * Where the context went: what each request's prompt is made of.
 *
 * The method is the same for every agent. For two consecutive requests on one chain, the difference of their
 * prompt totals is exactly the tokens of what was appended between them, so every step's total is measured.
 * Inside a step, the previous response is sized from its measured output tokens and everything else appended
 * (tool results, prompts, attachments, images) is split by text length. Totals are measured; splits are estimates.
 */

/**
 * Characters per token for (provider, source). Fitted on real sessions in December 2026 (Claude Opus 5.5 and
 * Mythos 5.2, Codex gpt-6.2, Antigravity). They only decide the split inside a step that appended several kinds of
 * text; every step's total comes from the provider's usage numbers.
 */
export function charsPerToken(provider: ProviderKind, source: ContextSource): number {
  if (provider === "openai") return 3.8;
  if (provider === "gemini") return 2.6;
  if (source === "toolResult") return 2.4;
  if (source === "toolCall") return 2.48;
  if (source === "prompt" || source === "compaction") return 2.51;
  if (source === "reply" || source === "thinking") return 3.08;
  return 2.66;
}

/** Tokens per image, measured from growth steps that appended one image. */
export function imageTokens(provider: ProviderKind): number {
  if (provider === "openai") return 888;
  if (provider === "gemini") return 1_099;
  return 1_550;
}
/** Blocks at least this large keep a label and can be listed as a heaviest item. */
export const LABEL_MIN_TOKENS = 2_000;
const LABEL_CHARS = 80;
/** A block that is at least this share of its step is reported as measured. */
const MEASURED_SHARE = 0.9;

/** Something appended to a prompt, recorded by the transcript loader as a size, without its text. */
export interface SizeEntry {
  source: ContextSource;
  name?: string;
  chars: number;
  images?: number;
  /** Tool call arguments (already a redacted preview), used for the label of a large block. */
  args?: string;
  /** The file a memory entry was read from, where the transcript records it. */
  path?: string;
}

/** One model request as the loader recorded it. */
export interface ContextStep {
  /** The whole prompt of the request in tokens (uncached input + cache reads + cache writes); 0 when unknown. */
  total: number;
  outputTokens: number;
  /** Reasoning tokens inside outputTokens, where the provider reports them. */
  thinkingTokens: number;
  /** Appended before this request. */
  input: SizeEntry[];
  /** This response's visible output (reply text, tool call arguments, and reasoning text where it is not counted). */
  output: SizeEntry[];
  /** Claude: the system prompt and tool definitions recorded for this request. */
  startup?: SizeEntry[];
  /** A compaction was recorded before this request. */
  compactedBefore?: boolean;
  model?: string;
}

export interface ContextStepResult {
  added: ContextBlock[];
  growth: number;
  chainStart: boolean;
  /** The model changed: what was carried is the same text counted by another tokenizer, scaled by this factor. */
  rescale?: number;
  /** The conversation the request continues (Turn.contextThread); 0 for the first. */
  thread: number;
}

/** A model switch that keeps the conversation can change token counts by a tokenizer ratio; beyond this it is not that. */
const RESCALE_MIN = 0.5;
const RESCALE_MAX = 2;

/**
 * Whether a request on another model than the previous request can continue that conversation (a mid-thread model
 * switch) rather than start its own (a worker's or side model's first call). A switch re-sends the whole history plus
 * what was appended, counted by the new model's tokenizer: real switches between model families were measured at
 * 0.92 to 0.93 of the previous prompt (December 2026), so a prompt of less than RESCALE_MIN of it is a new
 * conversation. computeContextSteps decides chain starts with this, and the cache autopsy (sessions.ts) takes a
 * model's first call that starts a chain as a new conversation, never a bust.
 */
export function continuesAfterModelChange(previousTotal: number, total: number): boolean {
  return total >= previousTotal * RESCALE_MIN;
}

export interface ContextStepOptions {
  /** The first request is the real start of the session (not the first request of a window read from the tail). */
  sessionStart: boolean;
}

const STARTUP_SOURCES: ReadonlySet<ContextSource> = new Set<ContextSource>(["startup", "system", "toolDefs", "memory", "injected"]);

/** Sources that make up start-up context when they arrive with the first request. */
export function isStartupSource(source: ContextSource): boolean {
  return STARTUP_SOURCES.has(source);
}

interface Draft {
  source: ContextSource;
  name?: string;
  tokens: number;
  measured: boolean;
  args?: string;
  path?: string;
}

function newDraft(source: ContextSource, name: string | undefined, tokens: number, measured: boolean, args: string | undefined, path?: string): Draft {
  return { source, name, tokens, measured, args, path };
}

function rawTokens(provider: ProviderKind, entry: SizeEntry): number {
  return entry.chars / charsPerToken(provider, entry.source) + (entry.images ?? 0) * imageTokens(provider);
}

function labelFor(args: string): string {
  // Redact the whole argument before cutting it, so a secret straddling the cut cannot leave its prefix behind.
  const line = primaryArg(redactSecrets(args), 400);
  return line.length > LABEL_CHARS ? `${line.slice(0, LABEL_CHARS - 1)}…` : line;
}

/**
 * Every object that reaches JSON is built as a literal with all of its keys in declaration order: scriptc fixes one
 * key order per type, and Node would otherwise list keys added later at the end (AGENTS.md rule 8).
 */
function newBlock(source: ContextSource, name: string | undefined, tokens: number, measured: boolean, label: string | undefined, path?: string): ContextBlock {
  return { source, name: name || undefined, tokens, measured, label, path: path || undefined };
}

/**
 * Rounds drafts to whole tokens that sum exactly to `target` (the rounding remainder goes to the largest block that
 * is not a merge), merges small blocks of the same kind while the merge stays below the item size, and labels large
 * ones. A merge of several small blocks never reaches LABEL_MIN_TOKENS, so it is never listed as one heaviest item.
 * Written without maps or sorting: it runs once per request over a whole week of sessions.
 */
function finish(drafts: Draft[], target: number): ContextBlock[] {
  const out: ContextBlock[] = [];
  if (target <= 0) return out;
  const merged: ContextBlock[] = [];
  let rounded = 0;
  let biggestDraft: Draft | undefined;
  for (const d of drafts) {
    if (!(d.tokens > 0)) continue;
    if (!biggestDraft || d.tokens > biggestDraft.tokens) biggestDraft = d;
    // The epsilon keeps 99.99999 (380 characters / 3.8) from rounding down to 99.
    const tokens = Math.floor(d.tokens + 1e-6);
    if (tokens <= 0) continue;
    rounded += tokens;
    let block: ContextBlock | undefined;
    if (tokens < LABEL_MIN_TOKENS) {
      const name = d.name || undefined;
      for (const b of out) {
        if (b.label === undefined && b.tokens + tokens < LABEL_MIN_TOKENS && b.source === d.source && b.name === name && b.path === (d.path || undefined)) {
          block = b;
          break;
        }
      }
      if (block) {
        block.tokens += tokens;
        block.measured = false;
        if (merged.indexOf(block) < 0) merged.push(block);
      }
    }
    if (!block) {
      const label = tokens >= LABEL_MIN_TOKENS && d.args ? labelFor(d.args) : "";
      block = newBlock(d.source, d.name, tokens, d.measured, label || undefined, d.path);
      out.push(block);
    }
  }
  let biggest: ContextBlock | undefined;
  for (const b of out) if (merged.indexOf(b) < 0 && (!biggest || b.tokens > biggest.tokens)) biggest = b;
  if (!biggest) for (const b of out) if (!biggest || b.tokens > biggest.tokens) biggest = b;
  const rest = target - rounded;
  if (rest > 0) {
    if (biggest) biggest.tokens += rest;
    else if (biggestDraft) out.push(newBlock(biggestDraft.source, biggestDraft.name, rest, biggestDraft.measured, undefined, biggestDraft.path));
  } else if (rest < 0 && biggest) {
    biggest.tokens = Math.max(0, biggest.tokens + rest);
  }
  return out;
}

function toDrafts(provider: ProviderKind, entries: SizeEntry[], scale: number): Draft[] {
  const out: Draft[] = [];
  for (const e of entries) out.push(newDraft(e.source, e.name, rawTokens(provider, e) * scale, false, e.args, e.path));
  return out;
}

function markMeasured(drafts: Draft[], stepTokens: number): void {
  if (stepTokens <= 0) return;
  for (const d of drafts) if (d.tokens >= MEASURED_SHARE * stepTokens) d.measured = true;
}

function sum(drafts: Draft[]): number {
  let total = 0;
  for (const d of drafts) total += d.tokens;
  return total;
}

/**
 * The previous response, sized from its measured output tokens. Reasoning is carried into later requests by every
 * agent checked: Claude Code (`clear_thinking ... keep: all` on every request) and Codex. For Codex this was checked
 * at 238 user-turn boundaries over 7 days of rollouts, with each response's usage taken from its
 * `token_usage_record` (the `event_msg/token_count` of the same response is written after the tool output that
 * belongs to the next request, so anchoring on it shifts that output one step late): growth / (previous output
 * tokens including reasoning + new text at 3.8 characters per token) has median 0.96, and where the previous turn
 * held at least 3k tokens of earlier reasoning (68 boundaries) the growth shows none of it leaving (median 0.00 of
 * that reasoning missing).
 *
 * `measured` is set only where a recorded count sizes the block on its own: reasoning from the reported reasoning
 * tokens, and a visible output that is one block or at least 90% one block. Splitting the rest by characters is an
 * estimate.
 */
function outputDrafts(prev: ContextStep): Draft[] {
  const out: Draft[] = [];
  const counted = prev.thinkingTokens > 0;
  const thinking = counted ? Math.min(prev.thinkingTokens, prev.outputTokens) : 0;
  if (thinking > 0) out.push(newDraft("thinking", undefined, thinking, true, undefined));
  const rest = prev.outputTokens - thinking;
  if (rest <= 0) return out;
  // Reasoning text stands in for its token count only where the provider reports no count.
  const visible = prev.output.filter((e) => e.chars > 0 && (!counted || e.source !== "thinking"));
  let chars = 0;
  for (const e of visible) chars += e.chars;
  if (chars <= 0) {
    out.push(newDraft("reply", undefined, rest, true, undefined));
    return out;
  }
  for (const e of visible) out.push(newDraft(e.source, e.name, (rest * e.chars) / chars, e.chars >= MEASURED_SHARE * chars, e.args));
  return out;
}

/** Caps the output blocks at `limit`; a capped size is no longer the recorded count, so none of them is measured. */
function capOutput(out: Draft[], limit: number): void {
  const total = sum(out);
  if (total <= limit) return;
  for (const d of out) {
    d.tokens = total > 0 ? (d.tokens * limit) / total : 0;
    d.measured = false;
  }
}

/**
 * Splits each request's measured growth into blocks. Returns one result per step; steps without a prompt total
 * get undefined, and what they appended is carried into the next priced step.
 */
export function computeContextSteps(steps: ContextStep[], provider: ProviderKind, options: ContextStepOptions): Array<ContextStepResult | undefined> {
  const results: Array<ContextStepResult | undefined> = [];
  let pending: SizeEntry[] = [];
  let startupBlocks: ContextBlock[] = [];
  // Models that take turns can each hold a conversation of their own (a lead and its worker). The rule is the one the
  // cache autopsy uses for baselines (sessions.ts): a model's first request that starts a new chain
  // (continuesAfterModelChange) opens its own conversation; one that continues the prompt joins the previous
  // request's. When a model comes back after another conversation's requests, its growth is measured against its own
  // conversation's last request, and a compaction recorded in between starts that conversation again.
  const threads: Array<{ prev: ContextStep; total: number; at: number }> = [];
  const threadOfModel = new Map<string, number>();
  let current = -1;
  let compactionAt = -1;

  for (let k = 0; k < steps.length; k++) {
    const step = steps[k]!;
    if (step.compactedBefore) compactionAt = k;
    if (!(step.total > 0)) {
      // Unpriced response: its inputs and visible output reach the prompt of the next priced request as text.
      for (const e of step.input) pending.push(e);
      for (const e of step.output) pending.push(e);
      results.push(undefined);
      continue;
    }
    const input = pending.length > 0 ? pending.concat(step.input) : step.input;
    pending = [];
    const T = step.total;
    const done = (thread: number, added: ContextBlock[], growth: number, chainStart: boolean, rescale?: number): void => {
      results.push({ added, growth, chainStart, rescale, thread });
      threads[thread] = { prev: step, total: T, at: k };
      if (step.model && !threadOfModel.has(step.model)) threadOfModel.set(step.model, thread);
      current = thread;
    };

    if (current < 0) {
      const added = options.sessionStart ? sessionStart(provider, step, input, T) : windowStart(provider, input, T);
      if (options.sessionStart) startupBlocks = added.filter((b) => isStartupSource(b.source));
      done(0, added, T, true);
      continue;
    }

    const own = step.model ? threadOfModel.get(step.model) : undefined;
    const thread = own !== undefined ? own : current;
    const base = threads[thread]!;
    const prev = base.prev;
    const prevTotal = base.total;
    // Returning to its own conversation after another one's requests: a compaction since its last request replaced it.
    const compacted = step.compactedBefore === true || (thread !== current && compactionAt > base.at);

    const otherModel = Boolean(step.model) && Boolean(prev.model) && step.model !== prev.model;
    const modelChanged = !compacted && otherModel;
    // A new model whose first request does not continue the prompt opens its own conversation; after a compaction the
    // prompt shrank anyway, so which conversation it continues is not known and it gets its own as well.
    if (otherModel && own === undefined && (compacted || !continuesAfterModelChange(prevTotal, T))) {
      done(threads.length, laterChainStart(provider, input, T, startupBlocks, compacted), T, true);
      continue;
    }
    if (modelChanged) {
      // Another model counts the same history with another tokenizer, so the difference of totals is not growth.
      // Size what was appended from text, and scale everything carried by what remains.
      // The previous response is sized from its output tokens, as in a normal step; the rest from text.
      const appended = outputDrafts(prev).concat(toDrafts(provider, input, 1));
      for (const d of appended) d.measured = false;
      const a = sum(appended);
      const factor = (T - a) / prevTotal;
      if (factor >= RESCALE_MIN && factor <= RESCALE_MAX) {
        const growth = Math.max(0, T - Math.round(prevTotal * factor));
        for (const d of appended) d.tokens = a > 0 ? (d.tokens * growth) / a : 0;
        done(thread, finish(appended, growth), growth, false, (T - growth) / prevTotal);
        continue;
      }
    }
    const growth = T - prevTotal;
    if (compacted || growth < 0) {
      done(thread, laterChainStart(provider, input, T, startupBlocks, compacted), T, true);
      continue;
    }
    let added: ContextBlock[] = [];
    if (growth > 0) {
      const out = outputDrafts(prev);
      capOutput(out, growth);
      const g2 = Math.max(0, growth - sum(out));
      const raw = toDrafts(provider, input, 1);
      const r = sum(raw);
      const extra: Draft[] = [];
      if (r <= 0) {
        if (g2 > 0) extra.push(newDraft("other", undefined, g2, false, undefined));
      } else {
        const f = g2 / r;
        if (f >= 0.5 && f <= 2) {
          for (const d of raw) d.tokens *= f;
          for (const d of raw) if (d.tokens >= MEASURED_SHARE * g2) d.measured = true;
        } else if (f > 2) {
          for (const d of raw) d.tokens *= 2;
          extra.push(newDraft("other", undefined, g2 - 2 * r, false, undefined));
        } else {
          for (const d of raw) d.tokens *= f;
        }
      }
      const drafts = out.concat(raw, extra);
      added = finish(drafts, growth);
    }
    done(thread, added, growth, false);
  }
  return results;
}

/** Entries that belong to start-up context when the transcript records their parts (Claude). */
function splitStartup(step: ContextStep, input: SizeEntry[]): { parts: SizeEntry[]; rest: SizeEntry[] } | undefined {
  if (!step.startup || step.startup.length === 0) return undefined;
  const parts = step.startup.slice();
  const rest: SizeEntry[] = [];
  for (const e of input) {
    if (e.source === "memory" || e.source === "injected") parts.push(e);
    else rest.push(e);
  }
  return { parts, rest };
}

function sessionStart(provider: ProviderKind, step: ContextStep, input: SizeEntry[], T: number): ContextBlock[] {
  const split = splitStartup(step, input);
  // Without recorded parts, harness messages that arrive with the first prompt are part of the combined number.
  const rest = split ? split.rest : input.filter((e) => !isStartupSource(e.source));
  const promptDrafts = toDrafts(provider, rest, 1);
  const p = sum(promptDrafts);
  if (p > T) for (const d of promptDrafts) d.tokens = (d.tokens * T) / p;
  const startup = Math.max(0, T - sum(promptDrafts));
  let startupDrafts: Draft[];
  if (split) {
    const parts = toDrafts(provider, split.parts, 1);
    const q = sum(parts);
    if (q > 0) for (const d of parts) d.tokens = (d.tokens * startup) / q;
    startupDrafts = q > 0 ? parts : [newDraft("startup", undefined, startup, false, undefined)];
  } else {
    startupDrafts = [newDraft("startup", undefined, startup, false, undefined)];
  }
  const drafts = startupDrafts.concat(promptDrafts);
  markMeasured(drafts, T);
  return finish(drafts, T);
}

function windowStart(provider: ProviderKind, input: SizeEntry[], T: number): ContextBlock[] {
  const raw = toDrafts(provider, input, 1);
  const r = sum(raw);
  if (r > T) for (const d of raw) d.tokens = (d.tokens * T) / r;
  const drafts: Draft[] = raw.slice();
  drafts.push(newDraft("other", EARLIER, Math.max(0, T - sum(raw)), false, undefined));
  markMeasured(drafts, T);
  return finish(drafts, T);
}

/**
 * The first request of a later chain. What is carried over from the session start depends on what the step attaches
 * again. Claude Code re-attaches its start-up attachments after a compaction (memory files, skill, subagent and
 * deferred tool listings, environment: 98 to 99 of 99 compactions in 7 days of real transcripts), and the request
 * then holds the system prompt and tool definitions plus what was appended since the boundary (median residual
 * -0.3% of the request, p10 -4.5%, p90 +4.9%), so a compaction carries only the system prompt and tool definitions
 * (or the combined start-up block where it was not split); whatever else the step does not attach is in the
 * `compaction` remainder. A chain start without a compaction (a history edit keeps the head of the conversation)
 * also carries the start-up memory and injected blocks the step does not attach again.
 */
function laterChainStart(provider: ProviderKind, input: SizeEntry[], T: number, startup: ContextBlock[], compacted: boolean): ContextBlock[] {
  const raw = toDrafts(provider, input, 1);
  const r = sum(raw);
  if (r > T) for (const d of raw) d.tokens = (d.tokens * T) / r;
  let avail = Math.max(0, T - sum(raw));
  const rest = newDraft(compacted ? "compaction" : "other", undefined, avail, false, undefined);
  const sized: Draft[] = raw.concat([rest]);
  const copies: Draft[] = [];
  for (const b of startup) {
    if (b.source === "memory" || b.source === "injected") {
      if (compacted) continue;
      let again = false;
      for (const e of input) {
        if (e.source === b.source && (e.name || undefined) === b.name && (e.path || undefined) === b.path) {
          again = true;
          break;
        }
      }
      if (again) continue;
    }
    copies.push(newDraft(b.source, b.name, b.tokens, false, undefined, b.path));
  }
  const s = sum(copies);
  if (s > avail) for (const d of copies) d.tokens = (d.tokens * avail) / s;
  avail = Math.max(0, avail - sum(copies));
  rest.tokens = avail;
  // Copies keep the size measured at the session start; they are not sized by this step.
  markMeasured(sized, T);
  return finish(copies.concat(sized), T);
}

/** Name of the `other` block that stands for turns before a window read from the end of a large transcript. */
export const EARLIER = "earlier";

export interface ContextShare {
  source: ContextSource;
  name?: string;
  /** The file, for a memory file whose path the transcript records; one share per file. */
  path?: string;
  tokens: number;
  /** At least 90% of these tokens come from measured blocks. */
  measured: boolean;
}

/** Declared flat rather than extending ContextShare, so its key order is the same natively and under Node. */
export interface ContextItem {
  source: ContextSource;
  name?: string;
  path?: string;
  /** Size when the block entered the context (rescaled sizes after a model switch are not shown here). */
  tokens: number;
  measured: boolean;
  /** Turn number (Turn.index) the block entered on. */
  turn: number;
  label?: string;
  /** Counted requests that carried the block. */
  requests: number;
  carryTokens: number;
  /**
   * Estimate: the part of carryTokens on the cached side of the requests that carried it, apportioned per request by
   * that request's own share of cache reads.
   */
  carryCachedTokens: number;
  /** Still in the latest request's prompt. */
  inWindow: boolean;
}

export interface ContextStartup {
  tokens: number;
  /** The parts come from recorded text (Claude); otherwise one combined number. */
  split: boolean;
  parts: ContextShare[];
  /** Tokens the start-up blocks (and their copies after compactions) took over every counted request. */
  carryTokens: number;
  /** Estimate: the part of carryTokens on the cached side of its requests (see ContextItem.carryCachedTokens). */
  carryCachedTokens: number;
  /** The first request carried no earlier conversation (not a resumed or forked session). */
  freshStart: boolean;
}

export interface ContextReport {
  /** The latest request's prompt total. */
  windowTokens: number;
  /** What the latest request is made of. */
  composition: ContextShare[];
  /** All input tokens of the counted requests, by what was being read. Sums to the sum of their totals. */
  input: ContextShare[];
  inputTokens: number;
  /** Blocks that entered after start-up, by tokens times the requests that carried them. */
  heaviest: ContextItem[];
  /** Set when the first request with a breakdown is the real start of the session. */
  startup?: ContextStartup;
  /** Input tokens vrel could not attribute to any source. */
  unattributedTokens: number;
  /** Set when the turns before the loaded window were not itemised: the part of the first loaded request they explain. */
  earlierTokens?: number;
}

export interface ContextReportOptions {
  /** Which requests count toward `input`, `heaviest` and carry; all by default. Blocks are still tracked across all. */
  counted?: (turn: Turn) => boolean;
  /** Number of heaviest items to list. */
  heaviest?: number;
}

function requestTotal(turn: Turn): number {
  return turn.context.cachedTokens + turn.context.uncachedInputTokens;
}

/** Heaviest order: most carried first, then the larger block, then the earlier turn. */
function ranksBefore(a: ContextItem, b: ContextItem): boolean {
  if (a.carryTokens !== b.carryTokens) return a.carryTokens > b.carryTokens;
  if (a.tokens !== b.tokens) return a.tokens > b.tokens;
  return a.turn < b.turn;
}

interface KeyState {
  /** The conversation (Turn.contextThread) whose requests carry these blocks. */
  thread: number;
  source: ContextSource;
  name: string | undefined;
  path: string | undefined;
  startup: boolean;
  live: number;
  weighted: number;
  liveMeasured: number;
  weightedMeasured: number;
  /** Sum of tokens * cachedPrefix[entry], for the cached side of the carry. */
  weightedCached: number;
  carry: number;
  carryMeasured: number;
  carryCached: number;
}

/** A block large enough to be a heaviest item, followed one by one. */
interface Tracked {
  thread: number;
  block: ContextBlock;
  /** Current size; differs from block.tokens after a model switch rescaled the carried context. */
  tokens: number;
  start: number;
  firstStart: number;
  turn: number;
  /** Carry already counted before the last rescale. */
  carried: number;
  carriedCached: number;
}

interface Acc {
  source: ContextSource;
  name: string | undefined;
  path: string | undefined;
  tokens: number;
  measuredTokens: number;
}

function addShare(map: Map<string, Acc>, source: ContextSource, name: string | undefined, tokens: number, measured: boolean, path?: string): void {
  const key = `${source}\u0000${name ?? ""}\u0000${path ?? ""}`;
  let acc = map.get(key);
  if (!acc) {
    acc = { source, name: name || undefined, path: path || undefined, tokens: 0, measuredTokens: 0 };
    map.set(key, acc);
  }
  acc.tokens += tokens;
  if (measured) acc.measuredTokens += tokens;
}

function sharesOf(map: Map<string, Acc>): ContextShare[] {
  const out: ContextShare[] = [];
  for (const acc of map.values()) {
    if (acc.tokens <= 0) continue;
    out.push({ source: acc.source, name: acc.name, path: acc.path, tokens: acc.tokens, measured: acc.measuredTokens >= MEASURED_SHARE * acc.tokens });
  }
  // Plain comparison, not localeCompare: ties must order the same under Node and in the native binary.
  return out.sort((a, b) => b.tokens - a.tokens || compareText(a.source, b.source) || compareText(a.name ?? "", b.name ?? "") ||
    compareText(a.path ?? "", b.path ?? ""));
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Running totals by source and name, for merging shares from many sessions without keeping each list. */
export type ShareTotals = Map<string, Acc>;

export function newShareTotals(): ShareTotals {
  return new Map<string, Acc>();
}

export function addShares(totals: ShareTotals, list: ContextShare[]): void {
  for (const s of list) addShare(totals, s.source, s.name, s.tokens, s.measured, s.path);
}

export function shareTotals(totals: ShareTotals): ContextShare[] {
  return sharesOf(totals);
}

/** Merges shares by source and name. */
export function mergeShares(lists: ContextShare[][]): ContextShare[] {
  const map = newShareTotals();
  for (const list of lists) addShares(map, list);
  return sharesOf(map);
}

function threadOf(t: Turn): number {
  const c = t.contextThread;
  return c !== undefined && Number.isInteger(c) && c > 0 ? c : 0;
}

/**
 * Replays the per-turn blocks along their chains and reports what the window holds now, what all input tokens
 * were spent reading, and the heaviest single items. Returns undefined when no turn has a breakdown.
 */
export function buildContextReport(turns: Turn[], options: ContextReportOptions = {}): ContextReport | undefined {
  const counted = options.counted;
  const limit = options.heaviest ?? 10;
  let first = -1;
  for (let k = 0; k < turns.length; k++) {
    if (turns[k]!.contextAdded) {
      first = k;
      break;
    }
  }
  if (first < 0) return undefined;
  // Per conversation (Turn.contextThread; one unless models take turns with conversations of their own):
  // prefix[k] = its counted requests before position k; cachedPrefix[k] = the sum of their shares of cache reads.
  // A block is carried only by the requests of its own conversation.
  const prefixes: Array<{ prefix: number[]; cachedPrefix: number[] }> = [];
  for (let k = 0; k < turns.length; k++) {
    const c = threadOf(turns[k]!);
    while (prefixes.length <= c) {
      const prefix = new Array<number>(turns.length + 1);
      const cachedPrefix = new Array<number>(turns.length + 1);
      prefix[0] = 0;
      cachedPrefix[0] = 0;
      prefixes.push({ prefix, cachedPrefix });
    }
  }
  if (prefixes.length === 0) prefixes.push({ prefix: [0], cachedPrefix: [0] });
  for (let k = 0; k < turns.length; k++) {
    const t = turns[k]!;
    const own = threadOf(t);
    const counts = Boolean(t.contextAdded) && (!counted || counted(t));
    const total = requestTotal(t);
    for (let c = 0; c < prefixes.length; c++) {
      const { prefix, cachedPrefix } = prefixes[c]!;
      const mine = counts && c === own;
      prefix[k + 1] = prefix[k]! + (mine ? 1 : 0);
      cachedPrefix[k + 1] = cachedPrefix[k]! + (mine && total > 0 ? Math.min(1, t.context.cachedTokens / total) : 0);
    }
  }
  // Running sums per source and name instead of one entry per block: a block of `tokens` that entered at k and is
  // carried to `end` adds tokens * (prefix[end] - prefix[k]), so each key keeps its live tokens and the sum of
  // tokens * prefix[entry]. Only blocks that can be a heaviest item are tracked one by one.
  const keys = new Map<ContextSource, Map<string, KeyState>>();
  const states: KeyState[] = [];
  const tracked: Tracked[] = [];
  const items: ContextItem[] = [];
  let latestTotal = 0;

  const stateFor = (thread: number, source: ContextSource, name: string | undefined, path: string | undefined, startup: boolean): KeyState => {
    let byName = keys.get(source);
    if (!byName) {
      byName = new Map<string, KeyState>();
      keys.set(source, byName);
    }
    // Start-up blocks are kept apart from later blocks of the same kind, for the start-up carry.
    const key = `${thread}\u0002${startup ? "\u0001" : ""}${name ?? ""}\u0000${path ?? ""}`;
    let state = byName.get(key);
    if (!state) {
      state = {
        thread, source, name: name || undefined, path: path || undefined, startup, live: 0, weighted: 0, liveMeasured: 0, weightedMeasured: 0,
        weightedCached: 0, carry: 0, carryMeasured: 0, carryCached: 0,
      };
      byName.set(key, state);
      states.push(state);
    }
    return state;
  };
  const settle = (state: KeyState, end: number): void => {
    const { prefix, cachedPrefix } = prefixes[state.thread]!;
    const p = prefix[end]!;
    const pc = cachedPrefix[end]!;
    state.carry += state.live * p - state.weighted;
    state.carryMeasured += state.liveMeasured * p - state.weightedMeasured;
    state.carryCached += state.live * pc - state.weightedCached;
    state.weighted = state.live * p;
    state.weightedMeasured = state.liveMeasured * p;
    state.weightedCached = state.live * pc;
  };
  const closeItem = (entry: Tracked, end: number, inWindow: boolean): void => {
    const { prefix, cachedPrefix } = prefixes[entry.thread]!;
    entry.carried += entry.tokens * (prefix[end]! - prefix[entry.start]!);
    entry.carriedCached += entry.tokens * (cachedPrefix[end]! - cachedPrefix[entry.start]!);
    const requests = prefix[end]! - prefix[entry.firstStart]!;
    if (requests <= 0) return;
    const carry = entry.carried;
    // Keep only the top `limit` by carry, without building an object for every large block of the session.
    if (items.length >= limit && carry < items[items.length - 1]!.carryTokens) return;
    const b = entry.block;
    const item: ContextItem = {
      source: b.source, name: b.name, path: b.path, tokens: b.tokens, measured: b.measured, turn: entry.turn, label: b.label, requests,
      carryTokens: carry, carryCachedTokens: entry.carriedCached, inWindow,
    };
    let at = items.length;
    while (at > 0 && ranksBefore(item, items[at - 1]!)) at--;
    items.splice(at, 0, item);
    if (items.length > limit) items.length = limit;
  };

  // Kinds that were in the first request's start-up. At a later chain start only those (and the system prompt and
  // tool definitions) count as start-up again: files and skill bodies re-attached after a compaction are later items.
  const headKinds = new Set<string>();
  for (const b of turns[first]!.contextAdded!) if (isStartupSource(b.source)) headKinds.add(`${b.source}\u0000${b.name ?? ""}`);
  const startupAt = (k: number, block: ContextBlock): boolean => {
    if (!turns[k]!.contextChainStart || !isStartupSource(block.source)) return false;
    if (k === first || block.source === "system" || block.source === "toolDefs" || block.source === "startup") return true;
    return headKinds.has(`${block.source}\u0000${block.name ?? ""}`);
  };

  let latestThread = 0;
  for (let k = first; k < turns.length; k++) {
    const t = turns[k]!;
    const added = t.contextAdded;
    if (!added) continue;
    const thread = threadOf(t);
    const { prefix, cachedPrefix } = prefixes[thread]!;
    if (t.contextChainStart) {
      for (const state of states) {
        if (state.thread !== thread) continue;
        settle(state, k);
        state.live = 0;
        state.liveMeasured = 0;
        state.weighted = 0;
        state.weightedMeasured = 0;
        state.weightedCached = 0;
      }
      let kept = 0;
      for (const entry of tracked) {
        if (entry.thread === thread) closeItem(entry, k, false);
        else tracked[kept++] = entry;
      }
      tracked.length = kept;
    } else if (t.contextRescale !== undefined) {
      const f = t.contextRescale;
      for (const state of states) {
        if (state.thread !== thread) continue;
        settle(state, k);
        state.live *= f;
        state.liveMeasured *= f;
        state.weighted *= f;
        state.weightedMeasured *= f;
        state.weightedCached *= f;
      }
      for (const entry of tracked) {
        if (entry.thread !== thread) continue;
        entry.carried += entry.tokens * (prefix[k]! - prefix[entry.start]!);
        entry.carriedCached += entry.tokens * (cachedPrefix[k]! - cachedPrefix[entry.start]!);
        entry.start = k;
        entry.tokens *= f;
      }
    }
    const p = prefix[k]!;
    for (const block of added) {
      const startup = startupAt(k, block);
      const state = stateFor(thread, block.source, block.name, block.path, startup);
      state.live += block.tokens;
      state.weighted += block.tokens * p;
      state.weightedCached += block.tokens * cachedPrefix[k]!;
      if (block.measured) {
        state.liveMeasured += block.tokens;
        state.weightedMeasured += block.tokens * p;
      }
      // Unattributed growth, and what a compaction carried over (a summary plus re-sent files), are not single items.
      if (!startup && block.tokens >= LABEL_MIN_TOKENS && block.source !== "other" && block.source !== "compaction") {
        tracked.push({ thread, block, tokens: block.tokens, start: k, firstStart: k, turn: t.index, carried: 0, carriedCached: 0 });
      }
    }
    latestTotal = requestTotal(t);
    latestThread = thread;
  }
  const composition = new Map<string, Acc>();
  const input = new Map<string, Acc>();
  let startupCarry = 0;
  let startupCarryCached = 0;
  for (const state of states) {
    // What the window holds now: the latest request's conversation.
    if (state.thread === latestThread) {
      addShare(composition, state.source, state.name, state.live, state.liveMeasured >= MEASURED_SHARE * state.live, state.path);
    }
    settle(state, turns.length);
    if (state.carry > 0) addShare(input, state.source, state.name, state.carry, state.carryMeasured >= MEASURED_SHARE * state.carry, state.path);
    if (state.startup) {
      startupCarry += state.carry;
      startupCarryCached += state.carryCached;
    }
  }
  for (const entry of tracked) closeItem(entry, turns.length, true);

  const shares = sharesOf(input);
  let inputTokens = 0;
  let unattributed = 0;
  for (const share of shares) {
    inputTokens += share.tokens;
    if (share.source === "other" && share.name !== EARLIER) unattributed += share.tokens;
  }

  const head = turns[first]!;
  const headBlocks = head.contextAdded ?? [];
  const earlier = headBlocks.find((b) => b.source === "other" && b.name === EARLIER);
  let startup: ContextStartup | undefined;
  if (!earlier && head.contextChainStart) {
    const parts = new Map<string, Acc>();
    let tokens = 0;
    let split = false;
    let fresh = true;
    for (const b of headBlocks) {
      if (isStartupSource(b.source)) {
        tokens += b.tokens;
        if (b.source !== "startup") split = true;
        addShare(parts, b.source, b.name, b.tokens, b.measured, b.path);
      } else if (b.source !== "prompt" && b.source !== "image") {
        fresh = false;
      }
    }
    if (tokens > 0) startup = { tokens, split, parts: sharesOf(parts), carryTokens: startupCarry, carryCachedTokens: startupCarryCached, freshStart: fresh };
  }
  return {
    windowTokens: latestTotal,
    composition: sharesOf(composition),
    input: shares,
    inputTokens,
    heaviest: items,
    startup,
    unattributedTokens: unattributed,
    earlierTokens: earlier ? earlier.tokens : undefined,
  };
}

/**
 * For a window read from the end of a large transcript: the whole session's turns before the window, followed by
 * the window's turns. Each window turn takes its breakdown from the whole-session pass where that pass has it (a
 * chain start inside the window needs the session's start-up blocks, which the window never saw), as copies; the
 * window's own Turn objects are left as they are. Feed the result to buildContextReport. Turns before the window keep their
 * whole-session numbers (Turn.index), so an item from before the window names the turn `vrel inspect` shows;
 * turnNumberOffset in insight.ts converts between the two. `full` comes from loadContextHistory in sessions.ts.
 * `from` aligns on a later window turn when the first ones were cut by the window's start (a step whose opening
 * records fell before it); the whole-session pass then supplies those turns too.
 */
export function mergeContextHistory(window: Turn[], full: Turn[], from = 0): Turn[] {
  const head = window[from];
  if (!head) return window;
  const byId = new Map<string, number>();
  for (let i = 0; i < full.length; i++) byId.set(full[i]!.id, i);
  const at = byId.get(head.id);
  if (at === undefined) return window;
  const merged = window.slice(from).map((t) => {
    const k = byId.get(t.id);
    if (k === undefined) return t;
    const source = full[k]!;
    return turnWithContext(t, source.contextAdded, source.growthTokens, source.contextChainStart, source.contextRescale, source.contextThread);
  });
  return full.slice(0, at).concat(merged);
}

/**
 * A copy of `t` with its context fields replaced, written as one literal with every key in declaration order:
 * scriptc fixes one key order per type and warns when optional keys are added by later assignments.
 */
export function turnWithContext(
  t: Turn, added: ContextBlock[] | undefined, growth: number | undefined, chainStart: boolean | undefined, rescale: number | undefined,
  thread: number | undefined,
): Turn {
  return {
    id: t.id, index: t.index, timestamp: t.timestamp, startedAtMs: t.startedAtMs, provider: t.provider, model: t.model,
    method: t.method, path: t.path, statusCode: t.statusCode, durationMs: t.durationMs, ttftMs: t.ttftMs, costUsd: t.costUsd,
    context: t.context, systemPromptHash: t.systemPromptHash, systemPromptPreview: t.systemPromptPreview, toolSchemas: t.toolSchemas,
    messages: t.messages, spans: t.spans, requestHeaders: t.requestHeaders, responseHeaders: t.responseHeaders,
    rawRequestJson: t.rawRequestJson, rawResponseJson: t.rawResponseJson, autopsy: t.autopsy,
    contextAdded: added, growthTokens: growth, contextChainStart: chainStart, contextRescale: rescale,
    autoCompactAt: t.autoCompactAt, contextThread: thread,
  };
}

/** One-line summary of a turn's growth, largest first: `Read 12k · Bash 2k · prompt 1k`. */
export function growthSummary(blocks: ContextBlock[], max = 3): string {
  const map = new Map<string, Acc>();
  for (const b of blocks) addShare(map, b.source, b.name, b.tokens, b.measured, b.path);
  return sharesOf(map).slice(0, max).map((s) => `${contextShareName(s.source, s.name)} ${fmtTokens(s.tokens)}`).join(" · ");
}

const SOURCE_TITLE: Record<ContextSource, string> = {
  startup: "start-up",
  system: "system prompt",
  toolDefs: "tool definitions",
  memory: "memory files",
  injected: "injected",
  prompt: "prompt",
  reply: "reply",
  thinking: "thinking",
  toolCall: "tool call",
  toolResult: "tool output",
  image: "image",
  compaction: "compaction",
  other: "unattributed",
};

/** Display names for Claude Code attachment kinds. */
const INJECTED_TITLE = new Map<string, string>([
  ["skill_listing", "skills"],
  ["invoked_skills", "skill bodies"],
  ["agent_listing_delta", "subagent list"],
  ["deferred_tools_delta", "deferred tool list"],
  ["mcp_instructions_delta", "MCP instructions"],
  ["environment", "environment"],
  ["session_context", "session context"],
  ["hook_success", "hooks"],
  ["hook_additional_context", "hooks"],
  ["hook_system_message", "hooks"],
  ["file", "attached files"],
  ["edited_text_file", "edited files"],
  ["developer", "developer messages"],
  ["agents_md", "AGENTS.md"],
  ["system_message", "system messages"],
]);

export function injectedTitle(name: string | undefined): string {
  if (!name) return "injected";
  return INJECTED_TITLE.get(name) ?? (name.startsWith("hook_") ? "hooks" : name.replace(/_/g, " "));
}

/** Short display name of a share: the tool for tool blocks, the kind or file for injected and memory blocks. */
export function contextShareName(source: ContextSource, name?: string): string {
  if (source === "toolResult" || source === "toolCall") return name ? shortTool(name) : SOURCE_TITLE[source];
  if (source === "injected") return injectedTitle(name);
  if (source === "memory") return name || "memory files";
  if (source === "toolDefs") return name && name !== "built-in" ? `${name} tools` : "tool definitions";
  return SOURCE_TITLE[source];
}

function shortTool(name: string): string {
  if (name.startsWith("mcp__")) {
    const parts = name.split("__");
    return parts[parts.length - 1] || name;
  }
  return name;
}

/** `Bash output`, `Read output`, `Write call`, `memory file CLAUDE.md`: what a block is, in a few words. */
export function contextItemTitle(source: ContextSource, name?: string): string {
  const title = contextShareName(source, name);
  if (source === "toolResult") return `${title} output`;
  if (source === "toolCall") return `${title} call`;
  if (source === "memory") return title === "memory files" ? title : `memory file ${title}`;
  return title;
}

export function contextSourceTitle(source: ContextSource): string {
  return SOURCE_TITLE[source];
}
