import { type Color, type Frame, type Rect, split, text, truncate, widthOf, wrap } from "tui";
import { redactSecrets } from "../bundle.ts";
import { growthSummary } from "../context.ts";
import {
  bustFix,
  bustHeading,
  bustLabel,
  classifyBustCause,
  cleanPrompt,
  fmtMs,
  fmtTokens,
  oneLine,
  shortToolName,
  toolCallsForTurn,
  turnErrors,
  turnHasError,
  type TurnSummary,
} from "../insight.ts";
import { getModelPrice } from "../pricing.ts";
import type { VrelPalette } from "../theme.ts";
import type { CacheDiffLine, Span, Turn, VrelStore } from "../types.ts";
import { drawPrecisionSpan, hexCss, type PixelSurface } from "./surface.ts";
import { bustSummary, fitText, fmtNewTokens, fmtUsdEstimate, turnTotalTokens, type CostUnit } from "./units.ts";

export type InspectorMode = "detail" | "diff" | "wire";
export type TurnFilter = "all" | "err" | "bust" | "slow";
export type InspectorAction = InspectorMode | "copy" | "curl" | "export";

export const SLOW_TURN_MS = 10_000;
const MAX_SPAN_ROWS = 4;

export interface SessionViewState {
  filter: TurnFilter;
  mode: InspectorMode;
  feedScroll: number;
  /** Set by jumps (x, b, Enter from Audit) so the target row lands mid-feed, not on the edge. */
  centerFeed: boolean;
  /** Optional focused span index (set by x error cycling or Audit event jump) so that call surfaces first. */
  focusedSpanIndex: number | null;
  bodyScroll: number;
  bodyKey: string;
  bodyMaxScroll: number;
  bodyPage: number;
  feedRows: Array<{ turnIndex: number; y: number; x0: number; x1: number }>;
  filterHitBoxes: Array<{ filter: TurnFilter; x0: number; x1: number; y: number }>;
  actionHitBoxes: Array<{ id: InspectorAction; x0: number; x1: number; y: number }>;
  feedRect: Rect;
  inspectorRect: Rect;
}

export function createSessionViewState(): SessionViewState {
  const empty = { x: 0, y: 0, columns: 0, rows: 0 };
  return {
    filter: "all",
    mode: "detail",
    feedScroll: 0,
    centerFeed: false,
    focusedSpanIndex: null,
    bodyScroll: 0,
    bodyKey: "",
    bodyMaxScroll: 0,
    bodyPage: 10,
    feedRows: [],
    filterHitBoxes: [],
    actionHitBoxes: [],
    feedRect: empty,
    inspectorRect: empty,
  };
}

export function turnMatchesFilter(turn: Turn, filter: TurnFilter): boolean {
  if (filter === "err") return turnHasError(turn);
  if (filter === "bust") return turn.autopsy?.status === "bust";
  if (filter === "slow") return turn.durationMs >= SLOW_TURN_MS;
  return true;
}

/** Store indexes of the turns shown in the feed, newest first (top row first). */
export function visibleTurnIndexes(store: VrelStore, filter: TurnFilter): number[] {
  const out: number[] = [];
  for (let i = store.turns.length - 1; i >= 0; i--) {
    if (turnMatchesFilter(store.turns[i]!, filter)) out.push(i);
  }
  return out;
}

export function isUnpriced(turn: Turn): boolean {
  const tokens = turn.context.cachedTokens + turn.context.uncachedInputTokens + turn.context.outputTokens;
  return turn.costUsd === 0 && tokens > 0 && !getModelPrice(turn.model, turn.context.cachedTokens + turn.context.uncachedInputTokens);
}

function fmtCost(turn: Turn): string {
  if (isUnpriced(turn)) return "unpr.";
  const c = turn.costUsd;
  if (c >= 100) return `$${Math.round(c)}`;
  if (c >= 10) return `$${c.toFixed(1)}`;
  return `$${c.toFixed(2)}`;
}

export interface SessionLayout {
  feed: Rect;
  head: Rect;
  body: Rect;
  spans: Span[];
  hiddenSpans: number;
}

/** Picks at most four spans to chart: the LLM call, failures, then the slowest, in time order. */
function chartSpans(turn: Turn): { spans: Span[]; hidden: number } {
  if (turn.spans.length <= MAX_SPAN_ROWS) return { spans: turn.spans, hidden: 0 };
  const ranked = turn.spans
    .map((s, i) => ({ s, i, score: (s.kind === "llm" && i === 0 ? 1e12 : 0) + (s.status === "error" ? 1e11 : 0) + (s.hot ? 1e10 : 0) + s.durationMs }))
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_SPAN_ROWS)
    .sort((a, b) => a.i - b.i)
    .map((x) => x.s);
  return { spans: ranked, hidden: turn.spans.length - ranked.length };
}

export function computeSessionLayout(rect: Rect, turn: Turn | undefined): SessionLayout {
  const leftW = Math.max(36, Math.min(Math.floor(rect.columns * 0.4), rect.columns - 60));
  const [feed, right] = split(rect, "columns", [leftW, -1], 1);
  const picked = turn ? chartSpans(turn) : { spans: [], hidden: 0 };
  const spanRows = Math.max(1, picked.spans.length) + (picked.hidden > 0 ? 1 : 0) + (turn?.contextAdded ? 1 : 0);
  const headRows = Math.min(Math.max(5, spanRows + 4), Math.max(5, right!.rows - 8));
  const [head, body] = split(right!, "rows", [headRows, -1], 1);
  return { feed: feed!, head: head!, body: body!, spans: picked.spans, hiddenSpans: picked.hidden };
}

export function paintSessionSurface(surface: PixelSurface, layout: SessionLayout, turn: Turn | undefined, pal: VrelPalette): void {
  surface.card(layout.feed, pal.hexSurface, pal.hexBg);
  const hasErr = turn ? turnHasError(turn) : false;
  const isBust = turn?.autopsy?.status === "bust";
  surface.card(layout.head, pal.hexSurface, pal.hexBg, hasErr ? pal.hexCoral : isBust ? pal.hexAmber : undefined);
  if (pal.name === "obsidian" && (hasErr || isBust)) {
    surface.glow(layout.head.x + 18, layout.head.y * 2 + 3, 26, 5, hasErr ? pal.hexCoral : pal.hexAmber, 0.12, layout.head);
  }
  surface.card(layout.body, pal.hexSurface, pal.hexBg);
}

// ---------------------------------------------------------------------------------------------
// Body line model: styled segments per row, laid out once per turn/mode/width.

interface Seg {
  text: string;
  fg: Color;
  bold?: boolean;
  bg?: Color;
}

interface BodyLine {
  segs: Seg[];
  bg?: Color;
}

class Lines {
  out: BodyLine[] = [];
  width: number;
  pal: VrelPalette;
  constructor(width: number, pal: VrelPalette) {
    this.width = width;
    this.pal = pal;
  }

  blank(bg?: Color): void {
    this.out.push({ segs: [], bg });
  }

  line(segs: Seg[], bg?: Color): void {
    this.out.push({ segs, bg });
  }

  heading(label: string, fg: Color, right = ""): void {
    const segs: Seg[] = [{ text: label, fg, bold: true }];
    if (right) segs.push({ text: `  ${right}`, fg: this.pal.muted });
    this.out.push({ segs });
  }

