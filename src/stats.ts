import { redactSecrets } from "./bundle.ts";
import { isKnownModel } from "./cache-diff.ts";
import {
  claudeDefaultWindow, claudeWindowFrom, estimateCacheSavingsUsd, estimateUncachedCost, getModelPrice, isClaudeModel,
  type WindowEvidence, type WindowSource,
} from "./pricing.ts";
import { boundedLabel, discoverLocalSessions, loadLocalSession, sessionAgent, type DiscoveredSession, type DiscoverLocalSessionsOptions, type SessionAgent } from "./sessions.ts";
import {
  buildContextReport,
  contextItemTitle,
  contextShareName,
  injectedTitle,
  addShares,
  mergeShares,
  newShareTotals,
  shareTotals,
  type ShareTotals,
  type ContextItem,
  type ContextReport,
  type ContextShare,
} from "./context.ts";
import {
  BUST_CAUSE_FIX,
  bustFix,
  BUST_CAUSE_TITLE,
  bustLabel,
  BUST_CAUSE_EVIDENCE,
  classifyBustCause,
  contextFix,
  detectRetryLoops,
  RETRY_LOOP_MIN,
  isCheckCommand,
  shellCommandOf,
  unknownCauseFix,
  fmtTokens,
  fmtCount,
  type BustCause,
  type RetryLoop,
  shortToolName,
  turnErrors,
} from "./insight.ts";
import type { SpanKind, Turn, VrelStore } from "./types.ts";

export interface ToolHotspot {
  name: string;
  kind: SpanKind;
  calls: number;
  totalMs: number;
  avgMs: number;
  errors: number;
}

export interface ModelStats {
  model: string;
  turns: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  hitRatio: number;
  costUsd: number;
  savedUsd: number;
  unpriced?: boolean;
}

export interface SessionErrorSample {
  turnIndex: number;
  turnNumber: number;
  spanIndex: number;
  toolName: string;
  arg: string;
  snippet: string;
  /** The failed call ran a test, build, linter or type check (`isCheckCommand`, by command name only). */
  check: boolean;
  /** The call's identity (TurnError.key): unredacted, for grouping only. */
  key: string;
}

export interface SessionFinding {
  /** The id `vrel doctor` gives the same finding, where it has one (see findingId functions below). */
  id: string;
  severity: "error" | "warn" | "ok";
  title: string;
  detail: string;
  action: string;
  /** The same advice without TUI key hints, for `vrel inspect` and other headless output. Empty when there is nothing to do. */
  fix: string;
  /** What clicking the finding does: next error, next bust, copy handoff, or open the turn in Session. */
  shortcut?: "x" | "b" | "c" | "2";
  turnIndex?: number;
}

export interface BustCauseStats {
  cause: BustCause;
  title: string;
  fix: string;
  count: number;
  wastedTokens: number;
  wastedUsd: number;
  latestTurnIndex: number;
  latestLabel: string;
}

export interface CostLayers {
  cacheReadUsd: number;
  uncachedInputUsd: number;
  outputUsd: number;
}

export interface SessionAnalytics {
  totalTurns: number;
  truncatedTurns: number;
  unpricedTurns: number;
  totalCostUsd: number;
  cacheSavedUsd: number;
  uncachedEquivalentUsd: number;
  wastedUsd: number;
  wastedTokens: number;
  bustCount: number;
  errorCount: number;
  /** Failed calls that ran a check (tests, builds, linters, type checks), decided by command name; part of errorCount. */
  checkErrorCount: number;
  /** Every tool call in the session's turns, failed or not. */
  toolCallCount: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  avgCacheHitRatio: number;
  latestContextTokens: number;
  peakContextTokens: number;
  /** 0 when no record or evidence decides it; then contextFillRatio is 0 and no fill is claimed. */
  contextWindow: number;
  /** Where contextWindow comes from; null when it is not known. */
  contextWindowSource: WindowSource | null;
  contextFillRatio: number;
  contextSeries: number[];
  cachedSeries: number[];
  toolHotspots: ToolHotspot[];
  modelBreakdown: ModelStats[];
  costLayers: CostLayers;
  errorSamples: SessionErrorSample[];
  bustCauses: BustCauseStats[];
  retryLoops: RetryLoop[];
  unusedToolTax: { tools: string[]; tokensPerTurn: number; turns: number };
  /** Where the context went; undefined when no turn has a breakdown (old bundles, the live proxy). */
  context?: ContextReport;
  findings: SessionFinding[];
}

export interface ProjectStats {
  name: string;
  sessions: number;
  turns: number;
  inputTokens: number;
  cachedTokens: number;
  hitRatio: number;
  costUsd: number;
  savedUsd: number;
}

export interface CrossSessionStats {
  /** When the report was made (ISO); live sessions keep growing, so two runs can differ. */
  generatedAt: string;
  days: number;
  /** Start of the window (ISO), or null for all time. */
  since: string | null;
  sessionCount: number;
  turnCount: number;
  unpricedTurns: number;
  totalCostUsd: number;
  cacheSavedUsd: number;
  uncachedEquivalentUsd: number;
  wastedUsd: number;
  wastedTokens: number;
  bustCount: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  avgCacheHitRatio: number;
  /** Requests skipped because another session in the scan already counted them (a forked or copied transcript). */
  duplicateRequestsSkipped: number;
  projects: ProjectStats[];
  models: ModelStats[];
  tools: ToolHotspot[];
}

function accumulateCostLayers(turn: Turn, layers: CostLayers): void {
  const c = turn.context;
  const totalIn = c.cachedTokens + c.uncachedInputTokens;
  const price = getModelPrice(turn.model, totalIn);
  if (!price) return;
  const readUsd = (c.cachedTokens * price.cacheRead) / 1_000_000;
  const outUsd = (c.outputTokens * price.output) / 1_000_000;
  const uncachedUsd = Math.max(0, turn.costUsd - readUsd - outUsd);
  layers.cacheReadUsd += readUsd;
  layers.uncachedInputUsd += uncachedUsd;
  layers.outputUsd += outUsd;
}

function fmtMsShort(ms: number): string {
  if (ms >= 60_000) {
    const mins = Math.floor(ms / 60_000);
    const secs = Math.round((ms % 60_000) / 1000);
    return secs === 60 ? `${mins + 1}m 0s` : `${mins}m ${secs}s`;
  }
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

/** Context-window evidence per provider and model (`windowKey`), gathered over one session. */
export type WindowEvidenceMap = Map<string, WindowEvidence>;

export function windowKey(provider: string, model: string): string {
  return `${provider}\u0000${model}`;
}

/** Adds what these turns show about each model's window (largest prompt, automatic compactions) to `into`. */
export function addWindowEvidence(turns: Turn[], into: WindowEvidenceMap = new Map()): WindowEvidenceMap {
  for (const turn of turns) {
    const c = turn.context;
    const total = c.cachedTokens + c.uncachedInputTokens;
    const key = windowKey(turn.provider, turn.model);
    let ev = into.get(key);
    if (!ev) {
      ev = { peakTokens: 0, autoCompactAt: 0 };
      into.set(key, ev);
    }
    if (total > ev.peakTokens) ev.peakTokens = total;
    const at = turn.autoCompactAt ?? 0;
    if (at > 0 && (ev.autoCompactAt === 0 || at < ev.autoCompactAt)) ev.autoCompactAt = at;
  }
  return into;
}

/**
 * The context window for a session's latest model, with where it comes from: the transcript's record, this
 * session's own evidence (`own`, or its turns), or the model's default where it has only one. Unknown is window 0.
 */
export function resolveContextWindow(
  store: VrelStore, provider: string, model: string, own?: WindowEvidenceMap,
): { window: number; source: WindowSource | null } {
  if (store.contextWindow && store.contextWindow > 0) return { window: store.contextWindow, source: "recorded" };
  if (!model || !isClaudeModel(model)) return { window: 0, source: null };
  const key = windowKey(provider, model);
  const fromSession = claudeWindowFrom((own ?? addWindowEvidence(store.turns)).get(key));
  if (fromSession > 0) return { window: fromSession, source: "session" };
  // Claude Code and the API give these models one window; another agent running a Claude model may cap it lower.
  const fromModel = provider === "anthropic" ? claudeDefaultWindow(model) : 0;
  if (fromModel > 0) return { window: fromModel, source: "model" };
  return { window: 0, source: null };
}

/** What computeSessionAnalytics may use beyond the store's own turns to decide the context window. */
export interface WindowInputs {
  /** Evidence from the whole session when the store is a time-window cut of it. */
  session?: WindowEvidenceMap;
}

/**
 * `context` is the report for this store's turns when the caller built it over a wider load (doctor's time window).
 * `sessionId` gives the findings the ids `vrel doctor` uses (a retry loop's id names its session).
 */
/** Models ranked by the tokens they moved, input and output. */
function byTokens(a: ModelStats, b: ModelStats): number {
  return b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) || b.turns - a.turns;
}

export function computeSessionAnalytics(
  store: VrelStore, context?: ContextReport, sessionId = "", windows: WindowInputs = {},
): SessionAnalytics {
  let totalCostUsd = 0;
  let uncachedEquivalentUsd = 0;
  let cacheSavedUsd = 0;
  let unpricedTurns = 0;
  let wastedUsd = 0;
  let wastedTokens = 0;
  let bustCount = 0;
  let totalInputTokens = 0;
  let totalCachedTokens = 0;
  let totalOutputTokens = 0;
  let peakContextTokens = 0;
  let latestContextTokens = 0;
  let latestModel = "";
  let latestProvider = "";

  const bustCauseMap = new Map<BustCause, BustCauseStats>();
  const calledTools = new Set<string>();
  let schemaTurns = 0;
  let latestSchemas: Turn["toolSchemas"] = [];
  const errorSamples: SessionErrorSample[] = [];
  const contextSeries: number[] = [];
  const cachedSeries: number[] = [];
  const toolMap = new Map<string, ToolHotspot>();
  const modelMap = new Map<string, ModelStats>();
  const costLayers: CostLayers = { cacheReadUsd: 0, uncachedInputUsd: 0, outputUsd: 0 };

  for (let ti = 0; ti < store.turns.length; ti++) {
    const turn = store.turns[ti]!;
    const c = turn.context;
    const turnIn = c.cachedTokens + c.uncachedInputTokens;
    const price = getModelPrice(turn.model, turnIn);
    if (!price && turnIn + c.outputTokens > 0 && turn.costUsd === 0) {
      unpricedTurns += 1;
    }
    const billable = {
      uncachedInputTokens: c.uncachedInputTokens,
      cachedTokens: c.cachedTokens,
      outputTokens: c.outputTokens,
    };
    const uncached = estimateUncachedCost(turn.model, billable);
    const saved = estimateCacheSavingsUsd(turn.model, billable, turn.costUsd);

    totalCostUsd += turn.costUsd;
    uncachedEquivalentUsd += uncached > 0 ? uncached : turn.costUsd;
    cacheSavedUsd += saved;
    totalInputTokens += turnIn;
    totalCachedTokens += c.cachedTokens;
    totalOutputTokens += c.outputTokens;
    if (turnIn > peakContextTokens) peakContextTokens = turnIn;
    if (turnIn > 0) latestContextTokens = turnIn;
    if (isKnownModel(turn.model)) {
      latestModel = turn.model;
      latestProvider = turn.provider;
    }

    contextSeries.push(turnIn);
    cachedSeries.push(c.cachedTokens);

    if (turn.autopsy?.status === "bust") {
      bustCount += 1;
      wastedUsd += turn.autopsy.wastedUsd;
      wastedTokens += turn.autopsy.wastedTokens;
      const cause = classifyBustCause(turn.autopsy);
      let entry = bustCauseMap.get(cause);
      if (!entry) {
        entry = {
          cause, title: BUST_CAUSE_TITLE[cause], fix: bustFix(turn.autopsy, turn.provider), count: 0, wastedTokens: 0, wastedUsd: 0,
          latestTurnIndex: ti, latestLabel: "",
        };
        bustCauseMap.set(cause, entry);
      } else if (entry.fix !== bustFix(turn.autopsy, turn.provider)) {
        // Busts of one cause that need different advice (a subagent's 5-minute cache and a main thread's) share the general fix.
        entry.fix = BUST_CAUSE_FIX[cause];
      }
      entry.count += 1;
      entry.wastedTokens += turn.autopsy.wastedTokens;
      entry.wastedUsd += turn.autopsy.wastedUsd;
      entry.latestTurnIndex = ti;
      entry.latestLabel = bustLabel(turn, store.turns[ti - 1]);
    }
    if (turn.toolSchemas.length > 0) {
      schemaTurns += 1;
      latestSchemas = turn.toolSchemas;
    }
    for (const m of turn.messages) if (m.toolName) calledTools.add(m.toolName);

    accumulateCostLayers(turn, costLayers);

    if (turn.model) {
      let m = modelMap.get(turn.model);
      if (!m) {
        m = { model: turn.model, turns: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, hitRatio: 0, costUsd: 0, savedUsd: 0, unpriced: false };
        modelMap.set(turn.model, m);
      }
      m.turns += 1;
      m.inputTokens += turnIn;
      m.cachedTokens += c.cachedTokens;
      m.outputTokens += c.outputTokens;
      m.costUsd += turn.costUsd;
      m.savedUsd += saved;
      if (!price && turnIn + c.outputTokens > 0 && turn.costUsd === 0) {
        m.unpriced = true;
      }
    }

    for (const span of turn.spans) {
      if (span.kind === "llm") continue;
      calledTools.add(span.name);
      const key = span.name;
      let h = toolMap.get(key);
      if (!h) {
        h = { name: key, kind: span.kind, calls: 0, totalMs: 0, avgMs: 0, errors: 0 };
        toolMap.set(key, h);
      }
      h.calls += 1;
      h.totalMs += Math.max(0, span.durationMs);
      if (span.status === "error") h.errors += 1;
    }
    for (const err of turnErrors(turn)) {
      errorSamples.push({
        turnIndex: ti,
        turnNumber: turn.index,
        spanIndex: err.spanIndex,
        toolName: err.display,
        arg: err.arg,
        snippet: err.snippet,
        check: isCheckCommand(shellCommandOf(err.args) ?? ""),
        key: err.key,
      });
    }
  }

  const toolHotspots = Array.from(toolMap.values());
  for (const h of toolHotspots) h.avgMs = h.calls > 0 ? h.totalMs / h.calls : 0;
  toolHotspots.sort((a, b) => b.totalMs - a.totalMs || b.calls - a.calls);

  const modelBreakdown = Array.from(modelMap.values());
  for (const m of modelBreakdown) {
    m.hitRatio = m.inputTokens > 0 ? m.cachedTokens / m.inputTokens : 0;
    if (m.costUsd > 0) m.unpriced = false;
  }
  modelBreakdown.sort(byTokens);

  const resolved = resolveContextWindow(store, latestProvider, latestModel, windows.session);
  const contextWindow = resolved.window;
  const avgCacheHitRatio = totalInputTokens > 0 ? totalCachedTokens / totalInputTokens : 0;
  const contextFillRatio = contextWindow > 0 ? Math.min(1, latestContextTokens / contextWindow) : 0;

  const retryLoops = detectRetryLoops(store);
  const bustCauses = Array.from(bustCauseMap.values()).sort((a, b) => b.wastedUsd - a.wastedUsd || b.count - a.count);
  // MCP tools only: the fix is to disable a server, and an agent's built-in tools cannot be unloaded that way.
  const unusedTools = latestSchemas.filter((t) => t.source.startsWith("mcp:") && !calledTools.has(t.name));
  const unusedToolTax = {
    tools: unusedTools.map((t) => t.name),
    tokensPerTurn: unusedTools.reduce((a, t) => a + t.tokens, 0),
    turns: schemaTurns,
  };

  const contextReport = context ?? buildContextReport(store.turns);
  const findings = buildFindings({
    errorSamples, retryLoops, bustCauses, unusedToolTax, contextFillRatio, contextWindow, latestContextTokens,
    toolHotspots, avgCacheHitRatio, store, context: contextReport, sessionId,
  });

  return {
    totalTurns: store.turns.length,
    truncatedTurns: store.truncatedTurns ?? 0,
    unpricedTurns,
    totalCostUsd,
    cacheSavedUsd,
    uncachedEquivalentUsd,
    wastedUsd,
    wastedTokens,
    bustCount,
    errorCount: errorSamples.length,
    checkErrorCount: errorSamples.filter((e) => e.check).length,
    toolCallCount: toolHotspots.reduce((n, h) => n + h.calls, 0),
    totalInputTokens,
    totalCachedTokens,
    totalOutputTokens,
    avgCacheHitRatio,
    latestContextTokens,
    peakContextTokens,
    contextWindow,
    contextWindowSource: resolved.source,
    contextFillRatio,
    contextSeries,
    cachedSeries,
    toolHotspots,
    modelBreakdown,
    costLayers,
    errorSamples,
    bustCauses,
    retryLoops,
    unusedToolTax,
    context: contextReport,
    findings,
  };
}

