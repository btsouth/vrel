import { existsSync, realpathSync, statSync, type Stats } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { redactSecrets } from "./bundle.ts";
import { isKnownModel } from "./cache-diff.ts";
import {
  bustLabel,
  contextFix,
  turnNumberOffset,
  detectRetryLoops,
  filesTouched,
  fmtTokens,
  summarizeTurn,
  turnErrors,
  isCheckCommand,
  shellCommandOf,
  turnHasError,
} from "./insight.ts";
import { boundedLabel, discoverLocalSessions, geminiCliSessionId, isGeminiCliPath, loadLocalSession, sessionAgent, type DiscoveredSession, type DiscoverLocalSessionsOptions } from "./sessions.ts";
import { computeSessionAnalytics, failedOfCalls, type SessionAnalytics } from "./stats.ts";
import type { ContextBlock, Turn, VrelStore } from "./types.ts";
import { contextItemTitle, type ContextShare } from "./context.ts";

export const SCHEMA_VERSION = 1;

/** A failure the CLI reports with a stable code. exitCode 2 is a usage error, 1 a runtime failure. */
export class CliError extends Error {
  code: string;
  hint: string;
  exitCode: number;
  constructor(code: string, message: string, hint = "", exitCode = 1) {
    super(message);
    this.code = code;
    this.hint = hint;
    this.exitCode = exitCode;
  }
}

export interface ResolvedSession {
  store: VrelStore;
  id: string;
  kind: DiscoveredSession["kind"];
  label: string;
  path: string;
  parentSessionId?: string;
  /** The discovered transcript, so the whole session can be reloaded for totals. Absent for the demo. */
  source?: DiscoveredSession;
  /** The built-in demo trace. */
  demo?: boolean;
}

/** Reads the optional parent id defensively, so this compiles whether or not sessions.ts declares it. */
export function sessionParentId(session: DiscoveredSession): string | undefined {
  const value = (session as DiscoveredSession & { parentSessionId?: unknown }).parentSessionId;
  return typeof value === "string" && value ? value : undefined;
}

function kindForPath(path: string): DiscoveredSession["kind"] {
  const name = basename(path);
  if (name.endsWith(".vrel.json")) return "vrel";
  if (name.startsWith("rollout-")) return "codex";
  if (name === "transcript.jsonl" || name.endsWith(".json") || isGeminiCliPath(path)) return "gemini";
  return "claude";
}

function looksLikePath(target: string): boolean {
  return target.includes("/") || target.includes("\\") || /\.(?:jsonl?|vrel\.json)$/.test(target);
}

function load(session: DiscoveredSession): ResolvedSession {
  let store: VrelStore;
  try {
    store = loadLocalSession(session);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CliError("session_unreadable", `Could not read ${session.path}: ${message}`, "Check that the file is a Claude Code, Codex, Gemini transcript or a .vrel.json bundle.");
  }
  return {
    store,
    id: session.id,
    kind: session.kind,
    label: session.label || session.id,
    path: session.path,
    parentSessionId: sessionParentId(session),
    source: session,
  };
}

/**
 * The whole session for session-level numbers. The interactive load keeps only the most recent turns (and
 * reads only the tail of a very large transcript); this reloads every turn in stats-only mode, as `vrel doctor`
 * does. Returns the loaded store itself when it already covers every turn.
 */