  /** Wraps text into rows, keeping its own line breaks; when headTail is set, preserves the tail lines of long errors. */
  para(raw: string, fg: Color, opts: { indent?: number; bg?: Color; maxLines?: number; bold?: boolean; prefix?: Seg; headTail?: boolean } = {}): number {
    const indent = opts.indent ?? 0;
    const width = Math.max(8, this.width - indent - (opts.prefix ? widthOf(opts.prefix.text) : 0));
    const sourceLines = redactSecrets(raw).replace(/\t/g, "  ").split(/\r?\n/);
    const max = opts.maxLines ?? 400;
    const allRows: string[] = [];
    for (const srcLine of sourceLines) {
      const src = srcLine.replace(/\s+$/, "");
      const rows = src.length === 0 ? [""] : wrap(src, width);
      for (const row of rows) allRows.push(row);
    }
    const emit = (row: string, idx: number, rowFg: Color = fg): void => {
      const segs: Seg[] = [];
      if (indent > 0) segs.push({ text: " ".repeat(indent), fg: rowFg });
      if (opts.prefix) segs.push(idx === 0 ? opts.prefix : { text: " ".repeat(widthOf(opts.prefix.text)), fg: rowFg });
      segs.push({ text: row, fg: rowFg, bold: opts.bold });
      this.out.push({ segs, bg: opts.bg });
    };
    if (allRows.length <= max) {
      for (let i = 0; i < allRows.length; i++) emit(allRows[i]!, i);
      return 0;
    }
    if (opts.headTail && max >= 5) {
      const headN = Math.max(2, Math.floor((max - 1) * 0.4));
      const tailN = max - 1 - headN;
      const omitted = allRows.length - headN - tailN;
      for (let i = 0; i < headN; i++) emit(allRows[i]!, i);
      emit(`… (${omitted} lines omitted) …`, headN, this.pal.muted);
      for (let i = 0; i < tailN; i++) emit(allRows[allRows.length - tailN + i]!, headN + 1 + i);
      return omitted;
    }
    for (let i = 0; i < max; i++) emit(allRows[i]!, i);
    return allRows.length - max;
  }
}

function trimBlock(raw: string): string {
  return raw.replace(/^\s*\n/, "").replace(/\s+$/, "");
}