/**
 * A heavy item worth a finding: it entered after start-up, is at least 5k tokens, and the requests that carried it
 * read it at least max(250k, 2% of the session's input) tokens' worth. Tuned so a normal week yields a few.
 */
export function isHeavyContextItem(item: ContextItem, sessionInputTokens: number): boolean {
  return item.tokens >= CONTEXT_ITEM_MIN_TOKENS && item.carryTokens >= Math.max(CONTEXT_ITEM_MIN_CARRY, CONTEXT_ITEM_MIN_SHARE * sessionInputTokens);
}

const CONTEXT_ITEM_MIN_TOKENS = 5_000;
const CONTEXT_ITEM_MIN_CARRY = 250_000;
const CONTEXT_ITEM_MIN_SHARE = 0.02;
const SESSION_ITEM_MIN_SHARE = 0.1;



interface FindingInputs {
  errorSamples: SessionErrorSample[];
  retryLoops: RetryLoop[];
  bustCauses: BustCauseStats[];
  unusedToolTax: { tools: string[]; tokensPerTurn: number; turns: number };
  contextFillRatio: number;
  contextWindow: number;
  latestContextTokens: number;
  toolHotspots: ToolHotspot[];
  avgCacheHitRatio: number;
  store: VrelStore;
  context?: ContextReport;
  sessionId: string;
}

/** 32-bit FNV-1a of a string as 8 hex digits: a short, stable tag for an id. Not a security hash. */
export function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** Ids shared by `vrel doctor` findings and `vrel inspect` findings, so one can be found again in the other. */
export function retryLoopId(tool: string, sessionId: string, signature: string): string {
  return `retry-loop.${tool}.${sessionId.slice(0, 8)}.${shortHash(signature).slice(0, 6)}`;
}
export function toolFailureId(tool: string): string {
  return `tool-failure.${tool}`;
}
export function cacheBustId(cause: BustCause): string {
  return `cache-bust.${cause}`;
}
export function contextItemId(source: ContextShare["source"], name: string | undefined): string {
  return `context-item.${source}.${name ?? source}`;
}
export const CONTEXT_PRESSURE_ID = "context-pressure";

/** Plain-English diagnosis: what went wrong, what it cost, and the one thing to do about it. */
function buildFindings(f: FindingInputs): SessionFinding[] {
  const findings: SessionFinding[] = [];
  const loopTools = new Set<string>();
  for (const loop of f.retryLoops.slice(0, 2)) {
    loopTools.add(loop.display);
    const call = loop.topArg ? ` · ${loop.topArg}` : "";
    findings.push({
      id: retryLoopId(loop.display, f.sessionId, loop.signature),
      severity: "error",
      title: `Retry loop: ${loop.display} failed ${loop.maxStreak}x in a row`,
      detail: `T${loop.latestTurnNumber}: ${loop.latestSnippet}${call}`,
      action: `Inspect T${loop.latestTurnNumber} [x] or copy a handoff [c] to reset context`,
      fix: `Read the failing output on turn ${loop.latestTurnNumber} and fix the root cause before re-running; an identical retry fails the same way.`,
      shortcut: "x",
      turnIndex: loop.latestTurnIndex,
    });
  }
  const otherErrors = f.errorSamples.filter((e) => !loopTools.has(e.toolName));
  if (otherErrors.length > 0) {
    const counts = new Map<string, number>();
    for (const e of otherErrors) counts.set(e.toolName, (counts.get(e.toolName) ?? 0) + 1);
    let top = "";
    let topCount = 0;
    for (const [name, n] of counts) {
      if (n > topCount) {
        top = name;
        topCount = n;
      }
    }
    const latest = otherErrors[otherErrors.length - 1]!;
    const where = counts.size === 1 ? `in ${top}` : topCount > 1 ? `mostly ${top} ${topCount}x` : `${counts.size} distinct calls`;
    const label = loopTools.size > 0 ? "other " : "";
    findings.push({
      id: toolFailureId(top),
      severity: "error",
      title: `${otherErrors.length} ${label}tool error${otherErrors.length === 1 ? "" : "s"} (${where})`,
      detail: `T${latest.turnNumber} ${latest.toolName}${latest.arg ? ` ${latest.arg}` : ""}: ${latest.snippet}`,
      action: `[x] jump to T${latest.turnNumber} for the exact error output`,
      fix: `Read the error output on turn ${latest.turnNumber} and fix the root cause.`,
      shortcut: "x",
      turnIndex: latest.turnIndex,
    });
  }
  for (const cause of f.bustCauses.slice(0, 2)) {
    findings.push({
      id: cacheBustId(cause.cause),
      severity: "warn",
      title: `${cause.title}${cause.count > 1 ? ` ${cause.count}x` : ""} (${fmtTokens(cause.wastedTokens)} tok re-sent)`,
      detail: `Latest: ${cause.latestLabel || cause.title}.`,
      action: `${cause.fix} · [b] inspect`,
      fix: cause.fix,
      shortcut: "b",
      turnIndex: cause.latestTurnIndex,
    });
  }
  if (f.unusedToolTax.tools.length > 0 && f.unusedToolTax.tokensPerTurn > 0) {
    const names = f.unusedToolTax.tools.slice(0, 3).map(shortToolName).join(", ");
    const more = f.unusedToolTax.tools.length > 3 ? ` +${f.unusedToolTax.tools.length - 3}` : "";
    findings.push({
      id: "unused-tools",
      severity: "warn",
      title: `${f.unusedToolTax.tools.length} tool schemas never called (${fmtTokens(f.unusedToolTax.tokensPerTurn)} tok/turn)`,
      detail: `${names}${more} ride along every turn (${fmtTokens(f.unusedToolTax.tokensPerTurn * f.unusedToolTax.turns)} tok total).`,
      action: "Disable unused MCP servers to shrink every prompt",
      fix: "Disable the MCP servers whose tools this work never calls, so their schemas stop riding along on every turn.",
    });
  }
  // One session: an item that is a tenth of all its input is worth a line even when the session is small.
  const heavy = f.context?.heaviest.find((item) =>
    isHeavyContextItem(item, f.context!.inputTokens) ||
    (item.tokens >= CONTEXT_ITEM_MIN_TOKENS && item.carryTokens >= SESSION_ITEM_MIN_SHARE * f.context!.inputTokens));
  if (heavy) {
    const ti = f.store.turns.findIndex((t) => t.index === heavy.turn);
    const label = heavy.label ? `: ${heavy.label}` : "";
    findings.push({
      id: contextItemId(heavy.source, heavy.name),
      severity: "warn",
      title: `Heaviest context item: ${contextItemTitle(heavy.source, heavy.name)} ${fmtTokens(heavy.tokens)}, carried ${heavy.requests} requests`,
      detail: `T${heavy.turn}${label}. Carrying it was ${fmtTokens(heavy.carryTokens)} tokens of input in all (size estimated).`,
      action: `${contextFix(heavy.source, heavy.name)} · open T${heavy.turn}`,
      fix: contextFix(heavy.source, heavy.name),
      shortcut: "2",
      turnIndex: ti >= 0 ? ti : undefined,
    });
  }
  const remaining = Math.max(0, f.contextWindow - f.latestContextTokens);
  if (f.contextFillRatio >= 0.75) {
    findings.push({
      id: CONTEXT_PRESSURE_ID,
      severity: f.contextFillRatio >= 0.85 ? "error" : "warn",
      title: `Context ${Math.round(f.contextFillRatio * 100)}% full (${fmtTokens(remaining)} left)`,
      detail: "Approaching compaction, which rewrites history and drops the warm cache.",
      action: "[c] copy handoff and start a fresh thread",
      fix: "Continue in a fresh thread; `vrel handoff` prints a redacted brief to start it with.",
      shortcut: "c",
    });
  }
  const topTool = f.toolHotspots[0];
  if (topTool && topTool.totalMs >= 10_000) {
    let slowest = -1;
    let slowestMs = -1;
    for (let i = 0; i < f.store.turns.length; i++) {
      for (const span of f.store.turns[i]!.spans) {
        if (span.name === topTool.name && span.durationMs > slowestMs) {
          slowestMs = span.durationMs;
          slowest = i;
        }
      }
    }
    findings.push({
      id: `time-sink.${topTool.name}`,
      severity: topTool.totalMs >= 120_000 ? "warn" : "ok",
      title: `Biggest time sink: ${shortToolName(topTool.name)} ${fmtMsShort(topTool.totalMs)} over ${topTool.calls} call${topTool.calls === 1 ? "" : "s"}`,
      detail: `Average ${fmtMsShort(topTool.avgMs)} per call, slowest ${fmtMsShort(Math.max(0, slowestMs))}.`,
      action: "Click to open the slowest call in 2 Session",
      fix: "Check whether the slowest call can be narrowed or run in the background.",
      shortcut: "2",
      turnIndex: slowest >= 0 ? slowest : undefined,
    });
  }
  if (f.errorSamples.length === 0 && f.bustCauses.length === 0) {
    findings.unshift({
      id: "clean",
      severity: "ok",
      title: "Clean session: 0 errors, 0 cache busts",
      detail: f.contextWindow > 0
        ? `${(f.avgCacheHitRatio * 100).toFixed(0)}% avg cache hit, ${fmtTokens(remaining)} context headroom left.`
        : `${(f.avgCacheHitRatio * 100).toFixed(0)}% avg cache hit, context window not recorded.`,
      action: "Nothing to fix. Click to browse turns in 2 Session",
      fix: "",
      shortcut: "2",
    });
  }
  return findings;
}

export interface CollectStatsOptions extends DiscoverLocalSessionsOptions {
  days?: number;
  onProgress?: (done: number, total: number) => void;
}

/**
 * The provider's own id for a request, when the transcript records one: Claude Code's message id, Codex's response id.
 * A forked or copied transcript repeats these, so a scan counts each once. Ids vrel makes up from a file offset or a
 * step number are per file and never match across files.
 */
function requestKey(turn: Turn): string | undefined {
  if (turn.provider === "anthropic" && turn.id.startsWith("msg_")) return turn.id;
  if (turn.provider === "openai" && turn.id.startsWith("resp_")) return turn.id;
  return undefined;
}

/** Marks the turns another session of the scan already counted, then records this session's ids in `seen`. */
function duplicateTurns(turns: Turn[], seen: Set<string>): Set<Turn> {
  const dup = new Set<Turn>();
  const own: string[] = [];
  for (const t of turns) {
    const key = requestKey(t);
    if (key === undefined) continue;
    if (seen.has(key)) dup.add(t);
    else own.push(key);
  }
  for (const key of own) seen.add(key);
  return dup;
}

/** A cutoff of 0 (no window) counts every turn: every timestamp is at or after it. */
function inWindow(turn: Turn, cutoffMs: number): boolean {
  const ms = turn.startedAtMs ?? Date.parse(turn.timestamp);
  return !Number.isFinite(ms) || ms <= 0 || ms >= cutoffMs;
}

/** Filters a loaded session to turns within the requested time window (keeping turns without valid timestamps). */
function filterStoreByCutoff(store: VrelStore, cutoffMs: number): VrelStore {
  if (cutoffMs <= 0) return store;
  const turns = store.turns.filter((t) => inWindow(t, cutoffMs));
  if (turns.length === store.turns.length) return store;
  return { ...store, turns };
}

export interface FleetSessionRow {
  id: string;
  kind: "claude" | "codex" | "gemini" | "vrel" | "demo";
  /** The tool that wrote the transcript; absent for a bundle or the demo. */
  agent?: SessionAgent;
  label: string;
  summary: string;
  mtimeMs: number;
  turns: number;
  truncatedTurns: number;
  costUsd: number;
  savedUsd: number;
  unpricedTurns: number;
  /** Input tokens including cache reads, summed over the loaded turns. */
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  /** Tokens that should have been cache reads but were re-sent uncached after a bust. */
  wastedTokens: number;
  hitRatio: number;
  contextFillRatio: number;
  bustCount: number;
  toolErrors: number;
  model: string;
  latestContextTokens?: number;
  /** 0 when not known; then the row shows the token count without a percentage. */
  contextWindow?: number;
  /** One line naming the latest failure or bust, for the Fleet preview. */
  latestIssue?: string;
  /** Set for a Claude subagent transcript: the id of the session that spawned it. */
  parentSessionId?: string;
}

export interface FleetCacheEntry {
  mtimeMs: number;
  sizeBytes: number;
  row: FleetSessionRow;
}

/** A tool that wrote sessions, or a bundle or the demo, as Fleet counts them. */
export type FleetAgent = SessionAgent | "vrel" | "demo";

/** What session discovery found, per tool, before Fleet picked the sessions it lists. */
export interface FleetDiscovery {
  found: Array<{ agent: FleetAgent; sessions: number; subagents: number }>;
}