export function loadSessionTotals(resolved: ResolvedSession): VrelStore {
  const { store, source } = resolved;
  if (!source || source.kind === "vrel" || (!store.truncatedTurns && !store.olderBytesSkipped)) return store;
  try {
    return loadLocalSession(source, { maxTurns: 0, statsOnly: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CliError("session_unreadable", `Could not read ${source.path}: ${message}`, "Check that the file is a Claude Code, Codex, Gemini transcript or a .vrel.json bundle.");
  }
}

/** The built-in demo trace as a resolved session, so `vrel inspect demo` takes the same path as a real one. */
export function demoSession(store: VrelStore): ResolvedSession {
  return { store, id: "demo", kind: "vrel", label: store.sessionName, path: "(built-in demo)", demo: true };
}

/** Resolves `latest`, a session id or unique id prefix, a transcript path, or a .vrel.json bundle. */
export function resolveSession(target: string, discover: DiscoverLocalSessionsOptions = {}): ResolvedSession {
  if (target === "latest") {
    const recent = discoverLocalSessions({ ...discover, limit: 5 });
    if (recent.length === 0) {
      throw new CliError("no_sessions", "No local Claude Code, Codex or Gemini sessions found.", "Run 'vrel inspect demo' to see the output shape on the built-in demo, or pass a transcript path.");
    }
    for (const candidate of recent) {
      try {
        const resolved = load(candidate);
        if (resolved.store.turns.length > 0) return resolved;
      } catch {
        // Try the next most recent session.
      }
    }
    return load(recent[0]!);
  }

  if (existsSync(target)) {
    let path: string;
    let stat: Stats;
    try {
      path = realpathSync(target);
      stat = statSync(path);
    } catch (error) {
      throw new CliError("file_unreadable", `Could not read ${target}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!stat.isFile()) throw new CliError("not_a_file", `${target} is not a file.`, "Pass a transcript .jsonl/.json file or a .vrel.json bundle.", 2);
    const name = basename(path);
    const kind = kindForPath(path);
    const geminiCli = kind === "gemini" && sessionAgent(kind, path) === "gemini-cli";
    const session: DiscoveredSession = {
      id: (geminiCli ? geminiCliSessionId(path) : undefined) || name.replace(/\.(?:vrel\.json|jsonl|json)$/, ""),
      kind,
      label: "",
      path,
      mtimeMs: stat.mtimeMs,
      sizeBytes: stat.size,
    };
    // A Gemini CLI subagent's chat lives in `chats/<parent session id>/`.
    if (geminiCli && basename(dirname(dirname(path))) === "chats") session.parentSessionId = basename(dirname(path));
    return load(session);
  }

  const all = discoverLocalSessions({ ...discover, limit: 0 });
  const exact = all.filter((s) => s.id === target);
  const matches = exact.length > 0 ? exact : all.filter((s) => s.id.startsWith(target));
  if (matches.length === 1) return load(matches[0]!);
  if (matches.length > 1) {
    // Discovery lists newest first, so the first ones are the newest.
    const shown = matches.slice(0, AMBIGUOUS_LISTED);
    const listed = shown.map((s) => `${s.id} (${s.kind})`).join(", ");
    const which = matches.length > shown.length ? `the newest ${shown.length}` : "newest first";
    throw new CliError(
      "ambiguous_session",
      `'${target}' matches ${matches.length} sessions; ${which}: ${listed}`,
      "Use a longer id prefix or the session path from 'vrel sessions'.",
      2,
    );
  }
  if (looksLikePath(target)) {
    throw new CliError("file_not_found", `No such file: ${resolve(target)}`, "Check the path, or run 'vrel sessions' to list sessions.");
  }
  throw new CliError("session_not_found", `No local session matches '${target}'.`, "Run 'vrel sessions' to list session ids, or use 'latest'.");
}

/** At most this many matches are named when an id prefix is ambiguous. */
const AMBIGUOUS_LISTED = 10;

export interface InspectOptions {
  /** Most recent turns listed in `turns[]`; 0 lists none. */
  turns: number;
  /** Full failing output and every failure instead of clipped, recent ones. */
  full: boolean;
  /** Whole-session store for totals; defaults to `loadSessionTotals(resolved)`. */
  totals?: VrelStore;
  /** Include the estimated API-equivalent cost (estApiCostUsd). */
  usd?: boolean;
}

const MAX_FAILURES = 20;
const OUTPUT_LINES = 20;
const OUTPUT_CHARS = 2_000;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Redacts before clipping so a secret is never cut into a shape the patterns miss. */
function safe(text: string, max: number): string {
  return clip(redactSecrets(text).replace(/\s+/g, " ").trim(), max);
}

function round(n: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function exitCodeOf(output: string): number | undefined {
  const m = /\b(?:exit code|exited with code|exit status|process exited with code)\s*:?\s*(-?\d+)/i.exec(output.slice(0, 2_000));
  if (!m || !m[1]) return undefined;
  const code = Number(m[1]);
  return Number.isInteger(code) && code !== 0 ? code : undefined;
}

export type InspectReport = Record<string, unknown>;

function blockJson(block: ContextBlock): Record<string, unknown> {
  const out: Record<string, unknown> = { source: block.source };
  if (block.name) out.name = safe(block.name, 120);
  if (block.path) out.path = redactSecrets(block.path);
  out.tokens = block.tokens;
  out.measured = block.measured;
  if (block.label) out.label = safe(block.label, 120);
  return out;
}

function shareJson(source: ContextShare["source"], name: string | undefined, tokens: number, measured: boolean, path?: string): Record<string, unknown> {
  const out: Record<string, unknown> = { source };
  if (name) out.name = safe(name, 120);
  if (path) out.path = redactSecrets(path);
  out.tokens = Math.round(tokens);
  out.measured = measured;
  return out;
}

function contextJson(analytics: SessionAnalytics): Record<string, unknown> {
  const out: Record<string, unknown> = {
    latest: analytics.latestContextTokens,
    peak: analytics.peakContextTokens,
    // null when neither the transcript nor this session records the window: no fill ratio is claimed then.
    window: analytics.contextWindow > 0 ? analytics.contextWindow : null,
    windowSource: analytics.contextWindowSource,
    fillRatio: analytics.contextWindow > 0 ? round(analytics.contextFillRatio, 4) : null,
  };
  const report = analytics.context;
  if (!report) return out;
  out.composition = report.composition.map((s) => shareJson(s.source, s.name, s.tokens, s.measured, s.path));
  out.inputTokens = Math.round(report.inputTokens);
  out.input = report.input.map((s) => shareJson(s.source, s.name, s.tokens, s.measured, s.path));
  out.heaviest = report.heaviest.map((item) => {
    const entry = shareJson(item.source, item.name, item.tokens, item.measured, item.path);
    entry.turn = item.turn;
    if (item.label) entry.label = safe(item.label, 120);
    entry.requests = item.requests;
    entry.carryTokens = Math.round(item.carryTokens);
    entry.carryCachedTokens = Math.round(item.carryCachedTokens);
    entry.inWindow = item.inWindow;
    entry.fix = contextFix(item.source, item.name);
    return entry;
  });
  if (report.startup) {
    out.startup = {
      tokens: report.startup.tokens,
      split: report.startup.split,
      freshStart: report.startup.freshStart,
      parts: report.startup.parts.map((s) => shareJson(s.source, s.name, s.tokens, s.measured, s.path)),
      carryTokens: Math.round(report.startup.carryTokens),
      carryCachedTokens: Math.round(report.startup.carryCachedTokens),
    };
  }
  out.unattributedTokens = Math.round(report.unattributedTokens);
  if (report.earlierTokens !== undefined) out.earlierTokens = report.earlierTokens;
  return out;
}

export function buildInspectReport(resolved: ResolvedSession, options: InspectOptions): InspectReport {
  const { store } = resolved;
  const recent = store.turns;
  const totals = options.totals ?? loadSessionTotals(resolved);
  const turns = totals.turns;
  const offset = totals === store ? 0 : turnNumberOffset(recent, turns);
  // Detailed turns (full messages) for the turns the recent window covers, keyed by whole-session number.
  const detailed = new Map<number, Turn>();
  for (const t of recent) detailed.set(t.index + offset, t);
  const analytics: SessionAnalytics = computeSessionAnalytics(totals, undefined, resolved.id);
  const models = Array.from(new Set(turns.map((t) => t.model).filter(isKnownModel)));
  const turnCount = turns.length + (totals.truncatedTurns ?? 0);
  const partial = recent.length < turnCount;

  const session: Record<string, unknown> = {
    id: safe(resolved.id, 200),
    kind: resolved.kind,
    agent: sessionAgent(resolved.kind, resolved.path, resolved.source?.agent) ?? null,
    label: boundedLabel(resolved.label),
    path: redactSecrets(resolved.path),
  };
  if (resolved.demo) session.demo = true;
  if (resolved.parentSessionId) session.parentSessionId = safe(resolved.parentSessionId, 200);
  session.models = models;
  session.provenance = totals.provenance ?? (resolved.kind === "vrel" ? "wire" : "transcript");
  session.turnCount = turnCount;
  session.turnsLoaded = recent.length;
  session.olderTurnsTruncated = partial;
  // A wire capture keeps only its most recent requests; the ones it let go are in no total here.
  if (totals.droppedTurns) session.droppedTurns = totals.droppedTurns;
  const first = turns[0];
  const last = turns[turns.length - 1];
  if (first?.timestamp) session.startedAt = first.timestamp;
  if (last?.timestamp) session.lastTurnAt = last.timestamp;

  const cacheBusts = [];
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    const a = t.autopsy;
    if (a?.status !== "bust") continue;
    const entry: Record<string, unknown> = {
      turn: t.index,
      label: safe(bustLabel(t, turns[i - 1]), 200),
      rootCause: safe(a.rootCause, 300),
      wastedTokens: a.wastedTokens,
    };
    const cause: unknown = (a as { cause?: unknown }).cause;
    if (cause !== undefined) entry.cause = cause;
    cacheBusts.push(entry);
  }

  const allFailures = [];
  for (const whole of turns) {
    // The detailed turn has the untrimmed tool arguments; older turns come from the stats-only load.
    const t = detailed.get(whole.index) ?? whole;
    for (const err of turnErrors(t)) {
      // Redact the whole output first, then cut it: a secret straddling the cut must not leave its prefix behind.
      const lines = redactSecrets(err.output).split(/\r?\n/);
      while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
      let output = lines.join("\n");
      let outputTruncated = false;
      if (!options.full) {
        const head = lines.slice(0, OUTPUT_LINES).join("\n");
        output = clip(head, OUTPUT_CHARS);
        outputTruncated = lines.length > OUTPUT_LINES || head.length > OUTPUT_CHARS;
      }
      const entry: Record<string, unknown> = {
        turn: whole.index,
        tool: safe(err.display, 120),
        arg: safe(err.arg, options.full ? 2_000 : 200),
        error: safe(err.snippet, 300),
        check: isCheckCommand(shellCommandOf(err.args) ?? ""),
      };
      // The transcript's own exit status first (Codex records it beside the output, not in it), then the output text.
      const recorded = t.spans[err.spanIndex]?.attributes.find((x) => x.key === "tool.exit_code")?.value;
      const exitCode = recorded !== undefined && Number(recorded) !== 0 ? Number(recorded) : exitCodeOf(err.output);
      if (exitCode !== undefined) entry.exitCode = exitCode;
      entry.output = output;
      entry.outputLines = lines.length;
      entry.outputTruncated = outputTruncated;
      allFailures.push(entry);
    }
  }
  const failures = options.full ? allFailures : allFailures.slice(-MAX_FAILURES);

  const retryLoops = detectRetryLoops(totals).map((loop) => ({
    tool: safe(loop.display, 120),
    failures: loop.failures,
    calls: loop.calls,
    maxStreak: loop.maxStreak,
    topArg: safe(loop.topArg, 200),
    topArgFailures: loop.topArgFailures,
    latestTurn: loop.latestTurnNumber,
    latestError: safe(loop.latestSnippet, 300),
  }));

  const findings = analytics.findings.map((f) => {
    const entry: Record<string, unknown> = {
      id: f.id,
      severity: f.severity,
      title: safe(f.title, 300),
      detail: safe(f.detail, 400),
      fix: safe(f.fix, 300),
    };
    const turn = f.turnIndex !== undefined ? turns[f.turnIndex] : undefined;
    if (turn) entry.turn = turn.index;
    return entry;
  });

  const window = partial ? `last ${recent.length} of ${turnCount} turns` : "all turns";

  // Turns that findings[] and context.heaviest[] point at, listed even when they fall before the last N.
  const referenced = new Set<number>();
  for (const f of analytics.findings) {
    const t = f.turnIndex !== undefined ? turns[f.turnIndex] : undefined;
    if (t) referenced.add(t.index);
  }
  for (const item of analytics.context?.heaviest ?? []) referenced.add(item.turn);
  const listStart = Math.max(0, recent.length - options.turns);
  const lastListed = new Set<number>();
  for (let i = listStart; i < recent.length; i++) lastListed.add(recent[i]!.index + offset);
  const extraTurns = options.turns > 0 ? Array.from(referenced).filter((n) => !lastListed.has(n)).sort((a, b) => a - b) : [];
  let turnsScope = "not listed";
  if (options.turns > 0) {
    turnsScope = `last ${Math.min(options.turns, recent.length)} of ${turnCount} turns`;
    if (extraTurns.length > 0) turnsScope += `, plus ${extraTurns.length} earlier turn${extraTurns.length === 1 ? "" : "s"} that findings[] or context.heaviest[] refer to (referenced: true)`;
  }
  let moreTurns = "";
  if (options.turns > 0 && options.turns < recent.length) {
    moreTurns = `Pass --turns N (up to ${recent.length}, the turns loaded in detail) to list more recent turns.`;
  } else if (partial) {
    moreTurns = `Only the last ${recent.length} turns are loaded in detail; earlier turns are listed only when a finding or heaviest item refers to them.`;
  }

  const report: InspectReport = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    session,
    // What each part covers, so nothing is silently partial on a long session.
    scope: {
      totals: "all turns",
      cacheBusts: "all turns",
      failures: options.full ? "all turns" : `all turns; the ${MAX_FAILURES} most recent listed`,
      failureArgs: partial ? `untrimmed for the ${window}; clipped to 300 chars before that` : "all turns",
      filesTouched: window,
      context: "all turns; growth per request is measured, the split inside a request is estimated from text length",
      turns: turnsScope,
      moreTurns,
    },
    tokens: {
      input: analytics.totalInputTokens,
      cached: analytics.totalCachedTokens,
      output: analytics.totalOutputTokens,
      cacheHitRatio: round(analytics.avgCacheHitRatio, 4),
      wasted: analytics.wastedTokens,
    },
    context: contextJson(analytics),
    findings,
    cacheBusts,
    // The base for the failure list. Checks (tests, builds, linters, type checks) are split by command name only.
    toolCalls: {
      calls: analytics.toolCallCount,
      failed: analytics.errorCount,
      failureRate: round(analytics.toolCallCount > 0 ? analytics.errorCount / analytics.toolCallCount : 0, 4),
      checkFailures: analytics.checkErrorCount,
      otherFailures: analytics.errorCount - analytics.checkErrorCount,
    },
    failures,
  };
  if (failures.length < allFailures.length) report.failuresOmitted = allFailures.length - failures.length;
  report.retryLoops = retryLoops;
  report.filesTouched = filesTouched(store);

  // Per-turn growth comes from the whole-session load, where every turn's breakdown was computed from the start.
  const wholeByNumber = new Map<number, Turn>();
  for (const t of turns) wholeByNumber.set(t.index, t);
  const turnEntry = (t: Turn, prev: Turn | undefined, number: number, isReferenced: boolean): Record<string, unknown> => {
    const entry: Record<string, unknown> = {
      turn: number,
      durationMs: Math.round(t.durationMs),
      model: t.model,
      newTokens: t.context.uncachedInputTokens,
      cachedTokens: t.context.cachedTokens,
      outputTokens: t.context.outputTokens,
      cache: t.autopsy?.status ?? "cold",
    };
    const whole = wholeByNumber.get(number) ?? t;
    if (whole.growthTokens !== undefined && whole.contextAdded) {
      entry.growthTokens = whole.growthTokens;
      entry.added = whole.contextAdded.map(blockJson);
    }
    if (turnHasError(t)) entry.error = true;
    entry.summary = safe(summarizeTurn(t, prev).text, 200);
    if (isReferenced) entry.referenced = true;
    return entry;
  };
  if (options.turns > 0) {
    const list = [];
    for (const n of extraTurns) {
      const detail = detailed.get(n);
      if (detail) {
        const i = recent.indexOf(detail);
        list.push(turnEntry(detail, recent[i - 1], n, true));
        continue;
      }
      const whole = wholeByNumber.get(n);
      if (!whole) continue;
      list.push(turnEntry(whole, turns[turns.indexOf(whole) - 1], n, true));
    }
    for (let i = listStart; i < recent.length; i++) {
      const t = recent[i]!;
      list.push(turnEntry(t, recent[i - 1], t.index + offset, referenced.has(t.index + offset)));
    }
    report.turns = list;
    report.turnsOmitted = turnCount - list.length;
  }

  if (options.usd) {
    report.estApiCostUsd = {
      total: round(analytics.totalCostUsd, 4),
      cacheSaved: round(analytics.cacheSavedUsd, 4),
      wastedOnBusts: round(analytics.wastedUsd, 4),
      unpricedTurns: analytics.unpricedTurns,
    };
  }
  return report;
}

/** A short human summary of an inspect report, for `vrel inspect --text`. */
export function formatInspectText(report: InspectReport): string {
  const s = report.session as Record<string, unknown>;
  const tokens = report.tokens as Record<string, number>;
  const context = report.context as Record<string, unknown>;
  const busts = report.cacheBusts as Array<Record<string, unknown>>;
  const failures = report.failures as Array<Record<string, unknown>>;
  const loops = report.retryLoops as Array<Record<string, unknown>>;
  const findings = report.findings as Array<Record<string, unknown>>;
  const lines: string[] = [];
  const models = (s.models as string[]).join(", ") || "unknown model";
  const truncatedNote = s.olderTurnsTruncated ? ` (last ${String(s.turnsLoaded)} loaded)` : "";
  lines.push(`${String(s.label)} [${String(s.kind)}] ${String(s.id)}`);
  lines.push(`${String(s.turnCount)} turns${truncatedNote} on ${models}`);
  lines.push(`Tokens: ${fmtTokens(tokens.input ?? 0)} in, ${fmtTokens(tokens.cached ?? 0)} cached, ${fmtTokens(tokens.output ?? 0)} out, ${Math.round((tokens.cacheHitRatio ?? 0) * 100)}% cache hit, ${fmtTokens(tokens.wasted ?? 0)} re-sent after busts`);
  // The window is null when the transcript does not record it and no request of this session shows it.
  const latest = typeof context.latest === "number" ? context.latest : 0;
  const window = typeof context.window === "number" ? context.window : 0;
  const fill = typeof context.fillRatio === "number" ? context.fillRatio : 0;
  lines.push(window > 0
    ? `Context: ${fmtTokens(latest)} of ${fmtTokens(window)} (${Math.round(fill * 100)}% full)`
    : `Context: ${fmtTokens(latest)} (window size not recorded)`);
  const composition = (report.context as Record<string, unknown>).composition as Array<Record<string, unknown>> | undefined;
  if (composition && composition.length > 0) {
    const total = composition.reduce((a, s) => a + Number(s.tokens), 0);
    const parts = composition.slice(0, 5).map((s) => `${contextItemTitle(s.source as ContextShare["source"], s.name as string | undefined)} ${Math.round((100 * Number(s.tokens)) / Math.max(1, total))}%`);
    lines.push(`  made of (estimated): ${parts.join(", ")}`);
  }
  const heaviest = (report.context as Record<string, unknown>).heaviest as Array<Record<string, unknown>> | undefined;
  if (heaviest && heaviest.length > 0) {
    lines.push("  heaviest items (tokens x requests that carried them):");
    for (const h of heaviest.slice(0, 3)) {
      const name = contextItemTitle(h.source as ContextShare["source"], h.name as string | undefined);
      lines.push(`    T${String(h.turn)} ${name} ${fmtTokens(Number(h.tokens))} x ${String(h.requests)} = ${fmtTokens(Number(h.carryTokens))}${h.label ? `: ${String(h.label)}` : ""}`);
    }
  }
  if (findings.length > 0) {
    lines.push("");
    lines.push("Findings:");
    for (const f of findings) lines.push(`  [${String(f.severity)}] ${String(f.title)}: ${String(f.detail)}`);
  }
  if (busts.length > 0) {
    lines.push("");
    lines.push(`Cache busts (${busts.length}):`);
    for (const b of busts.slice(-5)) lines.push(`  T${String(b.turn)} ${String(b.label)}: ${fmtTokens(Number(b.wastedTokens))} tok re-sent`);
  }
  const calls = report.toolCalls as Record<string, number> | undefined;
  if (calls && calls.calls > 0) {
    lines.push(`Tool calls: ${failedOfCalls(calls.failed ?? 0, calls.calls, calls.checkFailures ?? 0)}`);
  }
  if (failures.length > 0) {
    lines.push("");
    lines.push(`Failures (${failures.length}, latest last):`);
    for (const f of failures.slice(-5)) lines.push(`  T${String(f.turn)} ${String(f.tool)}${f.arg ? ` ${String(f.arg)}` : ""}: ${String(f.error)}`);
  }
  if (loops.length > 0) {
    lines.push("");
    lines.push("Retry loops:");
    for (const l of loops) {
      lines.push(`  ${String(l.tool)}${l.topArg ? ` ${String(l.topArg)}` : ""}: failed ${String(l.maxStreak)}x in a row (${String(l.failures)} failures in loops)`);
    }
  }
  return lines.join("\n");
}