function buildDetail(turn: Turn, prev: Turn | undefined, width: number, pal: VrelPalette, focusedSpanIndex: number | null = null, unit: CostUnit = "tokens"): BodyLine[] {
  const L = new Lines(width, pal);
  const rawErrors = turnErrors(turn);
  const errors = focusedSpanIndex !== null
    ? [
        ...rawErrors.filter((e) => e.spanIndex === focusedSpanIndex),
        ...rawErrors.filter((e) => e.spanIndex !== focusedSpanIndex),
      ]
    : rawErrors;
  const rawCalls = toolCallsForTurn(turn);
  const calls = focusedSpanIndex !== null
    ? [
        ...rawCalls.filter((c) => c.spanIndex === focusedSpanIndex),
        ...rawCalls.filter((c) => c.spanIndex !== focusedSpanIndex),
      ]
    : rawCalls;

  // 1. Error callout: the exact failing call, its own command, and its full output.
  const expandedErrorSpans = new Set<number>();
  if (errors.length > 0) {
    for (const err of errors.slice(0, 3)) {
      expandedErrorSpans.add(err.spanIndex);
      const bg = pal.coralBg;
      const focusedTag = focusedSpanIndex !== null && err.spanIndex === focusedSpanIndex && errors.length > 1 ? " [selected]" : "";
      const snip = oneLine(err.snippet, 260);
      const inlineRoom = width - widthOf(err.display) - widthOf(focusedTag) - 14;
      if (widthOf(snip) <= inlineRoom) {
        L.line([
          { text: " ✕ FAILED ", fg: pal.coral, bold: true },
          { text: ` ${err.display}${focusedTag}`, fg: pal.fgBright, bold: true },
          { text: `  ${snip}`, fg: pal.coral, bold: true },
        ], bg);
      } else {
        L.line([
          { text: " ✕ FAILED ", fg: pal.coral, bold: true },
          { text: ` ${err.display}${focusedTag}`, fg: pal.fgBright, bold: true },
        ], bg);
        L.para(snip, pal.coral, { indent: 3, bg, maxLines: 2, bold: true });
      }
      if (err.arg) L.para(err.arg, pal.fgBright, { indent: 1, bg, maxLines: 4, prefix: { text: "$ ", fg: pal.coral, bold: true } });
      const out = trimBlock(err.output);
      if (out && out !== err.snippet) {
        L.para(out, pal.fg, { indent: 3, bg, maxLines: 14, headTail: true });
      }
      L.blank();
    }
    if (errors.length > 3) {
      L.line([{ text: `+${errors.length - 3} more failures in this turn (see TOOL CALLS)`, fg: pal.coral }]);
    }
    L.line([{ text: "[x] next error  ·  [c] copy handoff for a fresh thread", fg: pal.muted }]);
    L.blank();
  }

  // 2. Cache bust callout: cause, cost, the fix, and a short diff preview.
  const a = turn.autopsy;
  if (a?.status === "bust") {
    const bg = pal.coralBg;
    L.line([
      { text: " ⚡ CACHE BUST ", fg: pal.amber, bold: true },
      { text: ` ${bustHeading(turn, prev)}`, fg: pal.fgBright, bold: true },
    ], bg);
    L.para(`Root cause: ${a.rootCause}`, pal.fg, { indent: 3, bg, maxLines: 3 });
    const wasted = `Re-sent: ${fmtTokens(a.wastedTokens)} tokens that had been cached`;
    const cost = unit === "usd" && a.wastedUsd >= 0.005 ? `(${fmtUsdEstimate(a.wastedUsd)})` : "";
    // Keep the estimate whole: on the same row when it fits, else on its own row.
    const oneRow = cost && widthOf(`${wasted} ${cost}`) <= width - 3;
    L.para(oneRow ? `${wasted} ${cost}` : wasted, pal.coral, { indent: 3, bg, maxLines: 2, bold: true });
    if (cost && !oneRow) L.para(cost, pal.coral, { indent: 3, bg, maxLines: 1 });
    // The context-aware part of a fix (a subagent's own setting) comes last, so the fix is not cut at two lines.
    L.para(`Fix: ${bustFix(a, turn.provider)}`, pal.mint, { indent: 3, bg, maxLines: 4 });
    // An unchanged row shown for context (a tool before the first changed one) is not a change.
    const changed = a.diffs.filter((d) => d.kind !== "same" && !(d.kind === "context" && d.leftText === d.rightText)).slice(0, 3);
    for (const d of changed) {
      const sign = d.kind === "removed" ? "- " : d.kind === "added" ? "+ " : "~ ";
      const body = d.kind === "removed" ? d.leftText : d.kind === "added" ? d.rightText : `${d.leftText} -> ${d.rightText}`;
      L.line([{ text: `   ${sign}${oneLine(body, width - 6)}`, fg: d.kind === "removed" ? pal.coral : d.kind === "added" ? pal.mint : pal.amber }], bg);
    }
    L.line([{ text: "   [p] full cache diff  ·  [b] next bust", fg: pal.muted }], bg);
    L.blank();
  }

  // 3. Prompt -> Thinking -> Tool calls -> Reply.
  const prompt = [...turn.messages].reverse().find((m) => m.role === "user" && !m.toolName && m.content.trim());
  if (prompt) {
    L.heading("PROMPT", pal.accent);
    const cut = L.para(cleanPrompt(prompt.content) === prompt.content.trim() ? prompt.content.trim() : cleanPrompt(prompt.content), pal.fgBright, { maxLines: 10 });
    if (cut > 0) L.line([{ text: `… ${cut} more lines`, fg: pal.faint }]);
    L.blank();
  }
  const system = turn.messages.find((m) => m.role === "system" && m.content.trim());
  if (system && !prompt) {
    L.heading("SYSTEM", pal.muted);
    L.para(system.content, pal.muted, { maxLines: 4 });
    L.blank();
  }
  const thinking = turn.messages.filter((m) => m.thinking && m.thinking.trim());
  if (thinking.length > 0) {
    L.heading("THINKING", pal.violet);
    for (const m of thinking) L.para(m.thinking!.trim(), pal.muted, { maxLines: 12 });
    L.blank();
  }
  if (calls.length > 0) {
    L.heading(`TOOL CALLS (${calls.length})`, pal.accent);
    for (const call of calls) {
      const icon = call.failed ? "✕" : call.status === "streaming" ? "◌" : call.status === "requested" ? "→" : call.status === "warn" ? "▲" : "●";
      const iconFg = call.failed ? pal.coral : call.status === "warn" ? pal.amber : call.status === "requested" ? pal.accent : pal.mint;
      const dur = call.status === "requested" ? "requested" : call.status === "streaming" ? "running" : call.durationMs !== undefined ? fmtMs(call.durationMs) : "";
      const alreadyShown = call.failed && expandedErrorSpans.has(call.spanIndex);
      L.line([
        { text: `${icon} `, fg: iconFg, bold: true },
        { text: call.name, fg: call.failed ? pal.coral : pal.fgBright, bold: true },
        { text: dur ? `  ${dur}` : "", fg: pal.muted },
        { text: alreadyShown ? "  (failure details above)" : "", fg: pal.faint },
      ]);
      if (alreadyShown) continue;
      if (call.arg) {
        L.para(call.arg, pal.fg, { indent: 2, maxLines: 4, prefix: { text: "$ ", fg: pal.accent, bold: true } });
      } else if (call.args && call.args !== "{}") {
        L.para(call.args, pal.fg, { indent: 2, maxLines: 4 });
      }
      const out = trimBlock(call.result);
      if (out) {
        const cut = L.para(out, call.failed ? pal.coral : pal.muted, { indent: 4, maxLines: call.failed ? 30 : 8, headTail: call.failed });
        if (cut > 0 && !call.failed) L.line([{ text: `    … ${cut} more lines`, fg: pal.faint }]);
      }
    }
    L.blank();
  }
  const replies = turn.messages.filter((m) => m.role === "assistant" && !m.toolName && m.content.trim());
  if (replies.length > 0) {
    L.heading(replies.some((m) => m.label.toLowerCase().includes("checkpoint")) ? "COMPACTION CHECKPOINT" : "REPLY", pal.mint);
    for (const m of replies) L.para(m.content.trim(), pal.fg, { maxLines: 60 });
    L.blank();
  }

  if (turn.spans.length > MAX_SPAN_ROWS) {
    L.heading(`ALL SPANS (${turn.spans.length})`, pal.muted);
    for (const s of turn.spans) {
      const fg = s.status === "error" ? pal.coral : s.status === "warn" ? pal.amber : pal.fg;
      L.line([
        { text: `${s.kind.toUpperCase().padEnd(5)} `, fg: pal.faint },
        { text: truncate(s.name, Math.max(12, Math.floor(width * 0.4))), fg, bold: s.status === "error" },
        { text: `  +${fmtMs(s.startMs)} · ${fmtMs(s.durationMs)}`, fg: pal.muted },
        { text: s.detail ? `  ${oneLine(s.detail, Math.max(10, width - 60))}` : "", fg: pal.muted },
      ]);
    }
    L.blank();
  }

  const c = turn.context;
  const totalIn = c.cachedTokens + c.uncachedInputTokens;
  const hit = totalIn > 0 ? Math.round((c.cachedTokens / totalIn) * 100) : 0;
  L.heading("TOKENS & CACHE", pal.muted);
  L.line([
    { text: `Input ${fmtTokens(totalIn)}`, fg: pal.fg },
    { text: `  cached ${fmtTokens(c.cachedTokens)} (${hit}%)`, fg: pal.mint },
    { text: `  new ${fmtTokens(c.uncachedInputTokens)}`, fg: c.uncachedInputTokens > c.cachedTokens ? pal.amber : pal.muted },
    { text: `  output ${fmtTokens(c.outputTokens)}`, fg: pal.accent },
    { text: c.thinkingTokens > 0 ? `  thinking ${fmtTokens(c.thinkingTokens)}` : "", fg: pal.violet },
  ]);
  const status = a ? (a.status === "bust" ? "bust" : a.status === "hit" ? "healthy hit" : a.status === "cold" ? "cold seed" : "partial hit") : "no cache data";
  const hasTtft = turn.spans[0]?.ttftMs !== undefined && turn.ttftMs > 0;
  L.line([
    unit === "tokens"
      ? { text: `Total ${fmtTokens(turnTotalTokens(turn))} tok`, fg: pal.fg }
      : { text: `Est. API cost ${isUnpriced(turn) ? "unpriced" : `$${turn.costUsd.toFixed(4)}`}`, fg: pal.fg },
    { text: hasTtft ? `  TTFT ${fmtMs(turn.ttftMs)}` : "", fg: pal.muted },
    { text: `  cache ${status}`, fg: a?.status === "bust" ? pal.coral : a?.status === "hit" ? pal.mint : pal.muted },
    { text: `  ${turn.method} ${oneLine(turn.path, 40)} → ${turn.statusCode}`, fg: turn.statusCode >= 400 ? pal.coral : pal.faint },
  ]);
  return L.out;
}

interface PairedDiffRow {
  section: string;
  leftKind: "same" | "removed" | "empty";
  rightKind: "same" | "added" | "empty";
  leftText: string;
  rightText: string;
}

function pairDiffRows(diffs: CacheDiffLine[]): PairedDiffRow[] {
  const rows: PairedDiffRow[] = [];
  for (let i = 0; i < diffs.length; i++) {
    const curr = diffs[i]!;
    const next = diffs[i + 1];
    if (curr.kind === "removed" && next && next.kind === "added" && next.section === curr.section) {
      rows.push({ section: curr.section, leftKind: "removed", rightKind: "added", leftText: curr.leftText, rightText: next.rightText });
      i++;
    } else if (curr.kind === "removed") {
      rows.push({ section: curr.section, leftKind: "removed", rightKind: "empty", leftText: curr.leftText, rightText: "" });
    } else if (curr.kind === "added") {
      rows.push({ section: curr.section, leftKind: "empty", rightKind: "added", leftText: "", rightText: curr.rightText });
    } else {
      rows.push({ section: curr.section, leftKind: "same", rightKind: "same", leftText: curr.leftText, rightText: curr.rightText });
    }
  }
  return rows;
}