/** Sessions Fleet lists by default. */
export const FLEET_LIMIT = 40;
/** Main sessions each tool keeps in the list when it has any from the last week, however busy the other tools are. */
const FLEET_PER_AGENT = 5;
/** At most this many subagent transcripts, so they never crowd main sessions out. */
const FLEET_SUBAGENTS = 8;
const FLEET_RECENT_MS = 7 * 24 * 60 * 60 * 1000;
const FLEET_AGENT_ORDER: FleetAgent[] = ["claude-code", "codex", "antigravity", "gemini-cli", "vrel", "demo"];

type FleetPickable = { kind: FleetSessionRow["kind"]; agent?: SessionAgent; path?: string; mtimeMs: number; parentSessionId?: string };

function fleetAgentOf(kind: FleetSessionRow["kind"], path: string | undefined, agent: SessionAgent | undefined): FleetAgent {
  if (kind === "vrel" || kind === "demo") return kind;
  return sessionAgent(kind, path ?? "", agent) ?? "vrel";
}

/**
 * Chooses Fleet's sessions from every discovered one (newest first, as discovery sorts them) and counts what was
 * found. Each tool with a main session in the last week keeps its few most recent; the rest of the list is the
 * newest sessions, with subagent transcripts capped. Runs before any file is opened, so it stays cheap.
 */
export function pickFleetSessions<T extends FleetPickable>(
  all: T[], nowMs = Date.now(), limit = FLEET_LIMIT,
): { picked: T[]; discovery: FleetDiscovery } {
  const discovery = countDiscovered(all);
  const chosen = new Set<T>();
  const perAgent = new Map<FleetAgent, number>();
  for (const s of all) {
    if (s.parentSessionId || nowMs - s.mtimeMs > FLEET_RECENT_MS) continue;
    const agent = fleetAgentOf(s.kind, s.path, s.agent);
    const n = perAgent.get(agent) ?? 0;
    if (n >= FLEET_PER_AGENT) continue;
    perAgent.set(agent, n + 1);
    chosen.add(s);
  }
  let subagents = 0;
  for (const s of all) {
    if (chosen.size >= limit) break;
    if (chosen.has(s)) continue;
    if (s.parentSessionId) {
      if (subagents >= FLEET_SUBAGENTS) continue;
      subagents += 1;
    }
    chosen.add(s);
  }
  const picked = all.filter((s) => chosen.has(s));
  return { picked, discovery };
}

/** Sessions found per tool, main sessions and subagent transcripts counted apart, in a fixed tool order. */
export function countDiscovered<T extends FleetPickable>(all: T[]): FleetDiscovery {
  const counts = new Map<FleetAgent, { sessions: number; subagents: number }>();
  for (const s of all) {
    const agent = fleetAgentOf(s.kind, s.path, s.agent);
    let c = counts.get(agent);
    if (!c) {
      c = { sessions: 0, subagents: 0 };
      counts.set(agent, c);
    }
    if (s.parentSessionId) c.subagents += 1;
    else c.sessions += 1;
  }
  const found: FleetDiscovery["found"] = [];
  for (const agent of FLEET_AGENT_ORDER) {
    const c = counts.get(agent);
    if (c) found.push({ agent, sessions: c.sessions, subagents: c.subagents });
  }
  return { found };
}

export function collectFleetRows(
  options: DiscoverLocalSessionsOptions & {
    sessions?: ReturnType<typeof discoverLocalSessions>;
    cache?: Map<string, FleetCacheEntry>;
  } = {},
): FleetSessionRow[] {
  const discovered = options.sessions ?? discoverLocalSessions({ ...options, limit: options.limit ?? 40 });
  const cache = options.cache;
  const rows: FleetSessionRow[] = [];
  for (const session of discovered) {
    const cached = cache?.get(session.path);
    if (cached && cached.mtimeMs === session.mtimeMs && cached.sizeBytes === session.sizeBytes) {
      rows.push(cached.row);
      continue;
    }
    let store: VrelStore;
    try {
      store = loadLocalSession(session, { maxTurns: 120, statsOnly: true });
    } catch {
      continue;
    }
    if (store.turns.length === 0) continue;
    const own = addWindowEvidence(store.turns);
    const a = computeSessionAnalytics(store, undefined, "", { session: own });
    const toolErrors = a.errorCount;
    const model = store.turns.at(-1)?.model ?? a.modelBreakdown[0]?.model ?? "";
    const latestErr = a.errorSamples.at(-1);
    let latestBust: Turn | undefined;
    for (let i = store.turns.length - 1; i >= 0; i--) {
      if (store.turns[i]!.autopsy?.status === "bust") {
        latestBust = store.turns[i];
        break;
      }
    }
    let latestIssue = "";
    if (latestErr && (!latestBust || latestErr.turnNumber >= latestBust.index)) {
      latestIssue = `✕ T${latestErr.turnNumber} ${latestErr.toolName}: ${latestErr.snippet}${latestErr.arg ? `  ← ${latestErr.arg}` : ""}`;
    } else if (latestBust) {
      const prevIdx = store.turns.indexOf(latestBust) - 1;
      latestIssue = `⚡ T${latestBust.index} ${bustLabel(latestBust, store.turns[prevIdx])} (${fmtTokens(latestBust.autopsy!.wastedTokens)} tok re-sent)`;
    }
    const row: FleetSessionRow = {
      id: session.path,
      kind: session.kind,
      agent: sessionAgent(session.kind, session.path, session.agent),
      label: session.label,
      summary: session.summary ?? "",
      mtimeMs: session.mtimeMs,
      turns: a.totalTurns,
      truncatedTurns: a.truncatedTurns,
      costUsd: a.totalCostUsd,
      savedUsd: a.cacheSavedUsd,
      unpricedTurns: a.unpricedTurns,
      inputTokens: a.totalInputTokens,
      cachedTokens: a.totalCachedTokens,
      outputTokens: a.totalOutputTokens,
      wastedTokens: a.wastedTokens,
      hitRatio: a.avgCacheHitRatio,
      contextFillRatio: a.contextFillRatio,
      bustCount: a.bustCount,
      toolErrors,
      model,
      latestContextTokens: a.latestContextTokens,
      contextWindow: a.contextWindow,
      latestIssue,
    };
    if (session.parentSessionId) row.parentSessionId = session.parentSessionId;
    cache?.set(session.path, { mtimeMs: session.mtimeMs, sizeBytes: session.sizeBytes, row });
    rows.push(row);
  }
  return rows;
}

export function collectCrossSessionStats(options: CollectStatsOptions = {}): CrossSessionStats {
  const days = options.days ?? 7;
  const nowMs = Date.now();
  const cutoffMs = days > 0 ? nowMs - days * 86_400_000 : 0;
  const eligible = discoverLocalSessions({ ...options, sinceMs: cutoffMs, limit: options.limit ?? 0 });

  let sessionCount = 0;
  let turnCount = 0;
  let unpricedTurns = 0;
  let totalCostUsd = 0;
  let uncachedEquivalentUsd = 0;
  let cacheSavedUsd = 0;
  let wastedUsd = 0;
  let wastedTokens = 0;
  let bustCount = 0;
  let totalInputTokens = 0;
  let totalCachedTokens = 0;
  let totalOutputTokens = 0;

  const projectMap = new Map<string, ProjectStats>();
  const modelMap = new Map<string, ModelStats>();
  const toolMap = new Map<string, ToolHotspot>();
  const seenRequests = new Set<string>();
  let duplicateRequestsSkipped = 0;

  for (let idx = 0; idx < eligible.length; idx++) {
    const session = eligible[idx]!;
    if (options.onProgress && (idx === 0 || (idx + 1) % 25 === 0 || idx + 1 === eligible.length)) {
      options.onProgress(idx + 1, eligible.length);
    }
    let store: VrelStore;
    try {
      store = filterStoreByCutoff(loadLocalSession(session, { maxTurns: 0, statsOnly: true }), cutoffMs);
    } catch {
      continue;
    }
    const dup = duplicateTurns(store.turns, seenRequests);
    if (dup.size > 0) {
      duplicateRequestsSkipped += dup.size;
      store = { ...store, turns: store.turns.filter((t) => !dup.has(t)) };
    }
    if (store.turns.length === 0) continue;
    sessionCount += 1;
    const a = computeSessionAnalytics(store);
    turnCount += a.totalTurns;
    unpricedTurns += a.unpricedTurns;
    totalCostUsd += a.totalCostUsd;
    uncachedEquivalentUsd += a.uncachedEquivalentUsd;
    cacheSavedUsd += a.cacheSavedUsd;
    wastedUsd += a.wastedUsd;
    wastedTokens += a.wastedTokens;
    bustCount += a.bustCount;
    totalInputTokens += a.totalInputTokens;
    totalCachedTokens += a.totalCachedTokens;
    totalOutputTokens += a.totalOutputTokens;

    const projectName = session.label.includes(" · ")
      ? session.label.slice(session.label.indexOf(" · ") + 3)
      : session.label;
    let p = projectMap.get(projectName);
    if (!p) {
      p = { name: projectName, sessions: 0, turns: 0, inputTokens: 0, cachedTokens: 0, hitRatio: 0, costUsd: 0, savedUsd: 0 };
      projectMap.set(projectName, p);
    }
    p.sessions += 1;
    p.turns += a.totalTurns;
    p.inputTokens += a.totalInputTokens;
    p.cachedTokens += a.totalCachedTokens;
    p.costUsd += a.totalCostUsd;
    p.savedUsd += a.cacheSavedUsd;

    for (const m of a.modelBreakdown) {
      let agg = modelMap.get(m.model);
      if (!agg) {
        agg = { model: m.model, turns: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, hitRatio: 0, costUsd: 0, savedUsd: 0 };
        modelMap.set(m.model, agg);
      }
      agg.turns += m.turns;
      agg.inputTokens += m.inputTokens;
      agg.cachedTokens += m.cachedTokens;
      agg.outputTokens += m.outputTokens;
      agg.costUsd += m.costUsd;
      agg.savedUsd += m.savedUsd;
    }

    for (const t of a.toolHotspots) {
      let agg = toolMap.get(t.name);
      if (!agg) {
        agg = { name: t.name, kind: t.kind, calls: 0, totalMs: 0, avgMs: 0, errors: 0 };
        toolMap.set(t.name, agg);
      }
      agg.calls += t.calls;
      agg.totalMs += t.totalMs;
      agg.errors += t.errors;
    }
  }

  const projects = Array.from(projectMap.values());
  for (const p of projects) p.hitRatio = p.inputTokens > 0 ? p.cachedTokens / p.inputTokens : 0;
  // Tokens first (AGENTS.md rule 2): an estimated cost is 0 for an unpriced model and must not push it out of the top six.
  projects.sort((a, b) => b.inputTokens - a.inputTokens || b.turns - a.turns);
  const topProjects = projects.slice(0, 6);

  const models = Array.from(modelMap.values());
  for (const m of models) m.hitRatio = m.inputTokens > 0 ? m.cachedTokens / m.inputTokens : 0;
  models.sort(byTokens);
  const topModels = models.slice(0, 6);

  const tools = Array.from(toolMap.values());
  for (const t of tools) t.avgMs = t.calls > 0 ? t.totalMs / t.calls : 0;
  tools.sort((a, b) => b.totalMs - a.totalMs || b.calls - a.calls);
  const topTools = tools.slice(0, 6);

  const result: CrossSessionStats = {
    generatedAt: new Date(nowMs).toISOString(),
    days,
    since: cutoffMs > 0 ? new Date(cutoffMs).toISOString() : null,
    sessionCount,
    turnCount,
    unpricedTurns,
    totalCostUsd,
    cacheSavedUsd,
    uncachedEquivalentUsd,
    wastedUsd,
    wastedTokens,
    bustCount,
    totalInputTokens,
    totalCachedTokens,
    totalOutputTokens,
    avgCacheHitRatio: totalInputTokens > 0 ? totalCachedTokens / totalInputTokens : 0,
    duplicateRequestsSkipped,
    projects: topProjects,
    models: topModels,
    tools: topTools,
  };
  statsShareTools.set(result, shareTools(tools));
  statsShareModels.set(result, shareModels(models));
  return result;
}

function fmtDuration(ms: number): string {
  if (ms >= 3_600_000) {
    const hrs = Math.floor(ms / 3_600_000);
    const mins = Math.round((ms % 3_600_000) / 60_000);
    return mins === 60 ? `${hrs + 1}h 0m` : `${hrs}h ${mins}m`;
  }
  if (ms >= 60_000) {
    const mins = Math.floor(ms / 60_000);
    const secs = Math.round((ms % 60_000) / 1000);
    return secs === 60 ? `${mins + 1}m 0s` : `${mins}m ${secs}s`;
  }
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

function bar(ratio: number, width: number): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const full = Math.round(clamped * width);
  return "█".repeat(full) + "░".repeat(Math.max(0, width - full));
}

const KNOWN_SHARE_TOOLS = new Map<string, string>([
  ["bash", "Bash"],
  ["read", "Read"],
  ["edit", "Edit"],
  ["write", "Write"],
  ["grep", "Grep"],
  ["glob", "Glob"],
  ["multiedit", "MultiEdit"],
  ["webfetch", "WebFetch"],
  ["websearch", "WebSearch"],
  ["todowrite", "TodoWrite"],
  ["notebookedit", "NotebookEdit"],
  ["agent", "Agent"],
  ["task", "Task"],
  ["lsp", "LSP"],
  ["skill", "Skill"],
  ["askuserquestion", "AskUserQuestion"],
  ["commandexecution", "CommandExecution"],
  ["fileedit", "FileEdit"],
  ["fileread", "FileRead"],
  ["search", "Search"],
  ["run_command", "run_command"],
  ["read_file", "read_file"],
  ["edit_file", "edit_file"],
  ["write_file", "write_file"],
  ["grep_search", "grep_search"],
  ["find_by_name", "find_by_name"],
  ["list_dir", "list_dir"],
  ["search_web", "search_web"],
  ["view_file", "view_file"],
  ["shell", "shell"],
  ["exec_command", "exec_command"],
  ["exec", "exec"],
  ["wait", "wait"],
  ["write_stdin", "write_stdin"],
  ["apply_patch", "apply_patch"],
  ["update_plan", "update_plan"],
  ["view_image", "view_image"],
  ["run_shell", "run_shell"],
  ["http", "http"],
  ["db", "db"],
  ["llm", "llm"],
]);