function pad(textIn: string, width: number): string {
  const t = truncate(textIn, width);
  return t + " ".repeat(Math.max(0, width - widthOf(t)));
}

function buildCacheDiff(store: VrelStore, turnIndex: number, width: number, pal: VrelPalette, unit: CostUnit = "tokens"): BodyLine[] {
  const L = new Lines(width, pal);
  const turn = store.turns[turnIndex]!;
  const a = turn.autopsy;
  const baseline = a?.baselineTurnId ? store.turns.find((t) => t.id === a.baselineTurnId) : store.turns[turnIndex - 1];
  const prev = store.turns[turnIndex - 1];

  const hasWire = Boolean(
    (turn.rawRequestJson && (!baseline || baseline.rawRequestJson)) ||
    store.provenance === "wire" ||
    turn.systemPromptHash ||
    turn.toolSchemas.length > 0,
  );
  const PHANTOM_MATCH = /^system prompt \(0 tok\) matched$|^all 0 tool schemas \(0 tok\) matched$/;
  if (!a) {
    L.line([{ text: "No prompt-cache metadata on this turn.", fg: pal.muted }]);
  } else {
    const isBust = a.status === "bust";
    const badge = isBust
      ? `⚡ CACHE BUST · ${bustHeading(turn, prev)}`
      : a.status === "hit"
        ? `✓ HEALTHY HIT · ${(a.cacheHitRatio * 100).toFixed(1)}% of the prompt reused`
        : a.status === "cold"
          ? "○ COLD PREFIX SEED · first turn writes the cache"
          : `◐ PARTIAL HIT · ${(a.cacheHitRatio * 100).toFixed(1)}% reused`;
    L.line([{ text: badge, fg: isBust ? pal.coral : a.status === "hit" ? pal.mint : pal.accent, bold: true }]);
    L.line([
      { text: hasWire ? "Evidence: captured HTTP request (exact prefix diff)" : "Evidence: local transcript (tokens & timestamps; use vrel claude/codex for prefix diff)", fg: pal.faint },
    ]);
    L.para(`${hasWire ? "Root cause" : "Inferred cause"}: ${a.rootCause}`, pal.fgBright, { maxLines: 3 });
    L.para(isBust ? bustSummary(a, unit) : a.summary, pal.muted, { maxLines: 2 });
    if (isBust) L.para(`Fix: ${bustFix(a, turn.provider)}`, pal.mint, { maxLines: 4 });
    for (const m of a.matchedSections.filter((s) => !PHANTOM_MATCH.test(s)).slice(0, 4)) L.line([{ text: "✓ ", fg: pal.mint, bold: true }, { text: m, fg: pal.muted }]);
    L.blank();
  }

  const paired = a ? pairDiffRows(a.diffs) : [];
  if (paired.length > 0) {
    L.heading(`${hasWire ? "PREFIX DIFF" : "CACHE DROP"} · TURN ${baseline?.index ?? "?"} VS TURN ${turn.index}`, pal.fgBright);
    const secW = 11;
    const colW = Math.max(10, Math.floor((width - secW - 3) / 2));
    L.line([
      { text: pad("SECTION", secW), fg: pal.faint, bold: true },
      { text: pad(`TURN ${baseline?.index ?? "?"} (PREVIOUS)`, colW), fg: pal.faint, bold: true },
      { text: " │ ", fg: pal.border },
      { text: pad(`TURN ${turn.index} (CURRENT)`, colW), fg: pal.faint, bold: true },
    ]);
    for (const row of paired) {
      const changed = row.leftKind === "removed" || row.rightKind === "added";
      const leftParts = row.leftText.split(" · ");
      const rightParts = row.rightText.split(" · ");
      const leftTail = leftParts.slice(1).join(" · ");
      const rightTail = rightParts.slice(1).join(" · ");
      const sameTail = leftParts.length > 1 && rightParts.length > 1 && leftTail === rightTail;
      const leftBody = sameTail ? leftParts[0]! : row.leftText;
      const rightBody = sameTail ? rightParts[0]! : row.rightText;
      const left = leftBody ? `${row.leftKind === "removed" ? "- " : "  "}${leftBody}` : "";
      const right = rightBody ? `${row.rightKind === "added" ? "+ " : "  "}${rightBody}` : "";
      L.line([
        { text: pad(row.section, secW), fg: changed ? pal.fgBright : pal.faint, bold: changed },
        { text: pad(redactSecrets(left), colW), fg: row.leftKind === "removed" ? pal.coral : pal.muted, bold: row.leftKind === "removed", bg: row.leftKind === "removed" ? pal.coralBg : undefined },
        { text: " │ ", fg: pal.border },
        { text: pad(redactSecrets(right), colW), fg: row.rightKind === "added" ? pal.mint : pal.muted, bold: row.rightKind === "added", bg: row.rightKind === "added" ? pal.accentBg : undefined },
      ]);
    }
    L.blank();
  }

  // Turn vs previous: the numbers that explain a hit or a bust, for transcripts without wire diffs.
  if (prev) {
    L.heading(`TURN ${prev.index} -> TURN ${turn.index}`, pal.fgBright);
    const labelW = 16;
    const colW = Math.max(12, Math.floor((width - labelW) / 2));
    const row = (label: string, l: string, r: string, changed: boolean): void => {
      L.line([
        { text: pad(label, labelW), fg: pal.muted },
        { text: pad(l, colW), fg: pal.fg },
        { text: pad(r, colW), fg: changed ? pal.amber : pal.fg, bold: changed },
      ]);
    };
    const pc = prev.context;
    const cc = turn.context;
    const pin = pc.cachedTokens + pc.uncachedInputTokens;
    const cin = cc.cachedTokens + cc.uncachedInputTokens;
    row("Model", prev.model, turn.model, prev.model !== turn.model);
    row("Input tokens", fmtTokens(pin), fmtTokens(cin), false);
    row("Cached tokens", fmtTokens(pc.cachedTokens), fmtTokens(cc.cachedTokens), cc.cachedTokens < pc.cachedTokens * 0.5);
    row("Hit %", `${pin > 0 ? Math.round((pc.cachedTokens / pin) * 100) : 0}%`, `${cin > 0 ? Math.round((cc.cachedTokens / cin) * 100) : 0}%`, false);
    const gap = turn.startedAtMs !== undefined && prev.startedAtMs !== undefined
      ? turn.startedAtMs - (prev.startedAtMs + prev.durationMs)
      : 0;
    const idleCause = turn.autopsy?.status === "bust" && ["ttl", "ttl5m", "idle"].includes(classifyBustCause(turn.autopsy));
    if (gap > 0) row("Gap before", "—", fmtMs(gap), idleCause);
    if (unit === "tokens") row("New tokens", fmtNewTokens(prev), fmtNewTokens(turn), turn.autopsy?.status === "bust");
    else row("Est. API cost", isUnpriced(prev) ? "unpriced" : `$${prev.costUsd.toFixed(4)}`, isUnpriced(turn) ? "unpriced" : `$${turn.costUsd.toFixed(4)}`, false);
    if (idleCause) L.line([{ text: bustLabel(turn, prev), fg: pal.amber }]);
    L.blank();
  }

  L.heading("CACHE LEDGER", pal.fgBright, "newest first");
  for (let i = store.turns.length - 1; i >= 0 && L.out.length < 400; i--) {
    const t = store.turns[i]!;
    const active = i === turnIndex;
    const tin = t.context.cachedTokens + t.context.uncachedInputTokens;
    const s = t.autopsy?.status;
    const diag = s === "bust" ? `⚡ bust -${fmtTokens(t.autopsy!.wastedTokens)}` : s === "hit" ? "● hit" : s === "cold" ? "○ cold" : s === "warm" ? "◐ partial" : "·";
    L.line([
      { text: `${active ? "▸" : " "} ${`T${t.index}`.padEnd(6)}`, fg: active ? pal.fgBright : pal.muted, bold: active },
      { text: `${t.autopsy ? `${(t.autopsy.cacheHitRatio * 100).toFixed(0)}%` : "-"}`.padStart(5), fg: s === "bust" ? pal.coral : pal.accent },
      { text: `  ${fmtTokens(tin).padStart(7)} in  ${fmtTokens(t.context.cachedTokens).padStart(7)} cached  `, fg: pal.fg },
      unit === "tokens"
        ? { text: fmtNewTokens(t).padStart(6), fg: s === "bust" ? pal.amber : pal.fg }
        : { text: fmtCost(t).padStart(6), fg: isUnpriced(t) ? pal.amber : pal.fg },
      { text: `  ${diag}`, fg: s === "bust" ? pal.coral : s === "hit" ? pal.mint : pal.muted, bold: s === "bust" },
    ], active ? pal.accentBg : undefined);
  }
  return L.out;
}

function clipHeadTail(raw: string, max = 600): string {
  const flat = redactSecrets(raw).replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const head = Math.floor(max * 0.45);
  const tail = max - head - 5;
  return `${flat.slice(0, head)} … ${flat.slice(-tail)}`;
}

export function buildRawWireText(turn: Turn): string {
  const lines: string[] = [];
  if (!turn.rawRequestJson && !turn.rawResponseJson && turn.requestHeaders.length === 0) {
    lines.push("### LOCAL TRANSCRIPT RECORD (run `vrel claude` or `vrel codex` to capture raw HTTP)");
    lines.push("");
    const record = {
      id: turn.id,
      index: turn.index,
      timestamp: turn.timestamp,
      provider: turn.provider,
      model: turn.model,
      durationMs: turn.durationMs,
      ttftMs: turn.ttftMs,
      costUsd: Number(turn.costUsd.toFixed(4)),
      context: turn.context,
      autopsy: turn.autopsy
        ? {
            status: turn.autopsy.status,
            cacheHitRatio: Number(turn.autopsy.cacheHitRatio.toFixed(4)),
            wastedTokens: turn.autopsy.wastedTokens,
            wastedUsd: Number(turn.autopsy.wastedUsd.toFixed(4)),
            rootCause: turn.autopsy.rootCause,
          }
        : undefined,
      spans: turn.spans.map((s) => ({
        name: s.name,
        kind: s.kind,
        status: s.status,
        startMs: s.startMs,
        durationMs: s.durationMs,
        detail: s.detail ? (s.status === "error" ? redactSecrets(s.detail) : clipHeadTail(s.detail, 600)) : undefined,
      })),
      messages: turn.messages.map((m) => ({
        role: m.role,
        label: m.label,
        content: m.content ? oneLine(m.content, 300) : undefined,
        thinking: m.thinking ? oneLine(m.thinking, 200) : undefined,
        toolName: m.toolName,
        toolArgs: m.toolArgs ? oneLine(m.toolArgs, 300) : undefined,
        toolResult: m.toolResult ? redactSecrets(m.toolResult) : undefined,
      })),
    };
    lines.push(JSON.stringify(record, null, 2));
    return redactSecrets(lines.join("\n"));
  }
  const sensitiveHeader = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-goog-api-key)$/i;
  const fmtHeader = (h: { key: string; value: string }): string =>
    `${h.key}: ${sensitiveHeader.test(h.key.trim()) ? "[redacted]" : h.value}`;
  lines.push(`### REQUEST  ${turn.method} ${turn.path}`);
  for (const h of turn.requestHeaders) lines.push(fmtHeader(h));
  lines.push("");
  lines.push(turn.rawRequestJson || "(no captured request body)");
  lines.push("");
  lines.push(`### RESPONSE  HTTP/1.1 ${turn.statusCode}`);
  for (const h of turn.responseHeaders) lines.push(fmtHeader(h));
  lines.push("");
  lines.push(turn.rawResponseJson || "(no captured response body)");
  return redactSecrets(lines.join("\n"));
}

function buildRawWire(turn: Turn, width: number, pal: VrelPalette): BodyLine[] {
  const out: BodyLine[] = [];
  for (const raw of buildRawWireText(turn).split("\n")) {
    const fg = raw.startsWith("###")
      ? pal.accent
      : /^[A-Za-z0-9-]+: /.test(raw)
        ? pal.violet
        : pal.fg;
    const rows = raw.length === 0 ? [""] : wrap(raw, Math.max(8, width));
    for (const row of rows) out.push({ segs: [{ text: row, fg, bold: raw.startsWith("###") }] });
    if (out.length > 4000) break;
  }
  return out;
}