// A public model name: a known family, then only version numbers and known variant words. A name with anything else
// in it (an internal build, a canary tag, a private fine-tune) is shown as custom-model, never in part.
const KNOWN_MODEL_FAMILY = /^(?:claude-(?:opus|sonnet|haiku|mythos|fable)|claude|opus|sonnet|haiku|mythos|fable|gpt|o[134]|codex|gemini|deepseek|qwen\d*|llama|mistral|grok)(?=$|[-.]|\d)/i;
const KNOWN_MODEL_WORDS = new Set([
  "opus", "sonnet", "haiku", "mythos", "fable", "mini", "nano", "pro", "flash", "lite", "ultra", "preview", "latest", "exp",
  "experimental", "high", "low", "medium", "xhigh", "max", "codex", "turbo", "instruct", "chat", "coder", "reasoner",
  "thinking", "fast", "code", "large", "small", "o", "4o", "r1", "v2", "v3", "v4", "neon", "argon", "hydrogen", "carbon",
  "sol", "orchestrator", "image", "audio", "realtime", "search", "vision", "it",
]);

function isKnownModelName(name: string): boolean {
  const family = KNOWN_MODEL_FAMILY.exec(name);
  if (!family || name.length > 64) return false;
  const rest = name.slice(family[0].length);
  if (rest === "") return true;
  for (const token of rest.split(/[-.]/)) {
    if (token === "") continue;
    const t = token.toLowerCase();
    if (/^\d+$/.test(t) || /^\d+[bkm]$/.test(t) || /^a\d+b$/.test(t) || KNOWN_MODEL_WORDS.has(t)) continue;
    return false;
  }
  return true;
}
const KNOWN_MODEL_PROVIDER_PREFIX = /^(?:arn:aws:bedrock:[a-z0-9-]+:\d{12}:(?:inference-profile|foundation-model)\/|(?:us|eu|ap|global)\.(?:anthropic|amazon|meta|mistral)\.|(?:anthropic|openai|google|meta|mistral|deepseek|xai)\/)/i;

function sanitizeShareName(raw: string, kind: "tool" | "model"): string {
  const clean = raw.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g, "").replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!clean) return kind === "tool" ? "custom-tool" : "unknown";
  if (kind === "model") {
    let candidate = clean;
    if (KNOWN_MODEL_PROVIDER_PREFIX.test(candidate)) {
      candidate = candidate.replace(KNOWN_MODEL_PROVIDER_PREFIX, "");
    }
    // Strip trailing Bedrock version suffix like :0
    candidate = candidate.replace(/:\d+$/, "");
    if (/[\/\\\s]/.test(candidate)) return "custom-model";
    return isKnownModelName(candidate) ? candidate : "custom-model";
  }
  const lower = clean.toLowerCase();
  const known = KNOWN_SHARE_TOOLS.get(lower);
  if (known) return known;
  if (lower.startsWith("mcp__") || lower.startsWith("mcp:")) return "mcp-tool";
  return "custom-tool";
}

const statsShareTools = new WeakMap<CrossSessionStats, ToolHotspot[]>();
const statsShareModels = new WeakMap<CrossSessionStats, ModelStats[]>();

interface ShareDoctorFailure {
  tool: string;
  errors: number;
  sessions: number;
  maxStreak: number;
}

const doctorShareFailures = new WeakMap<DoctorReport, ShareDoctorFailure[]>();

function shareDoctorFailureRows(r: DoctorReport): ShareDoctorFailure[] {
  const cached = doctorShareFailures.get(r);
  if (cached) return cached;
  const merged = new Map<string, ShareDoctorFailure>();
  for (const f of r.failures) {
    const key = sanitizeShareName(f.tool, "tool");
    const cur = merged.get(key) ?? { tool: key, errors: 0, sessions: 0, maxStreak: 0 };
    cur.errors += f.errors;
    cur.sessions = Math.min(r.sessionCount, cur.sessions + f.sessions);
    cur.maxStreak = Math.max(cur.maxStreak, f.maxStreak);
    merged.set(key, cur);
  }
  return Array.from(merged.values()).sort((a, b) => b.errors - a.errors);
}

function shareModels(models: ModelStats[]): ModelStats[] {
  const map = new Map<string, ModelStats>();
  for (const m of models) {
    const key = sanitizeShareName(m.model, "model");
    const cur = map.get(key) ?? { model: key, turns: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0, savedUsd: 0, hitRatio: 0 };
    cur.turns += m.turns;
    cur.inputTokens += m.inputTokens;
    cur.cachedTokens += m.cachedTokens;
    cur.outputTokens += m.outputTokens;
    cur.costUsd += m.costUsd;
    cur.savedUsd += m.savedUsd;
    map.set(key, cur);
  }
  const out: ModelStats[] = [];
  for (const m of map.values()) {
    m.hitRatio = m.inputTokens > 0 ? m.cachedTokens / m.inputTokens : 0;
    out.push(m);
  }
  return out.sort(byTokens);
}

function shareTools(tools: ToolHotspot[]): ToolHotspot[] {
  const map = new Map<string, ToolHotspot>();
  for (const t of tools) {
    const key = sanitizeShareName(t.name, "tool");
    const cur = map.get(key) ?? { name: key, kind: t.kind, calls: 0, totalMs: 0, avgMs: 0, errors: 0 };
    cur.calls += t.calls;
    cur.totalMs += t.totalMs;
    cur.errors += t.errors;
    cur.avgMs = cur.calls > 0 ? cur.totalMs / cur.calls : 0;
    map.set(key, cur);
  }
  return Array.from(map.values()).sort((a, b) => b.totalMs - a.totalMs || b.calls - a.calls);
}

export function toShareStats(stats: CrossSessionStats): Record<string, unknown> {
  return {
    share: true,
    generatedAt: stats.generatedAt,
    days: stats.days,
    since: stats.since,
    sessionCount: stats.sessionCount,
    turnCount: stats.turnCount,
    totalInputTokens: stats.totalInputTokens,
    totalCachedTokens: stats.totalCachedTokens,
    totalOutputTokens: stats.totalOutputTokens,
    avgCacheHitRatio: stats.avgCacheHitRatio,
    bustCount: stats.bustCount,
    wastedTokens: stats.wastedTokens,
    estApiCostUsd: {
      total: stats.totalCostUsd,
      withoutCache: stats.uncachedEquivalentUsd,
      cacheSaved: stats.cacheSavedUsd,
      bustWaste: stats.wastedUsd,
      unpricedTurns: stats.unpricedTurns,
    },
    models: (statsShareModels.get(stats) ?? shareModels(stats.models)).slice(0, 4),
    tools: (statsShareTools.get(stats) ?? shareTools(stats.tools)).slice(0, 4),
  };
}

export function toShareDoctorReport(r: DoctorReport): Record<string, unknown> {
  return {
    share: true,
    generatedAt: r.generatedAt,
    days: r.days,
    since: r.since,
    sessionCount: r.sessionCount,
    turnCount: r.turnCount,
    totalInputTokens: r.totalInputTokens,
    totalCachedTokens: r.totalCachedTokens,
    totalOutputTokens: r.totalOutputTokens,
    avgCacheHitRatio: r.avgCacheHitRatio,
    bustCount: r.bustCount,
    wastedTokens: r.wastedTokens,
    errorCount: r.errorCount,
    toolCallCount: r.toolCallCount,
    toolErrorRate: r.toolErrorRate,
    checkErrorCount: r.checkErrorCount,
    otherErrorCount: r.otherErrorCount,
    estApiCostUsd: {
      total: r.totalCostUsd,
      cacheSaved: r.cacheSavedUsd,
      bustWaste: r.wastedUsd,
      unpricedTurns: r.unpricedTurns,
    },
    bustCauses: r.bustCauses.slice(0, 4).map((c) => ({
      cause: c.cause,
      title: c.title,
      fix: c.fix,
      count: c.count,
      wastedTokens: c.wastedTokens,
    })),
    failures: shareDoctorFailureRows(r).slice(0, 4),
    retryLoopCount: r.retryLoops.length,
    contextPressureCount: Math.max(r.contextPressureCount, r.contextPressure.length),
    context: {
      inputTokens: r.context.inputTokens,
      input: shareContextInput(r.context.input),
      startup: r.context.startup.map(({ largest: _largest, ...rest }) => ({ ...rest, parts: shareContextInput(rest.parts) })),
      unattributedTokens: r.context.unattributedTokens,
    },
  };
}

/**
 * The input breakdown with only names that are safe to share: built-in tool names, `MCP tools` for every MCP
 * server or tool, `other tools` for anything unrecognised, harness kinds, and no file names.
 */
function shareContextInput(input: ContextShare[]): ContextShare[] {
  return mergeShares([input.map((s) => {
    const out: ContextShare = { source: s.source, name: undefined, path: undefined, tokens: s.tokens, measured: s.measured };
    out.name = shareContextName(s.source, s.name);
    return out;
  })]);
}

function shareContextName(source: ContextShare["source"], name: string | undefined): string | undefined {
  if (!name) return undefined;
  if (source === "toolResult" || source === "toolCall" || source === "image") {
    const safe = sanitizeShareName(name, "tool");
    return safe === "mcp-tool" ? "MCP tools" : safe === "custom-tool" ? "other tools" : safe;
  }
  if (source === "toolDefs") return name === "built-in" ? "built-in" : "MCP";
  if (source === "injected") return /^[a-z][a-z_]{0,40}$/.test(name) ? name : "other";
  // Only well-known memory file names; a project's own file name could name the project. Never a path.
  if (source === "memory") return SHARE_MEMORY_NAMES.has(name) ? name : "memory file";
  return undefined;
}

const SHARE_MEMORY_NAMES: ReadonlySet<string> = new Set(["CLAUDE.md", "AGENTS.md", "MEMORY.md", "GEMINI.md", "CLAUDE.local.md"]);

/** Share of all uncached input that cache busts re-sent, 0..1. */
function bustShareOfNewInput(inputTokens: number, cachedTokens: number, wastedTokens: number): number {
  const fresh = Math.max(0, inputTokens - cachedTokens);
  return fresh > 0 ? Math.min(1, wastedTokens / fresh) : 0;
}

/**
 * "2,733 failed of 102k tool calls (2.7%): 650 were checks (tests, builds, linters), 2,083 other". The check split is
 * by command name (isCheckCommand), and the text says so.
 */
export function failedOfCalls(failed: number, calls: number, checks: number): string {
  const rate = calls > 0 ? (failed / calls) * 100 : 0;
  const pct = rate > 0 && rate < 0.1 ? "<0.1" : rate.toFixed(1);
  const base = `${fmtCount(failed)} failed of ${calls >= 10_000 ? fmtTokens(calls) : fmtCount(calls)} tool calls (${pct}%)`;
  if (failed === 0) return base;
  return `${base}: ${fmtCount(checks)} ${checks === 1 ? "was a check" : "were checks"} (tests, builds, linters, by command name), ${fmtCount(failed - checks)} other`;
}

function fmtUsd(n: number): string {
  return `${n < 0 ? "-" : ""}$${Math.abs(n).toFixed(2)}`;
}

export function formatStatsReport(stats: CrossSessionStats, useColor: boolean, share = false, usd = false): string {
  const c = (code: string, text: string): string => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);
  const dim = (s: string) => c("2", s);
  const bold = (s: string) => c("1", s);
  const cyan = (s: string) => c("38;2;92;200;236", s);
  const mint = (s: string) => c("38;2;52;211;153", s);
  const coral = (s: string) => c("38;2;255;93;93", s);
  const amber = (s: string) => c("38;2;251;191;36", s);
  const pill = useColor ? "\x1b[1;38;2;0;0;0;48;2;92;200;236m vrel \x1b[0m" : "[vrel]";

  const windowLabel = stats.days > 0 ? `last ${stats.days} day${stats.days === 1 ? "" : "s"}` : "all time";
  const lines: string[] = [];
  lines.push("");
  lines.push(
    `  ${pill}  ${bold(share ? "AGENT RECEIPT" : "AGENT STATS")}  ${dim("·")}  ${windowLabel}  ${dim("·")}  ${stats.sessionCount} sessions  ${dim("·")}  ${stats.turnCount} turns`,
  );
  lines.push(`  ${dim("─".repeat(74))}`);

  if (stats.sessionCount === 0) {
    lines.push("");
    lines.push(`  No local sessions found for ${windowLabel}.`);
    lines.push(`  Run ${cyan("vrel demo")} for the built-in trace.`);
    lines.push("");
    return lines.join("\n");
  }

  const hitPct = `${(stats.avgCacheHitRatio * 100).toFixed(1)}%`;
  const fresh = Math.max(0, stats.totalInputTokens - stats.totalCachedTokens);
  const col = (s: string) => s.padEnd(19);
  lines.push("");
  lines.push(`  ${dim(col("TOKENS"))}${dim(col("CACHE HIT"))}${dim(col("RE-SENT BY BUSTS"))}${dim("CACHE BUSTS")}`);
  lines.push(
    `  ${bold(col(fmtTokens(stats.totalInputTokens + stats.totalOutputTokens)))}${cyan(bold(col(hitPct)))}${(stats.bustCount > 0 ? coral : dim)(bold(col(fmtTokens(stats.wastedTokens))))}${(stats.bustCount > 0 ? coral : dim)(bold(String(stats.bustCount)))}`,
  );
  lines.push(
    `  ${dim(`${fmtTokens(stats.totalInputTokens)} in (${fmtTokens(stats.totalCachedTokens)} cached, ${fmtTokens(fresh)} new)  ·  ${fmtTokens(stats.totalOutputTokens)} out`)}`,
  );
  const bustShare = bustShareOfNewInput(stats.totalInputTokens, stats.totalCachedTokens, stats.wastedTokens);
  if (bustShare >= 0.005) {
    lines.push(`  ${amber(`${fmtTokens(stats.wastedTokens)} of the new input (${(bustShare * 100).toFixed(0)}%) was context re-sent after ${fmtCount(stats.bustCount)} cache bust${stats.bustCount === 1 ? "" : "s"}`)}`);
  }
  if (usd) {
    const unpriced = stats.unpricedTurns > 0 ? `  ·  ${stats.unpricedTurns} unpriced turns excluded` : "";
    lines.push(
      `  ${dim(`Est. API-equivalent ${fmtUsd(stats.totalCostUsd)}  ·  cache saved ${fmtUsd(stats.cacheSavedUsd)}  ·  bust waste ${fmtUsd(stats.wastedUsd)}${unpriced}`)}`,
    );
  }

  if (!share && stats.projects.length > 0) {
    lines.push("");
    lines.push(`  ${bold("PROJECTS")}`);
    const maxTok = Math.max(1, ...stats.projects.map((p) => p.inputTokens));
    for (const p of [...stats.projects].sort((x, y) => y.inputTokens - x.inputTokens)) {
      const name = p.name.length > 22 ? p.name.slice(0, 21) + "…" : p.name.padEnd(22);
      const b = cyan(bar(p.inputTokens / maxTok, 12));
      const tok = fmtTokens(p.inputTokens).padStart(8);
      const hit = `${(p.hitRatio * 100).toFixed(0)}% hit`.padStart(7);
      const cost = usd ? `  ${fmtUsd(p.costUsd).padStart(9)}` : "";
      const meta = dim(`${String(p.sessions).padStart(3)}s · ${p.turns}t`);
      lines.push(`  ${name}  ${b}  ${bold(tok)}  ${mint(hit)}${cost}  ${meta}`);
    }
  }

  const byInput = <T extends { inputTokens: number }>(rows: T[]): T[] => [...rows].sort((x, y) => y.inputTokens - x.inputTokens);
  const modelRows = byInput(share ? statsShareModels.get(stats) ?? shareModels(stats.models) : stats.models).slice(0, share ? 4 : 6);
  if (modelRows.length > 0) {
    lines.push("");
    lines.push(`  ${bold("MODELS")}`);
    const maxTok = Math.max(1, ...modelRows.map((m) => m.inputTokens));
    for (const m of modelRows) {
      const name = m.model.length > 22 ? m.model.slice(0, 21) + "…" : m.model.padEnd(22);
      const b = mint(bar(m.inputTokens / maxTok, 12));
      const tok = `${fmtTokens(m.inputTokens)} in`.padStart(10);
      const hit = `${(m.hitRatio * 100).toFixed(0)}% hit`.padStart(7);
      const priced = m.costUsd > 0 || getModelPrice(m.model, m.inputTokens) !== undefined;
      const cost = usd ? `  ${(priced ? fmtUsd(m.costUsd) : "unpriced").padStart(9)}` : "";
      lines.push(`  ${name}  ${b}  ${bold(tok)}  ${cyan(hit)}  ${dim(`${fmtTokens(m.outputTokens)} out`)}${cost}`);
    }
  }

  const toolRows = share ? (statsShareTools.get(stats) ?? shareTools(stats.tools)).slice(0, 4) : stats.tools.slice(0, 6);
  if (toolRows.length > 0) {
    lines.push("");
    lines.push(`  ${bold("TOOL HOTSPOTS")}`);
    const maxMs = Math.max(1, ...toolRows.map((t) => t.totalMs));
    for (const t of toolRows) {
      const name = t.name.length > 22 ? t.name.slice(0, 21) + "…" : t.name.padEnd(22);
      const b = amber(bar(t.totalMs / maxMs, 12));
      const dur = fmtDuration(t.totalMs).padStart(8);
      const calls = `${t.calls}x`.padStart(6);
      const err = t.errors > 0 ? coral(`  ${t.errors} err`) : "";
      lines.push(`  ${name}  ${b}  ${bold(dur)}  ${dim(calls)}${err}`);
    }
  }

  lines.push("");
  lines.push(
    share
      ? `  ${dim("Generated locally with")} ${cyan("vrel stats --share")} ${dim("· vrel.dev")}`
      : `  ${dim("Run")} ${cyan("vrel doctor")} ${dim("for causes and fixes, or")} ${cyan("vrel")} ${dim("to open a session.")}`,
  );
  lines.push("");
  return lines.join("\n");
}

export interface DoctorBustCause {
  cause: BustCause;
  title: string;
  fix: string;
  count: number;
  wastedTokens: number;
  wastedUsd: number;
  /** Sessions with at least one bust of this cause; `sessions[]` lists the top 3 of them. */
  sessionCount: number;
  sessions: Array<{ id: string; label: string; count: number; wastedTokens: number; wastedUsd: number }>;
}

/** One failing call of a tool, grouped by the same call identity retry loops use. */
export interface DoctorFailureCall {
  /** The call (its primary argument, redacted and clipped). */
  call: string;
  failures: number;
  sessions: number;
  /** The latest failure of this call: open it with `vrel inspect <sessionId>` and look at `turn`. */
  example: { sessionId: string; turn: number; error: string };
}

export interface DoctorFailure {
  tool: string;
  errors: number;
  sessions: number;
  maxStreak: number;
  latestSession: string;
  latestSessionId: string;
  latestArg: string;
  latestSnippet: string;
  latestMtimeMs: number;
  /** The most repeated failing calls of this tool, most failures first, at most DOCTOR_FAILURE_CALLS. */
  calls: DoctorFailureCall[];
}

export interface DoctorRetryLoop {
  /** The id of this loop's finding in findings[]. */
  id: string;
  session: string;
  sessionId: string;
  tool: string;
  /** The one call that looped (its primary argument, redacted). */
  call: string;
  /** Failures of this call in runs of RETRY_LOOP_MIN or more. */
  failures: number;
  /** Its longest run of failures in a row. */
  maxStreak: number;
  latestSnippet: string;
}

export interface DoctorPressure {
  session: string;
  sessionId: string;
  summary: string;
  path: string;
  mtimeMs: number;
  contextFillRatio: number;
  latestContextTokens: number;
  contextWindow: number;
}

export type ContextAgent = "claude" | "codex" | "antigravity" | "gemini";

export interface DoctorStartup {
  agent: ContextAgent;
  /** Main sessions whose first request is in the window and that started fresh (not resumed or forked); not subagents. */
  sessions: number;
  /** This agent's other sessions in the window: subagents, resumed or forked sessions, ones that began before the window. */
  excludedSessions: number;
  medianTokens: number;
  /** Median of each part over those sessions; memory files merged, MCP tool definitions merged as `MCP`. */
  parts: ContextShare[];
  /** True when the parts come from recorded text; otherwise one combined start-up number. */
  split: boolean;
  /** Start-up context (and its copies after compactions) as a share of all of this agent's input tokens. */
  shareOfInput: number;
  /** Input tokens of this agent in the window. */
  inputTokens: number;
  /** Tokens the start-up context took over every request of this agent in the window (shareOfInput * inputTokens). */
  carryTokens: number;
  /** Estimate: the part of carryTokens on the cached side of its requests, apportioned by each request's cached share. */
  carryCachedTokens: number;
  largest: Array<{ id: string; label: string; tokens: number }>;
}

/** Declared flat (not extending ContextItem) so its key order is the same natively and under Node. */
export interface DoctorContextItem {
  source: ContextShare["source"];
  name?: string;
  /** The memory file's path where the transcript records it. Never in --share output. */
  path?: string;
  tokens: number;
  measured: boolean;
  turn: number;
  label?: string;
  requests: number;
  carryTokens: number;
  /** Estimate: the part of carryTokens on the cached side of the requests that carried it. */
  carryCachedTokens: number;
  inWindow: boolean;
  sessionId: string;
  session: string;
}

export interface DoctorContext {
  /** Input tokens of every request in the window; the shares below sum to it. */
  inputTokens: number;
  /** What all input tokens were spent reading, by source and name. Splits inside a step are estimates. */
  input: ContextShare[];
  startup: DoctorStartup[];
  heaviest: DoctorContextItem[];
  unattributedTokens: number;
}

/**
 * What a finding's `tokens` counts. `resent`: uncached input sent again (cache busts). `carried`: input carried on
 * later requests, tokens times the requests that carried them, mostly read from cache. `count`: no token figure.
 */
export type ImpactBasis = "resent" | "carried" | "count";

export interface DoctorImpact {
  count: number;
  tokens?: number;
  basis: ImpactBasis;
  /** Every session the finding covers; the finding's `sessions[]` lists at most a few of them. */
  sessions: number;
  /** For `carried`: estimated tokens on the cached side of the requests that carried them. */
  cachedTokens?: number;
  /** For `carried`: estimated tokens on the uncached side. */
  uncachedTokens?: number;
}

/** One thing to act on, in a shape an agent can work through: what, how vrel knows, how much, what to do, where. */
export interface DoctorFinding {
  /** Unique within a report and stable between runs on the same data, e.g. `cache-bust.ttl` or `tool-failure.Bash`. */
  id: string;
  kind: "cacheBust" | "retryLoop" | "toolFailure" | "contextPressure" | "contextItem" | "startupContext";
  severity: "error" | "warn";
  title: string;
  evidence: string;
  impact: DoctorImpact;
  fix: string;
  /** Sessions to look at next with `vrel inspect <id>`: the top few, in the order the finding says. */
  sessions: Array<{ id: string; label: string }>;
}

export interface DoctorReport {
  /** When the report was made (ISO); live sessions keep growing, so two runs can differ. */
  generatedAt: string;
  days: number;
  /** Start of the window (ISO), or null for all time. */
  since: string | null;
  sessionCount: number;
  turnCount: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  avgCacheHitRatio: number;
  /** Requests skipped because another session in the scan already counted them (a forked or copied transcript). */
  duplicateRequestsSkipped: number;
  bustCount: number;
  wastedTokens: number;
  errorCount: number;
  /** Tool calls in the window, failed or not: the base for errorCount. */
  toolCallCount: number;
  /** errorCount / toolCallCount (0 with no calls). */
  toolErrorRate: number;
  /**
   * Failed calls that ran a test, build, linter or type check, split from the rest by command name only
   * (`isCheckCommand` in src/insight.ts). The agent's feedback loop rather than waste; part of errorCount.
   */
  checkErrorCount: number;
  /** errorCount minus checkErrorCount. */
  otherErrorCount: number;
  /** Ordered by FINDING_ORDER: severity, then basis, then tokens. */
  findings: DoctorFinding[];
  unpricedTurns: number;
  totalCostUsd: number;
  cacheSavedUsd: number;
  wastedUsd: number;
  bustCauses: DoctorBustCause[];
  failures: DoctorFailure[];
  retryLoops: DoctorRetryLoop[];
  /** Sessions at 75% or more of their window; contextPressure[] lists the fullest few. */
  contextPressureCount: number;
  contextPressure: DoctorPressure[];
  context: DoctorContext;
}

export const CONTEXT_AGENT_TITLE: Record<ContextAgent, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  gemini: "Gemini CLI",
};
const CONTEXT_AGENTS: ContextAgent[] = ["claude", "codex", "antigravity", "gemini"];