export function buildCurlForTurn(turn: Turn, proxyPort: number): string | null {
  if (turn.provider === "mcp" || turn.provider === "otel") return null;
  if (!turn.rawRequestJson || proxyPort <= 0) return null;
  const prefix = turn.provider === "http" ? "" : `/${turn.provider}`;
  const url = `http://127.0.0.1:${proxyPort}${prefix}${turn.path}`;
  const headers: string[] = ["-H 'content-type: application/json'"];
  if (turn.provider === "anthropic") {
    const version = turn.requestHeaders.find((h) => h.key.toLowerCase() === "anthropic-version")?.value ?? "2023-06-01";
    headers.push(`-H 'anthropic-version: ${version.replace(/'/g, "'\\''")}'`);
  }
  const body = redactSecrets(turn.rawRequestJson).replace(/\n/g, " ").replace(/'/g, "'\\''");
  return `curl -X ${turn.method} '${url}' ${headers.join(" ")} -d '${body}'`;
}

// ---------------------------------------------------------------------------------------------

function drawFeed(
  frame: Frame,
  r: Rect,
  store: VrelStore,
  summaries: TurnSummary[],
  selectedIndex: number,
  state: SessionViewState,
  pal: VrelPalette,
  unit: CostUnit = "tokens",
): void {
  const bg = pal.surface;
  state.feedRows = [];
  state.filterHitBoxes = [];
  if (r.rows < 6 || r.columns < 24) return;
  const visible = visibleTurnIndexes(store, state.filter);

  let errN = 0;
  let bustN = 0;
  let slowN = 0;
  for (const t of store.turns) {
    if (turnHasError(t)) errN += 1;
    if (t.autopsy?.status === "bust") bustN += 1;
    if (t.durationMs >= SLOW_TURN_MS) slowN += 1;
  }

  let x = text(frame, r.x + 2, r.y + 1, "TURNS", { fg: pal.fgBright, bg, bold: true }, r);
  const hidden = (store.truncatedTurns ?? 0) + (store.droppedTurns ?? 0);
  const truncated = hidden > 0
    ? ` (last ${store.turns.length} of ${store.turns.length + hidden}${store.droppedTurns ? `, ${store.droppedTurns} earlier not kept by the capture` : ""})`
    : ` ${store.turns.length}`;
  text(frame, x, r.y + 1, truncate(truncated, Math.max(4, r.columns - (x - r.x) - 12)), { fg: pal.muted, bg }, r);
  const pos = visible.indexOf(selectedIndex);
  const counter = visible.length > 0 ? `${pos >= 0 ? pos + 1 : "-"}/${visible.length}` : "0/0";
  text(frame, r.x + r.columns - widthOf(counter) - 2, r.y + 1, counter, { fg: pal.faint, bg }, r);

  const pills: Array<{ id: TurnFilter; key: string; label: string; tone: Color }> = [
    { id: "all", key: "a", label: `All ${store.turns.length}`, tone: pal.accent },
    { id: "err", key: "e", label: `✕ Err ${errN}`, tone: pal.coral },
    { id: "bust", key: "B", label: `⚡ Bust ${bustN}`, tone: pal.amber },
    { id: "slow", key: "w", label: `Slow ${slowN}`, tone: pal.violet },
  ];
  x = r.x + 2;
  for (const p of pills) {
    const active = state.filter === p.id;
    const label = ` ${p.key} ${p.label} `;
    if (x + widthOf(label) > r.x + r.columns - 1) break;
    const x0 = x;
    const hasAny = p.id === "all" || (p.id === "err" ? errN : p.id === "bust" ? bustN : slowN) > 0;
    x = text(frame, x, r.y + 2, label, active
      ? { fg: pal.bg, bg: p.tone, bold: true }
      : { fg: hasAny && p.id !== "all" ? p.tone : pal.muted, bg: pal.surfaceAlt }, r);
    state.filterHitBoxes.push({ filter: p.id, x0, x1: x - 1, y: r.y + 2 });
    x = text(frame, x, r.y + 2, " ", { bg }, r);
  }
  text(frame, r.x + 2, r.y + 3, "─".repeat(Math.max(1, r.columns - 4)), { fg: pal.border, bg }, r);

  const top = r.y + 4;
  const avail = Math.max(1, r.y + r.rows - 1 - top);
  if (visible.length === 0) {
    const msg = state.filter === "all" ? "No turns yet." : `No ${state.filter === "err" ? "error" : state.filter === "bust" ? "cache-bust" : "slow"} turns. Press [a] for all.`;
    text(frame, r.x + 2, top + 1, truncate(msg, r.columns - 4), { fg: pal.muted, bg }, r);
    return;
  }
  if (pos >= 0 && state.centerFeed) {
    state.feedScroll = Math.max(0, pos - Math.floor(avail / 2));
  } else if (pos >= 0) {
    if (pos < state.feedScroll) state.feedScroll = pos;
    else if (pos >= state.feedScroll + avail) state.feedScroll = pos - avail + 1;
  }
  state.feedScroll = Math.max(0, Math.min(state.feedScroll, Math.max(0, visible.length - avail)));
  state.centerFeed = false;

  const inner = r.columns - 3;
  const numW = `T${store.turns.at(-1)?.index ?? 0}`.length + 1;
  for (let row = 0; row < avail; row++) {
    const vi = state.feedScroll + row;
    const ti = visible[vi];
    if (ti === undefined) break;
    const t = store.turns[ti]!;
    const s = summaries[ti] ?? { icon: "○", tone: "cold" as const, text: "" };
    const y = top + row;
    const sel = ti === selectedIndex;
    const rowBg = sel ? pal.accentBg : bg;
    if (sel) {
      text(frame, r.x + 1, y, " ".repeat(Math.max(1, r.columns - 2)), { bg: rowBg }, r);
      text(frame, r.x + 1, y, "▌", { fg: pal.accent, bg: rowBg, bold: true }, r);
    }
    const iconFg = s.tone === "error" ? pal.coral : s.tone === "bust" ? pal.amber : s.tone === "hit" ? pal.mint : pal.muted;
    let cx = r.x + 2;
    cx = text(frame, cx, y, `${s.icon} `, { fg: iconFg, bg: rowBg, bold: true }, r);
    cx = text(frame, cx, y, `T${t.index}`.padEnd(numW), { fg: sel ? pal.fgBright : pal.fg, bg: rowBg, bold: sel }, r);
    const dur = fmtMs(t.durationMs).padStart(5);
    cx = text(frame, cx, y, dur, { fg: t.durationMs >= SLOW_TURN_MS ? pal.violet : pal.muted, bg: rowBg }, r);
    if (unit === "tokens") {
      const bust = t.autopsy?.status === "bust";
      cx = text(frame, cx, y, fmtNewTokens(t).padStart(6), { fg: bust ? pal.amber : pal.muted, bg: rowBg, bold: bust }, r);
    } else {
      cx = text(frame, cx, y, fmtCost(t).padStart(6), { fg: isUnpriced(t) ? pal.amber : pal.muted, bg: rowBg }, r);
    }
    cx = text(frame, cx, y, " ", { bg: rowBg }, r);
    const remain = r.x + inner - cx + 1;
    if (remain > 4) {
      const fg = s.tone === "error" ? pal.coral : s.tone === "bust" ? pal.amber : sel ? pal.fgBright : pal.fg;
      text(frame, cx, y, truncate(s.text, remain), { fg, bg: rowBg, bold: sel || s.tone === "error" }, r);
    }
    state.feedRows.push({ turnIndex: ti, y, x0: r.x, x1: r.x + r.columns - 1 });
  }
  if (visible.length > avail) {
    const more = visible.length - state.feedScroll - avail;
    if (more > 0) text(frame, r.x + r.columns - widthOf(`↓${more}`) - 2, r.y + r.rows - 1, `↓${more}`, { fg: pal.faint, bg }, r);
  }
}

function spanColor(span: Span, pal: VrelPalette): number {
  if (span.status === "error") return pal.hexCoral;
  if (span.status === "warn") return pal.hexAmber;
  if (span.kind === "llm") return pal.hexAccent;
  if (span.kind === "mcp") return pal.hexViolet;
  if (span.kind === "db") return pal.hexIndigo;
  if (span.kind === "cache") return pal.hexMint;
  return pal.hexMint;
}

/** `CONTEXT +15.4k  Read 12k · Bash 2k · prompt 1k`: the measured growth, then its estimated split, largest first. */
export function growthLineText(turn: Turn, width: number): { head: string; parts: string; note: string } {
  const blocks = turn.contextAdded ?? [];
  const growth = turn.growthTokens ?? blocks.reduce((n, b) => n + b.tokens, 0);
  const head = `CONTEXT +${fmtTokens(growth)}`;
  if (blocks.length === 0 || growth <= 0) return { head, parts: "nothing added since the previous request", note: "" };
  const lead = turn.contextChainStart ? "whole prompt: " : "";
  const room = width - widthOf(head) - 2;
  // The split inside the request is an estimate and is labelled so; fewer parts give way to the label.
  const parts = fitText([3, 2, 1].map((n) => `${lead}${growthSummary(blocks, n)}`), room - 6);
  const note = fitText(["split estimated", "est."], room - widthOf(parts) - 2);
  return { head, parts, note: widthOf(parts) <= room ? note : "" };
}

function drawGrowthLine(frame: Frame, r: Rect, turn: Turn, pal: VrelPalette): void {
  const bg = pal.surface;
  const line = growthLineText(turn, r.columns);
  let x = text(frame, r.x, r.y, line.head, { fg: pal.fgBright, bg, bold: true }, r);
  x = text(frame, x, r.y, `  ${truncate(line.parts, Math.max(1, r.x + r.columns - x - 2))}`, { fg: pal.muted, bg }, r);
  if (line.note && x + 2 + widthOf(line.note) <= r.x + r.columns) text(frame, r.x + r.columns - widthOf(line.note), r.y, line.note, { fg: pal.faint, bg }, r);
}

function drawHead(
  frame: Frame,
  r: Rect,
  layout: SessionLayout,
  turn: Turn,
  store: VrelStore,
  contextWindow: number,
  state: SessionViewState,
  pal: VrelPalette,
  unit: CostUnit = "tokens",
): void {
  const bg = pal.surface;
  state.actionHitBoxes = [];
  if (r.rows < 4 || r.columns < 30) return;
  const hasErr = turnHasError(turn);
  const isBust = turn.autopsy?.status === "bust";

  // Line 1: identity on the left, cache and context on the right.
  const c = turn.context;
  const totalIn = c.cachedTokens + c.uncachedInputTokens;
  const hit = totalIn > 0 ? Math.round((c.cachedTokens / totalIn) * 100) : 0;
  const ctxPct = contextWindow > 0 ? Math.round((totalIn / contextWindow) * 100) : 0;
  const ctxFg = ctxPct >= 85 ? pal.coral : ctxPct >= 75 ? pal.amber : pal.muted;
  const turnLabel = `TURN ${turn.index}`;
  const turnFg = hasErr ? pal.coral : isBust ? pal.amber : pal.fgBright;
  let x = r.x + 2;
  if (unit === "tokens") {
    // Priority when narrow: turn, duration, new, cached %, ctx; the model name gives way first.
    const end = r.x + r.columns - 2;
    const segs = [[` · ${fmtMs(turn.durationMs)}`], [` · ${fmtNewTokens(turn)} new`], [` · ${hit}% cached`, ` · ${hit}% hit`]];
    x = text(frame, x, r.y + 1, turnLabel, { fg: turnFg, bg, bold: true }, r);
    let allFit = true;
    for (const [i, options] of segs.entries()) {
      const sg = options.find((o) => x + widthOf(o) <= end);
      if (!sg) {
        allFit = false;
        break;
      }
      const fg = i === 1 ? (isBust ? pal.amber : pal.fg) : i === 2 ? (hit >= 75 ? pal.mint : pal.fg) : pal.fg;
      x = text(frame, x, r.y + 1, sg, { fg, bg, bold: i === 1 && isBust }, r);
    }
    if (allFit) {
      const fullRight = contextWindow > 0 ? `ctx ${fmtTokens(totalIn)}/${fmtTokens(contextWindow)} ${ctxPct}%` : `ctx ${fmtTokens(totalIn)}`;
      const shortRight = contextWindow > 0 ? `ctx ${ctxPct}%` : fullRight;
      const room = end - x;
      const right = room >= widthOf(fullRight) + 2 + 3 + Math.min(12, widthOf(turn.model))
        ? fullRight
        : room >= widthOf(shortRight) + 2 ? shortRight : "";
      const modelRoom = room - (right ? widthOf(right) + 2 : 0) - 3;
      if (modelRoom >= 6) text(frame, x, r.y + 1, ` · ${truncate(turn.model, modelRoom)}`, { fg: pal.muted, bg }, r);
      if (right) text(frame, end - widthOf(right), r.y + 1, right, { fg: ctxFg, bg }, r);
    }
  } else {
    const cost = isUnpriced(turn) ? "unpriced" : `$${turn.costUsd.toFixed(2)}`;
    const minLeft = widthOf(turnLabel) + widthOf(` · ${fmtMs(turn.durationMs)} · ${cost}`) + 2;
    const right = fitText(contextWindow > 0 ? [
      `${hit}% hit · ctx ${fmtTokens(totalIn)}/${fmtTokens(contextWindow)} ${ctxPct}%`,
      `${hit}% hit · ctx ${ctxPct}%`,
      `ctx ${ctxPct}%`,
    ] : [`${hit}% hit · ctx ${fmtTokens(totalIn)}`, `ctx ${fmtTokens(totalIn)}`], r.columns - 4 - minLeft);
    const leftW = Math.max(10, r.columns - widthOf(right) - 6);
    x = text(frame, x, r.y + 1, turnLabel, { fg: turnFg, bg, bold: true }, r);
    const fixed = ` · ${fmtMs(turn.durationMs)} · ${cost}`;
    const room = Math.max(4, leftW - (x - r.x - 2));
    x = text(frame, x, r.y + 1, truncate(fixed, room), { fg: pal.fg, bg }, r);
    const modelRoom = room - widthOf(fixed) - 3;
    if (modelRoom >= 4) text(frame, x, r.y + 1, ` · ${truncate(turn.model, modelRoom)}`, { fg: pal.muted, bg }, r);
    text(frame, r.x + r.columns - widthOf(right) - 2, r.y + 1, right, { fg: ctxFg, bg }, r);
  }

  let y = r.y + 2;
  const maxY = r.y + r.rows - 2;
  // How the prompt grew since the previous request: a different number from `new` above, which is uncached input.
  if (turn.contextAdded && y < maxY) {
    drawGrowthLine(frame, { x: r.x + 2, y, columns: r.columns - 4, rows: 1 }, turn, pal);
    y += 1;
  }

  // Compact span bars (never more than four rows).
  const total = Math.max(1, turn.durationMs, ...turn.spans.map((s) => s.startMs + s.durationMs));
  const labelW = Math.min(26, Math.max(14, Math.floor(r.columns * 0.28)));
  const durW = 8;
  const barX = r.x + 2 + labelW + 1;
  const barW = Math.max(6, r.columns - labelW - durW - 6);
  const surfHex = hexCss(pal.hexSurface);
  for (const span of layout.spans) {
    if (y >= maxY) break;
    const kind = span.kind === "llm" ? "LLM" : span.kind === "mcp" ? "MCP" : span.kind.toUpperCase();
    const fg = span.status === "error" ? pal.coral : span.status === "warn" ? pal.amber : pal.fg;
    let lx = text(frame, r.x + 2, y, `${kind.padEnd(5)}`, { fg: pal.faint, bg, bold: true }, r);
    text(frame, lx, y, truncate(span.kind === "llm" ? span.name : shortToolName(span.name), labelW - 5), { fg, bg, bold: span.status === "error" }, r);
    const start = (span.startMs / total) * barW;
    const end = Math.max(start + 0.25, ((span.startMs + span.durationMs) / total) * barW);
    const barRect = { x: barX, y, columns: barW, rows: 1 };
    // Dim track so short bars still read as a timeline; omit fake bars on zero-duration spans.
    text(frame, barX, y, "·".repeat(barW), { fg: pal.border, bg }, r);
    if (span.durationMs > 0 || span.status === "streaming") {
      if (span.kind === "llm" && span.ttftMs !== undefined && span.ttftMs > 0 && span.status !== "error") {
        const ttftEnd = Math.min(end, start + (span.ttftMs / total) * barW);
        drawPrecisionSpan(frame, barRect, start, ttftEnd, hexCss(pal.hexIndigo), surfHex);
        drawPrecisionSpan(frame, barRect, ttftEnd, end, hexCss(spanColor(span, pal)), surfHex);
      } else {
        drawPrecisionSpan(frame, barRect, start, end, hexCss(spanColor(span, pal)), surfHex);
      }
    }
    const d = span.status === "streaming" ? "running" : span.durationMs > 0 ? fmtMs(span.durationMs) : "—";
    lx = r.x + r.columns - widthOf(d) - 2;
    text(frame, lx, y, d, { fg: span.status === "error" ? pal.coral : pal.muted, bg }, r);
    y += 1;
  }
  if (layout.spans.length === 0 && y < maxY) {
    text(frame, r.x + 2, y, "No spans recorded for this turn.", { fg: pal.muted, bg }, r);
    y += 1;
  }
  if (layout.hiddenSpans > 0 && y < maxY) {
    text(frame, r.x + 2, y, `+${layout.hiddenSpans} more spans · all listed in Detail below`, { fg: pal.faint, bg }, r);
  }

  // Mode bar.
  const by = r.y + r.rows - 2;
  x = r.x + 2;
  const modes: Array<{ id: InspectorMode; label: string; warn?: boolean }> = [
    { id: "detail", label: "d Detail" },
    { id: "diff", label: isBust ? "p ⚡ Cache Diff" : "p Cache Diff", warn: isBust },
    { id: "wire", label: "m Raw" },
  ];
  for (const m of modes) {
    const active = state.mode === m.id;
    const label = ` ${m.label} `;
    const x0 = x;
    x = text(frame, x, by, label, active
      ? { fg: pal.bg, bg: m.warn ? pal.amber : pal.accent, bold: true }
      : { fg: m.warn ? pal.amber : pal.muted, bg: pal.surfaceAlt, bold: Boolean(m.warn) }, r);
    state.actionHitBoxes.push({ id: m.id, x0, x1: x - 1, y: by });
    x = text(frame, x, by, " ", { bg }, r);
  }
  const allActs: Array<{ id: InspectorAction; label: string }> = [
    { id: "copy", label: "[c] Handoff" },
    { id: "curl", label: "[y] cURL" },
    { id: "export", label: "[E] Export" },
  ];
  const availRight = r.x + r.columns - 2 - (x + 1);
  const acts: typeof allActs = [];
  let actsW = 0;
  for (const a of allActs) {
    const need = widthOf(a.label) + (acts.length > 0 ? 3 : 0);
    if (actsW + need > availRight) break;
    acts.push(a);
    actsW += need;
  }
  if (acts.length > 0) {
    let ax = r.x + r.columns - actsW - 2;
    for (const [i, a] of acts.entries()) {
      if (i > 0) ax = text(frame, ax, by, " · ", { fg: pal.faint, bg }, r);
      const x0 = ax;
      const disabled = a.id === "curl" && buildCurlForTurn(turn, store.proxyPort) === null;
      ax = text(frame, ax, by, a.label, { fg: disabled ? pal.faint : a.id === "copy" ? pal.accent : pal.muted, bg, bold: a.id === "copy" }, r);
      state.actionHitBoxes.push({ id: a.id, x0, x1: ax - 1, y: by });
    }
  }
}

function drawBody(frame: Frame, r: Rect, lines: BodyLine[], title: string, state: SessionViewState, pal: VrelPalette): void {
  const bg = pal.surface;
  if (r.rows < 3 || r.columns < 20) return;
  const innerX = r.x + 2;
  const innerW = r.columns - 4;
  const top = r.y + 1;
  const avail = Math.max(1, r.rows - 2);
  state.bodyPage = Math.max(1, avail - 2);
  state.bodyMaxScroll = Math.max(0, lines.length - avail);
  if (state.bodyScroll > state.bodyMaxScroll) state.bodyScroll = state.bodyMaxScroll;
  if (state.bodyScroll < 0) state.bodyScroll = 0;
  for (let row = 0; row < avail; row++) {
    const line = lines[state.bodyScroll + row];
    if (!line) break;
    const y = top + row;
    const lineBg = line.bg ?? bg;
    if (line.bg) text(frame, r.x + 1, y, " ".repeat(Math.max(1, r.columns - 2)), { bg: lineBg }, r);
    let x = innerX;
    for (const seg of line.segs) {
      if (x >= innerX + innerW) break;
      if (!seg.text) continue;
      x = text(frame, x, y, truncate(seg.text, innerX + innerW - x), { fg: seg.fg, bg: seg.bg ?? lineBg, bold: seg.bold }, { x: innerX, y, columns: innerW, rows: 1 });
    }
  }
  // Scroll position in the top-right corner of the body card.
  const scrollTag = state.bodyMaxScroll > 0
    ? `${title} · ${Math.min(lines.length, state.bodyScroll + avail)}/${lines.length} · j/k PgUp/PgDn`
    : title;
  text(frame, r.x + r.columns - widthOf(scrollTag) - 2, r.y, scrollTag, { fg: pal.faint, bg }, { x: r.x, y: r.y, columns: r.columns, rows: 1 });
}

export interface SessionDrawInput {
  store: VrelStore;
  selectedIndex: number;
  summaries: TurnSummary[];
  contextWindow: number;
  unit?: CostUnit;
}

export function drawSessionOverlay(frame: Frame, layout: SessionLayout, input: SessionDrawInput, state: SessionViewState, pal: VrelPalette): void {
  const { store, selectedIndex } = input;
  const unit = input.unit ?? "tokens";
  state.feedRect = layout.feed;
  state.inspectorRect = { x: layout.head.x, y: layout.head.y, columns: layout.head.columns, rows: layout.head.rows + layout.body.rows + 1 };
  drawFeed(frame, layout.feed, store, input.summaries, selectedIndex, state, pal, unit);
  const visible = visibleTurnIndexes(store, state.filter);
  const turn = visible.length > 0 ? store.turns[selectedIndex] : undefined;
  if (!turn) {
    state.actionHitBoxes = [];
    const bg = pal.surface;
    const msg = state.filter === "all"
      ? "No turns recorded yet."
      : `No ${state.filter === "err" ? "error" : state.filter === "bust" ? "cache-bust" : "slow"} turns in this session. Press [a] to view all turns.`;
    text(frame, layout.head.x + 2, layout.head.y + 1, truncate(msg, Math.max(10, layout.head.columns - 4)), { fg: pal.muted, bg }, layout.head);
    return;
  }
  drawHead(frame, layout.head, layout, turn, store, input.contextWindow, state, pal, unit);
  const key = `${turn.id}|${state.mode}|${state.focusedSpanIndex ?? ""}`;
  if (key !== state.bodyKey) {
    state.bodyKey = key;
    state.bodyScroll = 0;
  }
  const width = Math.max(10, layout.body.columns - 4);
  const prev = store.turns[selectedIndex - 1];
  const lines = state.mode === "diff"
    ? buildCacheDiff(store, selectedIndex, width, pal, unit)
    : state.mode === "wire"
      ? buildRawWire(turn, width, pal)
      : buildDetail(turn, prev, width, pal, state.focusedSpanIndex, unit);
  const title = state.mode === "diff" ? "CACHE DIFF" : state.mode === "wire" ? "RAW WIRE · redacted" : "DETAIL";
  drawBody(frame, layout.body, lines, title, state, pal);
}