/** The `startup[].agent` value (JSON API, kept as it was) for the tool that wrote the session. */
function contextAgent(session: DiscoveredSession): ContextAgent | undefined {
  const agent = sessionAgent(session.kind, session.path, session.agent);
  if (agent === "claude-code") return "claude";
  if (agent === "gemini-cli") return "gemini";
  return agent;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

/** Start-up part key for medians: memory files merged, MCP servers merged. */
function startupPartKey(share: ContextShare): { key: string; source: ContextShare["source"]; name?: string } {
  if (share.source === "memory") return { key: "memory", source: "memory" };
  if (share.source === "toolDefs") return share.name === "built-in" ? { key: "toolDefs:built-in", source: "toolDefs", name: "built-in" } : { key: "toolDefs:MCP", source: "toolDefs", name: "MCP" };
  return { key: `${share.source}:${share.name ?? ""}`, source: share.source, name: share.name };
}

interface StartupAcc {
  totals: number[];
  parts: Map<string, { source: ContextShare["source"]; name?: string; values: number[] }>;
  split: number;
  largest: Array<{ id: string; label: string; tokens: number }>;
}

interface ContextAcc {
  inputs: ShareTotals;
  inputTokens: number;
  unattributed: number;
  agentInput: Map<ContextAgent, number>;
  agentStartupCarry: Map<ContextAgent, number>;
  agentStartupCarryCached: Map<ContextAgent, number>;
  /** Sessions in the window per agent, counted or not as start-ups. */
  agentSessions: Map<ContextAgent, number>;
  startups: Map<ContextAgent, StartupAcc>;
  items: DoctorContextItem[];
  heavy: DoctorContextItem[];
}

function newContextAcc(): ContextAcc {
  return {
    inputs: newShareTotals(), inputTokens: 0, unattributed: 0, agentInput: new Map(), agentStartupCarry: new Map(), agentStartupCarryCached: new Map(),
    agentSessions: new Map(), startups: new Map(), items: [], heavy: [],
  };
}

function bump(map: Map<ContextAgent, number>, agent: ContextAgent, n: number): void {
  map.set(agent, (map.get(agent) ?? 0) + n);
}

function addSessionContext(acc: ContextAcc, ctx: ContextReport, agent: ContextAgent | undefined, sessionStartCounted: boolean, subagent: boolean, id: string, label: string): void {
  addShares(acc.inputs, ctx.input);
  acc.inputTokens += ctx.inputTokens;
  acc.unattributed += ctx.unattributedTokens;
  if (!agent) return;
  bump(acc.agentInput, agent, ctx.inputTokens);
  bump(acc.agentStartupCarry, agent, ctx.startup?.carryTokens ?? 0);
  bump(acc.agentStartupCarryCached, agent, ctx.startup?.carryCachedTokens ?? 0);
  const st = ctx.startup;
  if (st && sessionStartCounted && !subagent && st.freshStart) {
    let s = acc.startups.get(agent);
    if (!s) {
      s = { totals: [], parts: new Map(), split: 0, largest: [] };
      acc.startups.set(agent, s);
    }
    s.totals.push(st.tokens);
    // Part medians are taken over the sessions whose start-up was split; a session with one combined number has no
    // parts, and counting it as zeros would pull every median down.
    if (st.split) {
      const n = s.split;
      s.split += 1;
      const seen = new Map<string, number>();
      for (const part of st.parts) {
        const k = startupPartKey(part);
        seen.set(k.key, (seen.get(k.key) ?? 0) + part.tokens);
        if (!s.parts.has(k.key)) s.parts.set(k.key, { source: k.source, name: k.name, values: new Array<number>(n).fill(0) });
      }
      for (const [key, p] of s.parts) p.values.push(seen.get(key) ?? 0);
    }
    s.largest.push({ id, label, tokens: st.tokens });
    s.largest.sort((a, b) => b.tokens - a.tokens);
    if (s.largest.length > 3) s.largest.length = 3;
  }
  for (const item of ctx.heaviest) {
    const entry: DoctorContextItem = {
      source: item.source, name: item.name, path: item.path, tokens: item.tokens, measured: item.measured, turn: item.turn, label: item.label,
      requests: item.requests, carryTokens: item.carryTokens, carryCachedTokens: item.carryCachedTokens, inWindow: item.inWindow, sessionId: id, session: label,
    };
    acc.items.push(entry);
    if (isHeavyContextItem(item, ctx.inputTokens)) acc.heavy.push(entry);
  }
  if (acc.items.length > 200) {
    acc.items.sort((a, b) => b.carryTokens - a.carryTokens);
    acc.items.length = 50;
  }
}

function roundedItem(x: DoctorContextItem): DoctorContextItem {
  return {
    source: x.source, name: x.name, path: x.path ? redactSecrets(x.path) : undefined, tokens: Math.round(x.tokens), measured: x.measured, turn: x.turn,
    label: x.label, requests: x.requests, carryTokens: Math.round(x.carryTokens), carryCachedTokens: Math.round(x.carryCachedTokens), inWindow: x.inWindow,
    sessionId: x.sessionId, session: x.session,
  };
}

/** Doctor's input rows: one per memory file (with its path), at most this many memory rows, the rest merged by name. */
const MAX_MEMORY_ROWS = 12;

function finishContext(acc: ContextAcc): DoctorContext {
  const startup: DoctorStartup[] = [];
  for (const agent of CONTEXT_AGENTS) {
    const s = acc.startups.get(agent);
    if (!s || s.totals.length === 0) continue;
    const parts: ContextShare[] = [];
    for (const p of s.parts.values()) {
      const tokens = median(p.values);
      if (tokens <= 0) continue;
      parts.push({ source: p.source, name: p.name, path: undefined, tokens, measured: false });
    }
    // No session recorded its parts: the one combined number is the only part.
    if (s.split === 0) parts.push({ source: "startup", name: undefined, path: undefined, tokens: median(s.totals), measured: false });
    parts.sort((a, b) => b.tokens - a.tokens);
    const input = acc.agentInput.get(agent) ?? 0;
    const carry = acc.agentStartupCarry.get(agent) ?? 0;
    startup.push({
      agent, sessions: s.totals.length, excludedSessions: Math.max(0, (acc.agentSessions.get(agent) ?? 0) - s.totals.length),
      medianTokens: median(s.totals), parts, split: s.split * 2 > s.totals.length,
      shareOfInput: input > 0 ? carry / input : 0, inputTokens: input, carryTokens: Math.round(carry),
      carryCachedTokens: Math.round(acc.agentStartupCarryCached.get(agent) ?? 0), largest: s.largest,
    });
  }
  // A week can load hundreds of distinct memory files; keep the largest as rows of their own and merge the rest.
  const shares = shareTotals(acc.inputs);
  const input: ContextShare[] = [];
  let memoryRows = 0;
  const overflow = newShareTotals();
  for (const x of shares) {
    if (x.source === "memory" && x.path) {
      if (memoryRows >= MAX_MEMORY_ROWS) {
        addShares(overflow, [{ source: x.source, name: x.name, path: undefined, tokens: x.tokens, measured: x.measured }]);
        continue;
      }
      memoryRows += 1;
    }
    input.push(x);
  }
  const merged = mergeShares([input, shareTotals(overflow)]);
  return {
    inputTokens: Math.round(acc.inputTokens),
    input: merged.map((x) => ({ source: x.source, name: x.name, path: x.path ? redactSecrets(x.path) : undefined, tokens: Math.round(x.tokens), measured: x.measured })),
    startup,
    heaviest: acc.items.sort((a, b) => b.carryTokens - a.carryTokens).slice(0, 10).map((x) => roundedItem(x)),
    unattributedTokens: Math.round(acc.unattributed),
  };
}

/** Labels of the sessions failure examples name; kept beside the report, not in its JSON. */
const doctorSessionLabels = new WeakMap<DoctorReport, Map<string, string>>();

/** Most repeated failing calls kept per tool in doctor's failures[] and toolFailure findings. */
const DOCTOR_FAILURE_CALLS = 5;

interface FailureCallAcc {
  tool: string;
  call: string;
  failures: number;
  sessionSet: Set<string>;
  exampleMtimeMs: number;
  example: { sessionId: string; turn: number; error: string };
}

/** The first line of an error, redacted and clipped, for a failure example. */
function firstErrorLine(snippet: string): string {
  const line = redactSecrets(snippet).split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
  return clipText(line.trim(), 160);
}

/** Streams every local session in the window and reports what is wasting tokens or failing. */
export function collectDoctorReport(options: CollectStatsOptions = {}): DoctorReport {
  const days = options.days ?? 7;
  const nowMs = Date.now();
  const cutoffMs = days > 0 ? nowMs - days * 86_400_000 : 0;
  const eligible = discoverLocalSessions({ ...options, sinceMs: cutoffMs, limit: options.limit ?? 0 });
  const report: DoctorReport = {
    generatedAt: new Date(nowMs).toISOString(), days, since: cutoffMs > 0 ? new Date(cutoffMs).toISOString() : null,
    sessionCount: 0, turnCount: 0, totalInputTokens: 0, totalCachedTokens: 0, totalOutputTokens: 0, avgCacheHitRatio: 0,
    duplicateRequestsSkipped: 0, bustCount: 0, wastedTokens: 0, errorCount: 0, toolCallCount: 0, toolErrorRate: 0, checkErrorCount: 0, otherErrorCount: 0, findings: [], unpricedTurns: 0, totalCostUsd: 0, cacheSavedUsd: 0, wastedUsd: 0,
    bustCauses: [], failures: [], retryLoops: [], contextPressureCount: 0, contextPressure: [],
    context: { inputTokens: 0, input: [], startup: [], heaviest: [], unattributedTokens: 0 },
  };
  const contextAcc = newContextAcc();
  const causes = new Map<BustCause, DoctorBustCause>();
  // Agents whose busts had no cause in the transcript: what to do about those depends on the agent.
  const unknownProviders = new Set<Turn["provider"]>();
  const failures = new Map<string, DoctorFailure & { sessionSet: Set<string> }>();
  const failureCalls = new Map<string, FailureCallAcc>();
  const sessionLabels = new Map<string, string>();
  const shareFailures = new Map<string, { tool: string; errors: number; maxStreak: number; sessionSet: Set<string> }>();
  const seenRequests = new Set<string>();
  for (let idx = 0; idx < eligible.length; idx++) {
    const session = eligible[idx]!;
    if (options.onProgress && (idx === 0 || (idx + 1) % 25 === 0 || idx + 1 === eligible.length)) {
      options.onProgress(idx + 1, eligible.length);
    }
    let store: VrelStore;
    let context: ContextReport | undefined;
    let startCounted = false;
    let ownWindows: WindowEvidenceMap;
    try {
      const whole = loadLocalSession(session, { maxTurns: 0, statsOnly: true });
      ownWindows = addWindowEvidence(whole.turns);
      const dup = duplicateTurns(whole.turns, seenRequests);
      const counted = (t: Turn): boolean => inWindow(t, cutoffMs) && !dup.has(t);
      // Blocks are tracked over the whole session; the window and the duplicates decide only which requests are counted.
      context = buildContextReport(whole.turns, { counted, heaviest: 10 });
      const head = whole.turns.find((t) => t.contextAdded);
      startCounted = head !== undefined && counted(head);
      store = filterStoreByCutoff(whole, cutoffMs);
      if (dup.size > 0) {
        const kept = store.turns.filter((t) => !dup.has(t));
        report.duplicateRequestsSkipped += store.turns.length - kept.length;
        store = { ...store, turns: kept };
      }
    } catch {
      continue;
    }
    if (store.turns.length === 0) continue;
    const a = computeSessionAnalytics(store, context, session.id, { session: ownWindows });
    const safeLabel = boundedLabel(session.label);
    const safeSummary = clipText(redactSecrets(session.summary ?? "").replace(/\s+/g, " ").trim(), 120);
    report.sessionCount += 1;
    report.turnCount += a.totalTurns;
    report.unpricedTurns += a.unpricedTurns;
    report.totalCostUsd += a.totalCostUsd;
    report.cacheSavedUsd += a.cacheSavedUsd;
    report.bustCount += a.bustCount;
    report.wastedUsd += a.wastedUsd;
    report.wastedTokens += a.wastedTokens;
    report.errorCount += a.errorCount;
    report.toolCallCount += a.toolCallCount;
    report.checkErrorCount += a.checkErrorCount;
    report.totalInputTokens += a.totalInputTokens;
    report.totalCachedTokens += a.totalCachedTokens;
    report.totalOutputTokens += a.totalOutputTokens;
    const agent = contextAgent(session);
    if (agent) bump(contextAcc.agentSessions, agent, 1);
    if (context) addSessionContext(contextAcc, context, agent, startCounted, session.parentSessionId !== undefined, session.id, safeLabel);

    for (const c of a.bustCauses) {
      let agg = causes.get(c.cause);
      if (!agg) {
        agg = { cause: c.cause, title: c.title, fix: c.fix, count: 0, wastedTokens: 0, wastedUsd: 0, sessionCount: 0, sessions: [] };
        causes.set(c.cause, agg);
      }
      // Sessions disagree on the fix (a subagent's 5m cache and a main thread's): fall back to the cause's general fix.
      if (agg.fix !== c.fix) agg.fix = BUST_CAUSE_FIX[c.cause];
      if (c.cause === "other") {
        const provider = store.turns.find((t) => t.autopsy?.status === "bust" && t.autopsy.cause === "other")?.provider;
        if (provider) unknownProviders.add(provider);
      }
      agg.count += c.count;
      agg.wastedTokens += c.wastedTokens;
      agg.wastedUsd += c.wastedUsd;
      agg.sessionCount += 1;
      agg.sessions.push({ id: session.id, label: safeLabel, count: c.count, wastedTokens: c.wastedTokens, wastedUsd: c.wastedUsd });
    }
    for (const e of a.errorSamples) {
      let agg = failures.get(e.toolName);
      if (!agg) {
        agg = {
          tool: e.toolName, errors: 0, sessions: 0, maxStreak: 0, latestSession: "", latestSessionId: "", latestArg: "", latestSnippet: "",
          latestMtimeMs: 0, calls: [], sessionSet: new Set<string>(),
        };
        failures.set(e.toolName, agg);
      }
      agg.errors += 1;
      agg.sessionSet.add(session.path);
      const callId = `${e.toolName}\u0000${e.key}`;
      let call = failureCalls.get(callId);
      if (!call) {
        call = {
          tool: e.toolName, call: clipText(redactSecrets(e.arg).replace(/\s+/g, " ").trim(), 160), failures: 0, sessionSet: new Set<string>(),
          exampleMtimeMs: -1, example: { sessionId: "", turn: 0, error: "" },
        };
        failureCalls.set(callId, call);
      }
      call.failures += 1;
      call.sessionSet.add(session.path);
      if (session.mtimeMs >= call.exampleMtimeMs) {
        call.exampleMtimeMs = session.mtimeMs;
        call.example = { sessionId: session.id, turn: e.turnNumber, error: firstErrorLine(e.snippet) };
        sessionLabels.set(session.id, safeLabel);
      }
      const shareKey = sanitizeShareName(e.toolName, "tool");
      let shareAgg = shareFailures.get(shareKey);
      if (!shareAgg) {
        shareAgg = { tool: shareKey, errors: 0, maxStreak: 0, sessionSet: new Set<string>() };
        shareFailures.set(shareKey, shareAgg);
      }
      shareAgg.errors += 1;
      shareAgg.sessionSet.add(session.path);
      if (session.mtimeMs >= agg.latestMtimeMs) {
        agg.latestMtimeMs = session.mtimeMs;
        agg.latestSession = safeLabel;
        agg.latestSessionId = session.id;
        agg.latestArg = e.arg;
        agg.latestSnippet = e.snippet;
      }
    }
    for (const loop of a.retryLoops) {
      const agg = failures.get(loop.display);
      if (agg) agg.maxStreak = Math.max(agg.maxStreak, loop.maxStreak);
      const shareAgg = shareFailures.get(sanitizeShareName(loop.display, "tool"));
      if (shareAgg) shareAgg.maxStreak = Math.max(shareAgg.maxStreak, loop.maxStreak);
      report.retryLoops.push({
        id: retryLoopId(loop.display, session.id, loop.signature),
        session: safeLabel, sessionId: session.id, tool: loop.display, call: redactSecrets(loop.topArg), failures: loop.failures, maxStreak: loop.maxStreak,
        latestSnippet: loop.latestSnippet,
      });
    }
    // Only a session whose window is recorded or shown by its own requests can be called nearly full.
    const pressure: DoctorPressure = {
      session: safeLabel, sessionId: session.id, summary: safeSummary, path: redactSecrets(session.path), mtimeMs: session.mtimeMs,
      contextFillRatio: a.contextFillRatio, latestContextTokens: a.latestContextTokens, contextWindow: a.contextWindow,
    };
    if (a.contextWindow > 0 && a.contextFillRatio >= 0.75) report.contextPressure.push(pressure);
  }
  report.avgCacheHitRatio = report.totalInputTokens > 0 ? report.totalCachedTokens / report.totalInputTokens : 0;
  report.toolErrorRate = report.toolCallCount > 0 ? report.errorCount / report.toolCallCount : 0;
  report.otherErrorCount = report.errorCount - report.checkErrorCount;
  for (const c of causes.values()) if (c.cause === "other" && unknownProviders.size > 1) c.fix = unknownCauseFix(unknownProviders);
  report.bustCauses = Array.from(causes.values()).sort((x, y) => y.wastedTokens - x.wastedTokens || y.count - x.count);
  for (const c of report.bustCauses) c.sessions = c.sessions.sort((x, y) => y.wastedTokens - x.wastedTokens || y.count - x.count).slice(0, 3);
  const callsByTool = new Map<string, FailureCallAcc[]>();
  for (const call of failureCalls.values()) {
    const list = callsByTool.get(call.tool) ?? [];
    list.push(call);
    callsByTool.set(call.tool, list);
  }
  report.failures = Array.from(failures.values())
    .map(({ sessionSet, ...rest }) => ({ ...rest, sessions: sessionSet.size }))
    .sort((x, y) => y.errors - x.errors)
    .slice(0, 8);
  for (const f of report.failures) {
    f.calls = (callsByTool.get(f.tool) ?? [])
      .sort((x, y) => y.failures - x.failures || y.sessionSet.size - x.sessionSet.size || y.exampleMtimeMs - x.exampleMtimeMs)
      .slice(0, DOCTOR_FAILURE_CALLS)
      .map((c) => ({ call: c.call, failures: c.failures, sessions: c.sessionSet.size, example: c.example }));
  }
  doctorShareFailures.set(
    report,
    Array.from(shareFailures.values())
      .map((s) => ({ tool: s.tool, errors: s.errors, sessions: s.sessionSet.size, maxStreak: s.maxStreak }))
      .sort((x, y) => y.errors - x.errors),
  );
  report.retryLoops = report.retryLoops.sort((x, y) => y.failures - x.failures || y.maxStreak - x.maxStreak).slice(0, 6);
  report.contextPressureCount = report.contextPressure.length;
  report.contextPressure = report.contextPressure
    .sort((x, y) => y.contextFillRatio - x.contextFillRatio || y.mtimeMs - x.mtimeMs)
    .slice(0, 8);
  report.context = finishContext(contextAcc);
  doctorSessionLabels.set(report, sessionLabels);
  report.findings = buildDoctorFindings(report, contextAcc.heavy);
  return report;
}

/** At most this many context findings per run; the plan's budget for a normal week. */
const MAX_CONTEXT_FINDINGS = 5;

function impactOf(count: number, tokens: number | undefined, basis: ImpactBasis, sessions: number, cached?: number): DoctorImpact {
  const split = basis === "carried" && tokens !== undefined && cached !== undefined;
  const cachedTokens = split ? Math.round(Math.min(tokens!, Math.max(0, cached!))) : undefined;
  return {
    count, tokens: tokens === undefined ? undefined : Math.round(tokens), basis, sessions,
    cachedTokens, uncachedTokens: cachedTokens === undefined ? undefined : Math.round(tokens!) - cachedTokens,
  };
}

/** One sentence on what carried tokens are, with the estimated cache split. */
function carriedNote(tokens: number, cached: number): string {
  const pct = tokens > 0 ? Math.round((100 * Math.min(tokens, cached)) / tokens) : 0;
  return `Carried input is mostly read from cache: about ${pct}% of these ${fmtTokens(tokens)} tokens were on the cached side of their requests (estimated per request from its own cache share), so they weigh far less than uncached input sent again after a cache bust.`;
}

/** What each start-up part is, and the lever that shrinks it; parts not listed here cannot be trimmed by the user. */
const STARTUP_LEVERS: Array<{ source: ContextShare["source"]; name?: string; title: string; lever: string }> = [
  { source: "memory", title: "memory files", lever: "keep what every task needs and move the rest into files the agent reads on demand" },
  { source: "injected", name: "skill_listing", title: "skills listing", lever: "disable skills this project does not use" },
  { source: "injected", name: "agent_listing_delta", title: "subagent listing", lever: "remove subagents this project does not use" },
  { source: "toolDefs", name: "MCP", title: "MCP tool definitions", lever: "disable MCP servers this project does not use" },
];

/** MCP definitions are named in the fix only when they are at least this share of the start-up context. */
const STARTUP_MCP_SHARE = 0.1;
/** Smaller trimmable parts are not worth a mention. */
const STARTUP_PART_MIN = 500;

/** The start-up fix built from the parts that are large and can be changed, largest first. */
const NOTHING_TO_TRIM = "No part you can change is large.";

export function startupFix(st: DoctorStartup): string {
  const agent = CONTEXT_AGENT_TITLE[st.agent];
  if (!st.split || st.parts.length === 0 || st.parts.every((p) => p.source === "startup")) {
    const memory = st.agent === "claude" ? "CLAUDE.md and other memory files" : st.agent === "codex" ? "AGENTS.md" : "GEMINI.md, AGENTS.md and other memory files";
    return `The ${agent} transcript does not record what the start-up context is made of. The general levers: trim ${memory}, and disable MCP servers and skills this project does not use. The agent's own system prompt and built-in tool definitions cannot be trimmed.`;
  }
  const trim: string[] = [];
  let fixed = 0;
  for (const p of st.parts) {
    if (p.source === "system" || (p.source === "toolDefs" && p.name === "built-in")) fixed += p.tokens;
  }
  for (const p of st.parts) {
    const lever = STARTUP_LEVERS.find((l) => l.source === p.source && (l.name === undefined || l.name === p.name));
    if (!lever || p.tokens < STARTUP_PART_MIN) continue;
    if (lever.source === "toolDefs" && p.tokens < STARTUP_MCP_SHARE * st.medianTokens) continue;
    trim.push(`${lever.title} ${fmtTokens(p.tokens)} (${lever.lever})`);
  }
  const cannot = fixed > 0 ? ` The built-in tool definitions and system prompt (${fmtTokens(fixed)}) come with the agent and cannot be trimmed.` : "";
  if (trim.length === 0) return `${NOTHING_TO_TRIM}${cannot}`;
  return `Trim the parts you can change, largest first: ${trim.join("; ")}.${cannot}`;
}

/** `heavy`: every item in the window that passed isHeavyContextItem, across all sessions. */
function contextFindings(r: DoctorReport, heavy: DoctorContextItem[]): DoctorFinding[] {
  const out: DoctorFinding[] = [];
  for (const st of r.context.startup) {
    if (st.medianTokens < 20_000 || st.shareOfInput < 0.15) continue;
    const name = CONTEXT_AGENT_TITLE[st.agent];
    const parts = st.split && st.parts.length > 0
      ? `: ${st.parts.slice(0, 4).map((p) => `${startupPartTitle(p.source, p.name)} ${fmtTokens(p.tokens)}`).join(", ")}`
      : " (the transcript does not record its parts)";
    const excluded = st.excludedSessions > 0
      ? ` The other ${fmtCount(st.excludedSessions)} ${name} session${st.excludedSessions === 1 ? "" : "s"} in the window (subagents, resumed or forked sessions, and sessions that began before the window) are not counted in the median.`
      : "";
    out.push({
      id: `startup-context.${st.agent}`,
      kind: "startupContext",
      severity: "warn",
      title: `${name} sessions start at ${fmtTokens(st.medianTokens)} tokens before the first prompt`,
      evidence: `Median first request, minus the prompt, of ${st.sessions} main session${st.sessions === 1 ? "" : "s"} whose first request is in the window and that started fresh${parts}.${excluded} ` +
        `Carried on every request: ${Math.round(st.shareOfInput * 100)}% of ${name} input. ${carriedNote(st.carryTokens, st.carryCachedTokens)}` +
        `${st.split && st.parts.length > 0 ? " Sizes of the parts are estimates." : ""}`,
      impact: impactOf(st.sessions, st.carryTokens, "carried", st.sessions + st.excludedSessions, st.carryCachedTokens),
      fix: startupFix(st),
      sessions: st.largest.map((s) => ({ id: s.id, label: s.label })),
    });
  }
  const groups = new Map<string, { source: DoctorContextItem["source"]; name?: string; count: number; carry: number; cached: number; sessions: Set<string>; top: DoctorContextItem; list: DoctorContextItem[] }>();
  for (const item of heavy) {
    const key = `${item.source}.${item.name ?? item.source}`;
    let g = groups.get(key);
    if (!g) {
      g = { source: item.source, name: item.name, count: 0, carry: 0, cached: 0, sessions: new Set<string>(), top: item, list: [] };
      groups.set(key, g);
    }
    g.count += 1;
    g.carry += item.carryTokens;
    g.cached += item.carryCachedTokens;
    g.sessions.add(item.sessionId);
    g.list.push(item);
    if (item.carryTokens > g.top.carryTokens) g.top = item;
  }
  const ranked = Array.from(groups.values()).sort((a, b) => b.carry - a.carry);
  for (const g of ranked.slice(0, Math.max(0, MAX_CONTEXT_FINDINGS - out.length))) {
    const top = g.top;
    const title = contextItemTitle(g.source, g.name);
    const label = top.label ? ` (${top.label})` : top.path ? ` (${redactSecrets(top.path)})` : "";
    const bySession = new Map<string, { id: string; label: string; carry: number }>();
    for (const item of g.list) {
      const cur = bySession.get(item.sessionId) ?? { id: item.sessionId, label: item.session, carry: 0 };
      cur.carry += item.carryTokens;
      bySession.set(item.sessionId, cur);
    }
    out.push({
      id: contextItemId(g.source, g.name),
      kind: "contextItem",
      severity: "warn",
      title: `${title}: ${fmtCount(g.count)} heavy item${g.count === 1 ? "" : "s"}; carrying them was ${fmtTokens(g.carry)} tokens of input`,
      evidence: `${g.count} single ${g.count === 1 ? "item" : "items"} of 5k tokens or more stayed in context across many requests, in ` +
        `${g.sessions.size} session${g.sessions.size === 1 ? "" : "s"}. Largest: T${top.turn}${label}, ${fmtTokens(top.tokens)} tokens carried ` +
        `${top.requests} requests (${fmtTokens(top.carryTokens)}). Sizes are estimates. ${carriedNote(g.carry, g.cached)}`,
      impact: impactOf(g.count, g.carry, "carried", g.sessions.size, g.cached),
      fix: contextFix(g.source, g.name),
      sessions: Array.from(bySession.values()).sort((a, b) => b.carry - a.carry).slice(0, 3).map((s) => ({ id: s.id, label: s.label })),
    });
  }
  return out;
}

function startupPartTitle(source: ContextShare["source"], name: string | undefined): string {
  if (source === "toolDefs") return name === "MCP" ? "MCP tools" : "tool definitions";
  return contextShareName(source, name);
}

const SEVERITY_RANK: Record<DoctorFinding["severity"], number> = { error: 0, warn: 1 };
const BASIS_RANK: Record<ImpactBasis, number> = { resent: 0, carried: 1, count: 2 };

/**
 * The order of findings[], which agents may rely on: severity (error, then warn), then basis (resent, carried, count;
 * their token figures are not comparable), then tokens, then count, both descending, then id.
 */
export function compareFindings(a: DoctorFinding, b: DoctorFinding): number {
  return SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
    BASIS_RANK[a.impact.basis] - BASIS_RANK[b.impact.basis] ||
    (b.impact.tokens ?? 0) - (a.impact.tokens ?? 0) ||
    b.impact.count - a.impact.count ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Makes every id unique: a repeat gets `.2`, `.3`, ... in report order, which is stable for the same data. */
function uniqueIds(findings: DoctorFinding[]): void {
  const seen = new Set<string>();
  for (const f of findings) {
    let id = f.id;
    for (let n = 2; seen.has(id); n++) id = `${f.id}.${n}`;
    f.id = id;
    seen.add(id);
  }
}

/** The text of a tool failure's fix: the most repeated failing call, and where to read its error. */
function failureFix(f: DoctorFailure): string {
  const top = f.calls[0];
  if (!top) return "Run `vrel inspect <id>` on the sessions below for the exact command and its error output.";
  const where = top.example.sessionId ? ` \`vrel inspect ${top.example.sessionId}\` shows the full output of turn ${top.example.turn}.` : "";
  const call = top.call ? `\`${top.call}\`` : `a ${f.tool} call`;
  return `The most repeated failing call is ${call} (${fmtCount(top.failures)} failure${top.failures === 1 ? "" : "s"} in ${fmtCount(top.sessions)} session${top.sessions === 1 ? "" : "s"}): read its error and fix the cause once instead of letting each session rediscover it.${where}`;
}

function buildDoctorFindings(r: DoctorReport, heavy: DoctorContextItem[]): DoctorFinding[] {
  const findings: DoctorFinding[] = [];
  for (const c of r.bustCauses) {
    findings.push({
      id: cacheBustId(c.cause),
      kind: "cacheBust",
      severity: "warn",
      title: c.title,
      evidence: `${c.count} turn${c.count === 1 ? "" : "s"} lost a warm cache in ${fmtCount(c.sessionCount)} session${c.sessionCount === 1 ? "" : "s"}; impact.tokens is uncached input sent again. ${BUST_CAUSE_EVIDENCE[c.cause]}`,
      impact: impactOf(c.count, c.wastedTokens, "resent", c.sessionCount),
      fix: c.fix,
      sessions: c.sessions.map((s) => ({ id: s.id, label: s.label })),
    });
  }
  for (const loop of r.retryLoops) {
    findings.push({
      id: loop.id,
      kind: "retryLoop",
      severity: "error",
      title: `Retry loop: ${loop.tool} failed ${loop.maxStreak}x in a row`,
      evidence: `One call${loop.call ? ` (${loop.call})` : ""} failed ${loop.maxStreak} times in a row` +
        `${loop.failures > loop.maxStreak ? `, ${loop.failures} times in all in runs of ${RETRY_LOOP_MIN} or more` : ""}. Latest error: ${loop.latestSnippet}`,
      impact: impactOf(loop.failures, undefined, "count", 1),
      fix: "Read the failing output before re-running and fix the root cause; an identical retry fails the same way.",
      sessions: [{ id: loop.sessionId, label: loop.session }],
    });
  }
  for (const f of r.failures) {
    const top = f.calls[0];
    const latest = `Latest: ${f.latestArg ? `${f.latestArg}: ` : ""}${f.latestSnippet}`;
    findings.push({
      id: toolFailureId(f.tool),
      kind: "toolFailure",
      severity: "warn",
      title: `${f.tool}: ${f.errors} failed call${f.errors === 1 ? "" : "s"} in ${f.sessions} session${f.sessions === 1 ? "" : "s"}`,
      evidence: top && top.failures > 1
        ? `${f.calls.length} most repeated failing call${f.calls.length === 1 ? "" : "s"} in failures[].calls; the top one failed ${fmtCount(top.failures)} times. ${latest}`
        : latest,
      impact: impactOf(f.errors, undefined, "count", f.sessions),
      fix: failureFix(f),
      sessions: failureSessions(r, f),
    });
  }
  for (const f of contextFindings(r, heavy)) findings.push(f);
  if (r.contextPressure.length > 0) {
    const top = r.contextPressure[0]!;
    const total = Math.max(r.contextPressureCount, r.contextPressure.length);
    findings.push({
      id: CONTEXT_PRESSURE_ID,
      kind: "contextPressure",
      severity: top.contextFillRatio >= 0.9 ? "error" : "warn",
      title: `${total} session${total === 1 ? "" : "s"} at 75% or more of the context window`,
      evidence: `Fullest: ${top.session} at ${Math.round(top.contextFillRatio * 100)}% (${fmtTokens(top.latestContextTokens)} of ${fmtTokens(top.contextWindow)}).`,
      impact: impactOf(total, undefined, "count", total),
      fix: "Continue in a fresh thread: `vrel handoff <id>` prints a redacted brief to start it with.",
      sessions: r.contextPressure.map((p) => ({ id: p.sessionId, label: p.session })),
    });
  }
  findings.sort(compareFindings);
  uniqueIds(findings);
  return findings;
}

/** Sessions of a tool failure: where its most repeated calls last failed, in the order of calls[], at most 3. */
function failureSessions(r: DoctorReport, f: DoctorFailure): Array<{ id: string; label: string }> {
  const labels = doctorSessionLabels.get(r);
  const out: Array<{ id: string; label: string }> = [];
  for (const c of f.calls) {
    const id = c.example.sessionId;
    if (!id || out.some((s) => s.id === id)) continue;
    out.push({ id, label: labels?.get(id) ?? "" });
    if (out.length >= 3) break;
  }
  if (out.length === 0 && f.latestSessionId) out.push({ id: f.latestSessionId, label: f.latestSession });
  return out;
}

/** Greedy word wrap for report lines. */
function wrapText(text: string, width: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > width) {
      out.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) out.push(line);
  return out;
}

function clipText(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/** Report width the doctor text is laid out for. */
const REPORT_WIDTH = 86;

interface ContextRow {
  title: string;
  sources: ContextShare["source"][];
}

/** Rows of the doctor's context table; each source appears in exactly one row. */
const CONTEXT_ROWS: ContextRow[] = [
  { title: "Tool output", sources: ["toolResult"] },
  { title: "Tool calls", sources: ["toolCall"] },
  { title: "System prompt + tools", sources: ["system", "toolDefs", "startup"] },
  { title: "Injected context", sources: ["memory", "injected"] },
  { title: "Carried thinking", sources: ["thinking"] },
  { title: "After compaction", sources: ["compaction"] },
  { title: "Your prompts", sources: ["prompt"] },
  { title: "Images", sources: ["image"] },
  { title: "Replies", sources: ["reply"] },
  { title: "Not attributed", sources: ["other"] },
];

/** Rows whose names (tools) are worth showing even when there is only one. */
const NAMED_ROWS: ReadonlySet<ContextShare["source"]> = new Set<ContextShare["source"]>(["toolResult", "toolCall", "image"]);

/** Name shown for one share inside a row of the doctor's table. */
function rowName(source: ContextShare["source"], name: string | undefined, share: boolean): string {
  if (source === "memory") return "memory files";
  if (source === "injected") return injectedTitle(share ? shareContextName(source, name) : name);
  if (source === "system") return "system";
  if (source === "toolDefs") return "tools";
  if (source === "startup") return "start-up";
  if (source === "toolResult" || source === "toolCall" || source === "image") {
    if (!name) return contextShareName(source, name);
    if (share) return shareContextName(source, name) ?? "other tools";
    return name.startsWith("mcp__") || name.startsWith("mcp_") ? "MCP tools" : shortToolName(name);
  }
  return contextShareName(source, name);
}

/** Columns for the bar and the gap after it; 30 cells is 100%, and no row in practice passes half. */
const BAR_COLUMN = 15;

/** Eighth-block bar. */
function contextBar(ratio: number, cells: number): string {
  const eighths = Math.round(Math.max(0, Math.min(1, ratio)) * cells * 8);
  if (eighths === 0) return ratio > 0 ? "▏" : "";
  const partial = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"][eighths % 8]!;
  return "█".repeat(Math.floor(eighths / 8)) + partial;
}

function pctText(ratio: number): string {
  const pct = ratio * 100;
  if (pct > 0 && pct < 1) return "<1%";
  return `${Math.round(pct)}%`;
}

/** Joins `items` with ` · ` while they fit in `width`; never cuts an item. */
function fitItems(items: string[], width: number): string {
  let out = "";
  for (const item of items) {
    const next = out ? `${out} · ${item}` : item;
    if (next.length > width) break;
    out = next;
  }
  return out;
}

function wrapLines(text: string, first: string, indent: string): string[] {
  return wrapText(text, REPORT_WIDTH - indent.length).map((line, i) => `${i === 0 ? first : indent}${line}`);
}

type Paint = { dim: (s: string) => string; bold: (s: string) => string; cyan: (s: string) => string; mint: (s: string) => string };

function formatContextSection(r: DoctorReport, share: boolean, paint: Paint): string[] {
  const { dim, bold, cyan } = paint;
  const ctx = r.context;
  const lines: string[] = [];
  lines.push(`  ${bold("4  WHERE THE CONTEXT WENT")}  ${dim(`of ${fmtTokens(ctx.inputTokens)} input tokens, by what was being read`)}`);
  if (ctx.inputTokens <= 0) {
    lines.push(`     ${dim("No request in the window recorded what its prompt was made of.")}`);
    return lines;
  }
  const total = ctx.inputTokens;
  const rows: Array<{ title: string; tokens: number; names: string[] }> = [];
  for (const row of CONTEXT_ROWS) {
    const inRow = ctx.input.filter((s) => row.sources.includes(s.source));
    let tokens = 0;
    const byName = new Map<string, number>();
    for (const s of inRow) {
      tokens += s.tokens;
      const name = rowName(s.source, s.name, share);
      byName.set(name, (byName.get(name) ?? 0) + s.tokens);
    }
    if (tokens / total < 0.005) continue;
    const names = Array.from(byName.entries())
      .filter(([, n]) => n / total >= 0.01 && (byName.size > 1 || NAMED_ROWS.has(row.sources[0]!)))
      .sort((a, b) => b[1] - a[1])
      .map(([name, n]) => `${name} ${pctText(n / total)}`);
    rows.push({ title: row.title, tokens, names });
  }
  rows.sort((a, b) => b.tokens - a.tokens);
  for (const row of rows) {
    const ratio = row.tokens / total;
    const head = `     ${row.title.padEnd(22)}${pctText(ratio).padStart(4)}  `;
    const barText = contextBar(ratio, 30);
    const names = fitItems(row.names, REPORT_WIDTH - head.length - BAR_COLUMN);
    lines.push(`${head}${cyan(barText)}${" ".repeat(Math.max(1, BAR_COLUMN - barText.length))}${dim(names)}`.trimEnd());
  }
  for (const line of wrapLines("Totals are measured from each request's usage; the split inside a step is estimated from text length (about ±15%).", "     ", "     ")) {
    lines.push(dim(line));
  }

  if (ctx.startup.length > 0) {
    lines.push("");
    lines.push(`     ${bold("Before your first prompt")}  ${dim("median per session; sent again on every request")}`);
    for (const st of ctx.startup) {
      const name = CONTEXT_AGENT_TITLE[st.agent];
      const sessions = `${st.sessions} session${st.sessions === 1 ? "" : "s"}`.padStart(12);
      const reSent = `${Math.round(st.shareOfInput * 100)}% of ${name} input`;
      lines.push(`       ${name.padEnd(12)} ${bold(fmtTokens(st.medianTokens).padStart(6))}  ${dim(sessions)}   ${reSent}`);
      const detail = st.split && st.parts.length > 0
        ? fitItems(st.parts.map((p) => `${startupPartTitle(p.source, share ? shareContextName(p.source, p.name) : p.name)} ${fmtTokens(p.tokens)}`), REPORT_WIDTH - 9)
        : "parts not recorded in the transcript";
      lines.push(`         ${dim(detail)}`);
      // Every row gets its fix line, unless nothing in it is the user's to change.
      const fix = startupFix(st);
      if (!fix.startsWith(NOTHING_TO_TRIM)) {
        for (const line of wrapLines(fix, `         ${cyan("→")} `, "           ")) lines.push(line);
      }
    }
  }
  if (share) return lines;

  const heaviest = ctx.heaviest.slice(0, 5);
  if (heaviest.length > 0) {
    lines.push("");
    lines.push(`     ${bold("Heaviest single items")}  ${dim("tokens × requests that carried them")}`);
    const fixed = new Set<string>();
    for (const item of heaviest) {
      const title = clipText(contextItemTitle(item.source, item.name), 22);
      lines.push(`     ${fmtTokens(item.tokens).padStart(6)}  ${title.padEnd(22)} carried ${String(item.requests).padStart(4)} requests ${bold(fmtTokens(item.carryTokens).padStart(7))}`);
      const where = `T${item.turn}${item.label ? ` ${item.label}` : item.path ? ` ${item.path}` : ""}`;
      lines.push(`             ${dim(clipText(`${where} · ${item.session}`, REPORT_WIDTH - 13))}`);
      const key = `${item.source}.${item.name ?? ""}`;
      if (!fixed.has(key)) {
        fixed.add(key);
        for (const line of wrapLines(contextFix(item.source, item.name), `             ${cyan("→")} `, "               ")) lines.push(line);
      }
    }
  }
  return lines;
}

export function formatDoctorReport(r: DoctorReport, useColor: boolean, share = false, usd = false): string {
  const c = (code: string, text: string): string => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);
  const dim = (s: string) => c("2", s);
  const bold = (s: string) => c("1", s);
  const cyan = (s: string) => c("38;2;92;200;236", s);
  const mint = (s: string) => c("38;2;52;211;153", s);
  const coral = (s: string) => c("38;2;255;93;93", s);
  const amber = (s: string) => c("38;2;251;191;36", s);
  const pill = useColor ? "\x1b[1;38;2;0;0;0;48;2;92;200;236m vrel \x1b[0m" : "[vrel]";
  const windowLabel = r.days > 0 ? `last ${r.days} day${r.days === 1 ? "" : "s"}` : "all time";
  const lines: string[] = [];
  lines.push("");
  lines.push(`  ${pill}  ${bold(share ? "DOCTOR RECEIPT" : "DOCTOR")}  ${dim("·")}  ${windowLabel}  ${dim("·")}  ${fmtCount(r.sessionCount)} sessions  ${dim("·")}  ${fmtCount(r.turnCount)} turns`);
  lines.push(`  ${dim("─".repeat(74))}`);
  if (r.sessionCount === 0) {
    lines.push("");
    lines.push(`  No local sessions found for ${windowLabel}.`);
    lines.push("");
    return lines.join("\n");
  }

  lines.push("");
  lines.push(`  ${bold("1  TOKENS & CACHE")}`);
  const busts = `${fmtCount(r.bustCount)} cache bust${r.bustCount === 1 ? "" : "s"}`;
  const uncached = Math.max(0, r.totalInputTokens - r.totalCachedTokens);
  lines.push(`     ${bold(fmtTokens(r.totalInputTokens))} tokens in · ${cyan(bold(`${(r.avgCacheHitRatio * 100).toFixed(1)}%`))} from cache · ${bold(fmtTokens(uncached))} sent uncached`);
  const bustShare = bustShareOfNewInput(r.totalInputTokens, r.totalCachedTokens, r.wastedTokens);
  if (r.bustCount > 0) {
    const pct = bustShare > 0 && bustShare < 0.005 ? "<1%" : `${(bustShare * 100).toFixed(0)}%`;
    lines.push(`     ${(bustShare >= 0.005 ? amber : dim)(`${fmtTokens(r.wastedTokens)} of that (${pct}) was context re-sent after ${busts}`)}`);
  }
  if (usd) {
    const unpriced = r.unpricedTurns > 0 ? ` · ${r.unpricedTurns} unpriced turns excluded` : "";
    lines.push(`     ${dim(`Est. API-equivalent ${fmtUsd(r.totalCostUsd)} · cache saved ${fmtUsd(r.cacheSavedUsd)} · bust waste ${fmtUsd(r.wastedUsd)}${unpriced}`)}`);
  }

  lines.push("");
  lines.push(`  ${bold("2  WHY THE CACHE BROKE")}  ${dim(`${busts}, ${fmtTokens(r.wastedTokens)} tokens re-sent`)}`);
  if (r.bustCauses.length === 0) {
    lines.push(`     ${mint("✓ No cache busts. Prefixes stayed stable.")}`);
  } else {
    for (const cause of r.bustCauses.slice(0, share ? 4 : 6)) {
      const cost = usd ? `  ${dim(fmtUsd(cause.wastedUsd).padStart(8))}` : "";
      lines.push(`     ${amber("⚡")} ${bold(clipText(cause.title, 46).padEnd(46))} ${String(cause.count).padStart(4)}x  ${coral(`${fmtTokens(cause.wastedTokens)} tok`.padStart(10))}${cost}`);
      if (!share) {
        const worst = cause.sessions.map((s) => `${clipText(s.label, 22)} (${s.count}x, ${fmtTokens(s.wastedTokens)})`).join(", ");
        if (worst) lines.push(`        ${dim("worst:")} ${clipText(worst, 66)}`);
      }
      const fixLines = wrapText(cause.fix, 68);
      fixLines.forEach((text, i) => lines.push(`        ${dim(i === 0 ? "fix:" : "    ")} ${text}`));
    }
  }

  lines.push("");
  lines.push(`  ${bold("3  FAILING COMMANDS & RETRY LOOPS")}`);
  if (r.toolCallCount > 0) {
    for (const line of wrapLines(failedOfCalls(r.errorCount, r.toolCallCount, r.checkErrorCount), "     ", "     ")) lines.push(line);
  }
  if (r.failures.length === 0) {
    lines.push(`     ${mint("✓ No tool failures recorded.")}`);
  } else if (share) {
    for (const f of shareDoctorFailureRows(r).slice(0, 4)) {
      const streak = f.maxStreak >= RETRY_LOOP_MIN ? amber(`  longest loop: ${f.maxStreak} in a row`) : "";
      lines.push(`     ${coral("✕")} ${bold(clipText(f.tool, 24).padEnd(24))} ${fmtCount(f.errors).padStart(5)} failed  ${dim(`in ${fmtCount(f.sessions)} session${f.sessions === 1 ? "" : "s"}`)}${streak}`);
    }
  } else {
    for (const f of r.failures.slice(0, 6)) {
      const streak = f.maxStreak >= RETRY_LOOP_MIN ? amber(`  longest loop: ${f.maxStreak} in a row`) : "";
      lines.push(`     ${coral("✕")} ${bold(clipText(f.tool, 24).padEnd(24))} ${fmtCount(f.errors).padStart(5)} failed  ${dim(`in ${fmtCount(f.sessions)} session${f.sessions === 1 ? "" : "s"}`)}${streak}`);
      const arg = f.latestArg ? `${clipText(f.latestArg, 28)}: ` : "";
      lines.push(`        ${dim(clipText(f.latestSession, 20))}  ${clipText(`${arg}${f.latestSnippet}`, 50)}`);
      const top = f.calls[0];
      if (top && top.failures > 1) {
        const tail = ` ${fmtCount(top.failures)}x in ${fmtCount(top.sessions)} session${top.sessions === 1 ? "" : "s"}`;
        lines.push(`        ${dim("most repeated:")} ${clipText(top.call || f.tool, REPORT_WIDTH - 23 - tail.length)}${dim(tail)}`);
      }
    }
    if (r.retryLoops.length > 0) {
      lines.push(`     ${bold("Retry loops")}`);
      for (const loop of r.retryLoops.slice(0, 4)) {
        const head = `${clipText(loop.tool, 16)} ${loop.maxStreak} in a row  ${clipText(loop.call, 28)}  `;
        lines.push(`     ${amber("↻")} ${head}${dim(clipText(loop.session, Math.max(8, REPORT_WIDTH - 7 - head.length)))}`);
      }
    }
  }

  lines.push("");
  for (const line of formatContextSection(r, share, { dim, bold, cyan, mint })) lines.push(line);
  if (!share) {
    lines.push("");
    lines.push(`     ${bold("Near the window")}  ${dim("sessions at 75%+ of their context window")}`);
    if (r.contextPressure.length === 0) {
      lines.push(`     ${mint("✓ Every recent session has context headroom.")}`);
    } else {
      for (const p of r.contextPressure) {
        const pct = Math.round(p.contextFillRatio * 100);
        const tone = pct >= 85 ? coral : amber;
        lines.push(`     ${tone(`${String(pct).padStart(3)}%`)}  ${bold(clipText(p.session, 24).padEnd(24))} ${dim(`${fmtTokens(p.latestContextTokens)}/${fmtTokens(p.contextWindow)}`.padEnd(13))} ${clipText(p.summary, 28)}`);
      }
      lines.push(`     ${dim("Continue one in a fresh thread:")} ${cyan("vrel handoff <id>")} ${dim("(ids from")} ${cyan("vrel sessions")}${dim(").")}`);
    }
    lines.push("");
    lines.push(`  ${dim("Next:")} ${cyan("vrel inspect <id>")} ${dim("for one session, or hand")} ${cyan("vrel doctor --json")} ${dim("to your agent.")}`);
  } else {
    lines.push("");
    lines.push(`  ${dim(`${Math.max(r.contextPressureCount, r.contextPressure.length)} sessions at 75%+ context · Generated locally with`)} ${cyan("vrel doctor --share")} ${dim("· vrel.dev")}`);
  }
  lines.push("");
  return lines.join("\n");
}
