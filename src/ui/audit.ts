import { type Color, type Frame, type Rect, split, text, truncate, widthOf, wrap } from "tui";
import { contextItemTitle, contextShareName, EARLIER, type ContextItem, type ContextReport } from "../context.ts";
import { fmtMs, fmtTokens, type SessionEvent } from "../insight.ts";
import type { SessionAnalytics, SessionFinding } from "../stats.ts";
import type { VrelPalette } from "../theme.ts";
import type { ContextSource } from "../types.ts";
import { hexCss, type PixelSurface } from "./surface.ts";
import { fitText, fmtTokShort, type CostUnit } from "./units.ts";

export type EventFilter = "all" | "err" | "bust" | "tools";

export interface AuditState {
  filter: EventFilter;
  query: string;
  typingQuery: boolean;
  selectedIndex: number;
  selectedId: string;
  scrollOffset: number;
  pageRows: number;
  eventRows: Array<{ index: number; id: string; y: number; x0: number; x1: number }>;
  filterHitBoxes: Array<{ filter: EventFilter; x0: number; x1: number; y: number }>;
  findingHitBoxes: Array<{ finding: SessionFinding; x0: number; x1: number; y0: number; y1: number }>;
  streamRect: Rect;
  /** The HEAVIEST list has the arrow keys and Enter ([h] toggles). */
  heavyFocus: boolean;
  heavySelected: number;
  heavyRows: Array<{ index: number; y: number; x0: number; x1: number }>;
}

/** How a context item's turn number maps onto the loaded turns, for display and for jumping to Session. */
export interface ContextTurnView {
  /** Whole-session turn number minus the Session tab's number for the same turn (non-zero only for a window read from the end of a large file). */
  offset: number;
  /** The Session tab's number of the first loaded turn. */
  firstTurn: number;
  /** The loaded turns start in the middle of a large transcript, so their numbers are not whole-session numbers. */
  windowed: boolean;
}

export function createAuditState(): AuditState {
  return {
    filter: "all",
    query: "",
    typingQuery: false,
    selectedIndex: 0,
    selectedId: "",
    scrollOffset: 0,
    pageRows: 10,
    eventRows: [],
    filterHitBoxes: [],
    findingHitBoxes: [],
    streamRect: { x: 0, y: 0, columns: 0, rows: 0 },
    heavyFocus: false,
    heavySelected: 0,
    heavyRows: [],
  };
}

function matchesFilter(e: SessionEvent, filter: EventFilter): boolean {
  if (filter === "err") return e.level === "error";
  if (filter === "bust") return e.kind === "bust";
  if (filter === "tools") return e.kind === "tool" || (e.kind === "error" && e.spanIndex >= 0);
  return true;
}

/** Events in display order (newest first), after the filter pill and search query. */
export function visibleEvents(events: SessionEvent[], state: AuditState): SessionEvent[] {
  const q = state.query.trim().toLowerCase();
  const out: SessionEvent[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (!matchesFilter(e, state.filter)) continue;
    if (q && !e.text.toLowerCase().includes(q) && !e.label.toLowerCase().includes(q) && `t${e.turnNumber}` !== q) continue;
    out.push(e);
  }
  return out;
}

export function syncAuditSelection(state: AuditState, list: SessionEvent[]): void {
  if (list.length === 0) {
    state.selectedIndex = 0;
    state.selectedId = "";
    return;
  }
  if (state.selectedId) {
    const pinned = list.findIndex((e) => e.id === state.selectedId);
    if (pinned >= 0) {
      state.selectedIndex = pinned;
      return;
    }
  }
  state.selectedIndex = Math.max(0, Math.min(list.length - 1, state.selectedIndex));
  state.selectedId = list[state.selectedIndex]!.id;
}

export interface AuditLayout {
  kpiSavings: Rect;
  kpiWindow: Rect;
  kpiGrowth: Rect;
  diagnosis: Rect;
  context: Rect;
  stream: Rect;
}

/** Context sources grouped as `vrel doctor` groups them, with one categorical colour each (VrelPalette.hexContext). */
/** `short` is used where the title does not fit, and `terse` where even that does not. */
export const CONTEXT_GROUPS: Array<{ title: string; short: string; terse?: string; sources: ContextSource[] }> = [
  { title: "Tool output", short: "tool output", terse: "output", sources: ["toolResult"] },
  { title: "Tool calls", short: "tool calls", terse: "calls", sources: ["toolCall"] },
  { title: "System + tools", short: "system", sources: ["system", "toolDefs", "startup"] },
  { title: "Injected", short: "injected", sources: ["memory", "injected"] },
  { title: "Thinking", short: "thinking", sources: ["thinking"] },
  { title: "Prompts + replies", short: "messages", sources: ["prompt", "reply", "image"] },
  { title: "Compaction", short: "compact", sources: ["compaction"] },
  { title: "Not attributed", short: "other", sources: ["other"] },
];
const EARLIER_GROUP: { title: string; short: string; terse?: string } = { title: "Earlier turns", short: "earlier" };

export interface ContextSlice {
  /** Index into CONTEXT_GROUPS, which is also the colour index. */
  group: number;
  title: string;
  short: string;
  terse: string;
  tokens: number;
}

/** The latest request's composition by group, largest first; turns before a partial load are their own slice. */
export function contextSlices(report: ContextReport): ContextSlice[] {
  const sums = new Array<number>(CONTEXT_GROUPS.length + 1).fill(0);
  for (const share of report.composition) {
    if (share.source === "other" && share.name === EARLIER) {
      sums[CONTEXT_GROUPS.length] += share.tokens;
      continue;
    }
    const g = CONTEXT_GROUPS.findIndex((group) => group.sources.includes(share.source));
    sums[g >= 0 ? g : CONTEXT_GROUPS.length - 1] += share.tokens;
  }
  const out: ContextSlice[] = [];
  for (let g = 0; g <= CONTEXT_GROUPS.length; g++) {
    if (sums[g]! <= 0) continue;
    const meta = g < CONTEXT_GROUPS.length ? CONTEXT_GROUPS[g]! : EARLIER_GROUP;
    out.push({ group: Math.min(g, CONTEXT_GROUPS.length - 1), title: meta.title, short: meta.short, terse: meta.terse ?? meta.short, tokens: sums[g]! });
  }
  return out.sort((x, y) => y.tokens - x.tokens || x.group - y.group);
}

function sliceTotal(slices: ContextSlice[]): number {
  return slices.reduce((n, sl) => n + sl.tokens, 0);
}

function fmtUsdDigits(usd: number): string {
  const abs = Math.abs(usd);
  if (abs >= 100) return `${Math.round(abs)}`;
  if (abs >= 10) return abs.toFixed(1);
  return abs.toFixed(2);
}

function findingRows(count: number): number {
  return 3 + count * 4;
}

export function computeAuditLayout(rect: Rect, a: SessionAnalytics): AuditLayout {
  const empty: Rect = { x: rect.x, y: rect.y, columns: 0, rows: 0 };
  const showKpis = rect.rows >= 18 && rect.columns >= 66;
  const [topRow, bottomRow] = showKpis ? split(rect, "rows", [7, -1], 1) : [undefined, rect];
  const [kpiSavings, kpiWindow, kpiGrowth] = topRow
    ? split(topRow, "columns", [-10, -10, -12], 1)
    : [empty, empty, empty];
  const [leftCol, stream] = split(bottomRow!, "columns", [-10, -11], 1);
  // Below this the findings need the whole column; `vrel inspect` still has the breakdown.
  const showContext = leftCol!.rows >= 17;
  // Header, bar, two legend rows, HEAVIEST and two items at least; the rest goes to findings first, then more items.
  const minContext = showContext ? (leftCol!.rows < 22 ? 8 : Math.max(9, Math.floor(leftCol!.rows * 0.36))) : 0;
  const wanted = findingRows(Math.min(a.findings.length, 6)) + 1;
  const diagRows = showContext ? Math.max(5, Math.min(wanted, leftCol!.rows - minContext - 1)) : leftCol!.rows;
  const [diagnosis, context] = showContext ? split(leftCol!, "rows", [diagRows, -1], 1) : [leftCol!, empty];
  return { kpiSavings: kpiSavings!, kpiWindow: kpiWindow!, kpiGrowth: kpiGrowth!, diagnosis: diagnosis!, context: context!, stream: stream! };
}

/** True when no turn in the session has a known price, so dollar figures would all read $0.00. */
function allUnpriced(a: SessionAnalytics): boolean {
  return a.totalTurns > 0 && a.unpricedTurns >= a.totalTurns;
}

export function paintAuditSurface(surface: PixelSurface, layout: AuditLayout, a: SessionAnalytics, pal: VrelPalette, unit: CostUnit = "tokens"): void {
  if (layout.kpiSavings.rows >= 5 && layout.kpiSavings.columns >= 14) {
    const k1 = layout.kpiSavings;
    if (unit === "tokens") {
      surface.card(k1, pal.hexSurface, pal.hexBg);
      if (pal.name === "obsidian") surface.glow(k1.x + 12, k1.y * 2 + 6, 20, 7, pal.hexMint, 0.18, k1);
      surface.digits(k1.x + 2, k1.y * 2 + 4, String(Math.round(a.avgCacheHitRatio * 100)), pal.hexMint);
      surface.bar(k1.x + 2, (k1.y + k1.rows) * 2 - 3, Math.max(6, k1.columns - 4), a.avgCacheHitRatio, pal.hexMint, pal.hexTrack);
    } else {
      const hasSavings = a.cacheSavedUsd >= 0;
      const saveAccent = hasSavings ? pal.hexMint : pal.hexCoral;
      surface.card(k1, pal.hexSurface, pal.hexBg, !hasSavings ? pal.hexCoral : undefined);
      if (pal.name === "obsidian") surface.glow(k1.x + 12, k1.y * 2 + 6, 20, 7, saveAccent, 0.18, k1);
      if (!allUnpriced(a)) surface.digits(k1.x + 4, k1.y * 2 + 4, fmtUsdDigits(a.cacheSavedUsd), saveAccent);
      surface.bar(k1.x + 2, (k1.y + k1.rows) * 2 - 3, Math.max(6, k1.columns - 4), a.avgCacheHitRatio, saveAccent, pal.hexTrack);
    }

    const fillPct = Math.round(a.contextFillRatio * 100);
    const fillColor = fillPct >= 85 ? pal.hexCoral : fillPct >= 75 ? pal.hexAmber : pal.hexAccent;
    const k2 = layout.kpiWindow;
    surface.card(k2, pal.hexSurface, pal.hexBg, fillPct >= 85 ? pal.hexCoral : undefined);
    if (pal.name === "obsidian") surface.glow(k2.x + 10, k2.y * 2 + 6, 18, 7, fillColor, 0.16, k2);
    // With no known window (the transcript named no model) there is no fill to show, only the active tokens.
    if (a.contextWindow > 0) surface.digits(k2.x + 2, k2.y * 2 + 4, String(fillPct), fillColor);
    const barW = Math.max(6, k2.columns - 4);
    const slices = a.context ? contextSlices(a.context) : [];
    const sliced = sliceTotal(slices);
    if (sliced > 0 && a.contextWindow > 0) {
      // The fill split by source, in the panel's colours; the bar's length is still the measured fill.
      const fill = Math.min(1, a.contextFillRatio);
      surface.stack(k2.x + 2, (k2.y + k2.rows) * 2 - 3, barW, 1, slices.map((sl) => ({ share: (sl.tokens / sliced) * fill, color: pal.hexContext[sl.group]! })), pal.hexTrack);
    } else {
      surface.bar(k2.x + 2, (k2.y + k2.rows) * 2 - 3, barW, a.contextFillRatio, fillColor, pal.hexTrack);
    }

    const k3 = layout.kpiGrowth;
    surface.card(k3, pal.hexSurface, pal.hexBg);
    const maxCtx = Math.max(10_000, a.peakContextTokens);
    if (a.contextSeries.length >= 1) {
      const total = a.contextSeries.length === 1 ? [a.contextSeries[0]!, a.contextSeries[0]!] : a.contextSeries;
      const cached = a.cachedSeries.length === 1 ? [a.cachedSeries[0]!, a.cachedSeries[0]!] : a.cachedSeries;
      const cx = k3.x + 2;
      const cw = Math.max(8, k3.columns - 4);
      const cy = k3.y * 2 + 4;
      const ch = Math.max(4, k3.rows * 2 - 6);
      surface.areaCurve(cx, cy, cw, ch, total, maxCtx, pal.hexCoral, 0.45);
      surface.areaCurve(cx, cy, cw, ch, cached, maxCtx, pal.hexMint, 0.62);
    }
  }

  const diagAccent = a.errorCount > 0 ? pal.hexCoral : a.bustCount > 0 || a.contextFillRatio >= 0.75 ? pal.hexAmber : pal.hexMint;
  surface.card(layout.diagnosis, pal.hexSurface, pal.hexBg, diagAccent);
  if (pal.name === "obsidian") surface.glow(layout.diagnosis.x + 14, layout.diagnosis.y * 2 + 3, 24, 6, diagAccent, 0.12, layout.diagnosis);

  const cr = layout.context;
  if (cr.rows >= 4 && cr.columns >= 14) {
    surface.card(cr, pal.hexSurface, pal.hexBg);
    const slices = a.context ? contextSlices(a.context) : [];
    if (cr.rows >= 5 && slices.length > 0) {
      surface.ribbon(cr.x + 2, (cr.y + 2) * 2, Math.max(8, cr.columns - 4), 2, slices.map((sl) => ({ value: sl.tokens, color: pal.hexContext[sl.group]! })), pal.hexTrack);
    }
  }
  surface.card(layout.stream, pal.hexSurface, pal.hexBg);
}

function drawKpis(frame: Frame, layout: AuditLayout, a: SessionAnalytics, pal: VrelPalette, unit: CostUnit): void {
  if (layout.kpiSavings.rows < 5 || layout.kpiSavings.columns < 14) return;
  const bg = pal.surface;
  if (unit === "tokens") {
    const r = layout.kpiSavings;
    const badge = `${fmtTokShort(a.totalInputTokens + a.totalOutputTokens)} tok`;
    const badgeW = widthOf(badge);
    text(frame, r.x + 2, r.y + 1, truncate("CACHE HIT", Math.max(4, r.columns - badgeW - 5)), { fg: pal.muted, bg, bold: true }, r);
    text(frame, r.x + r.columns - badgeW - 2, r.y + 1, badge, { fg: pal.fg, bg, bold: true }, r);
    const pct = String(Math.round(a.avgCacheHitRatio * 100));
    const unitX = r.x + 2 + pct.length * 4;
    text(frame, unitX, r.y + 3, "%", { fg: pal.mint, bg, bold: true }, r);
    const infoX = unitX + 3;
    const infoW = r.x + r.columns - infoX - 2;
    if (infoW >= 4) {
      const cached = fmtTokShort(a.totalCachedTokens);
      const wasted = fmtTokShort(a.wastedTokens);
      text(frame, infoX, r.y + 2, truncate(fitText([`${cached} cached`, cached], infoW), infoW), { fg: pal.mint, bg }, r);
      const resent = fitText([`${wasted} re-sent by busts`, `${wasted} re-sent`, `⚡ ${wasted}`], infoW);
      text(frame, infoX, r.y + 3, truncate(resent, infoW), { fg: a.wastedTokens > 0 ? pal.coral : pal.muted, bg, bold: a.wastedTokens > 0 }, r);
    }
  } else {
    const r = layout.kpiSavings;
    const badge = `${(a.avgCacheHitRatio * 100).toFixed(0)}% avg hit`;
    const badgeW = widthOf(badge);
    const titleRoom = r.columns - badgeW - 5;
    const title = titleRoom >= 15 ? "NET CACHE SAVED" : titleRoom >= 9 ? "NET SAVED" : "SAVED";
    text(frame, r.x + 2, r.y + 1, truncate(title, Math.max(4, titleRoom)), { fg: pal.muted, bg, bold: true }, r);
    text(frame, r.x + r.columns - badgeW - 2, r.y + 1, badge, { fg: pal.mint, bg, bold: true }, r);
    const big = fmtUsdDigits(a.cacheSavedUsd);
    if (allUnpriced(a)) {
      const w = r.columns - 4;
      text(frame, r.x + 2, r.y + 2, truncate("unpriced", w), { fg: pal.amber, bg, bold: true }, r);
      text(frame, r.x + 2, r.y + 3, truncate(`No price list for ${a.totalTurns} turns, so no dollar figures`, w), { fg: pal.muted, bg }, r);
    } else {
    text(frame, r.x + (a.cacheSavedUsd < 0 ? 1 : 2), r.y + 2, a.cacheSavedUsd < 0 ? "-$" : "$", { fg: a.cacheSavedUsd >= 0 ? pal.mint : pal.coral, bg, bold: true }, r);
    const infoX = r.x + 4 + big.replace(/\./g, "").length * 4 + (big.includes(".") ? 2 : 0) + 2;
    if (infoX < r.x + r.columns - 8) {
      const infoW = r.x + r.columns - infoX - 2;
      const unpriced = a.unpricedTurns > 0 ? ` +${a.unpricedTurns} unpr.` : "";
      const fullCost = `$${a.totalCostUsd.toFixed(2)} est. API${unpriced}`;
      const shortCost = `$${a.totalCostUsd.toFixed(2)} est.${unpriced}`;
      const costLine = widthOf(fullCost) <= infoW ? fullCost : widthOf(shortCost) <= infoW ? shortCost : `$${a.totalCostUsd.toFixed(2)}`;
      text(frame, infoX, r.y + 2, truncate(costLine, infoW), { fg: pal.fg, bg }, r);
      text(frame, infoX, r.y + 3, truncate(`vs $${a.uncachedEquivalentUsd.toFixed(2)} uncached`, infoW), { fg: pal.muted, bg }, r);
    }
    }
  }
  {
    const r = layout.kpiWindow;
    const fillPct = Math.round(a.contextFillRatio * 100);
    const statusFg = fillPct >= 85 ? pal.coral : fillPct >= 75 ? pal.amber : pal.accent;
    const tag = a.contextWindow > 0 ? `${fmtTokens(a.contextWindow)} max` : "size unknown";
    const tagW = widthOf(tag);
    const titleRoom = r.columns - tagW - 5;
    const title = titleRoom >= 14 ? "CONTEXT WINDOW" : "CONTEXT";
    text(frame, r.x + 2, r.y + 1, truncate(title, Math.max(4, titleRoom)), { fg: pal.muted, bg, bold: true }, r);
    text(frame, r.x + r.columns - tagW - 2, r.y + 1, tag, { fg: pal.muted, bg }, r);
    const unitX = r.x + 2 + String(fillPct).length * 4;
    if (a.contextWindow > 0) text(frame, unitX, r.y + 3, "%", { fg: statusFg, bg, bold: true }, r);
    const infoX = Math.max(unitX + 3, r.x + 15);
    if (infoX < r.x + r.columns - 8) {
      text(frame, infoX, r.y + 2, truncate(`${fmtTokens(a.latestContextTokens)} active`, r.x + r.columns - infoX - 2), { fg: pal.fg, bg }, r);
      if (a.contextWindow > 0) {
        const head = Math.max(0, a.contextWindow - a.latestContextTokens);
        text(frame, infoX, r.y + 3, truncate(`${fmtTokens(head)} headroom`, r.x + r.columns - infoX - 2), { fg: fillPct >= 85 ? pal.coral : pal.muted, bg }, r);
      }
    }
  }
  {
    const r = layout.kpiGrowth;
    const pct = a.contextWindow > 0 ? Math.round((a.peakContextTokens / a.contextWindow) * 100) : 0;
    const title = a.contextWindow > 0
      ? `CONTEXT GROWTH  ${fmtTokens(a.peakContextTokens)}/${fmtTokens(a.contextWindow)} (${pct}%)`
      : `CONTEXT GROWTH  ${fmtTokens(a.peakContextTokens)} peak`;
    text(frame, r.x + 2, r.y + 1, truncate(title, r.columns - 4), { fg: pal.muted, bg, bold: true }, r);
    const legendW = widthOf("■ cached  ■ uncached");
    const lx = r.x + r.columns - legendW - 2;
    if (lx > r.x + widthOf(title) + 3) {
      let cx = text(frame, lx, r.y + 1, "■ ", { fg: pal.mint, bg }, r);
      cx = text(frame, cx, r.y + 1, "cached  ", { fg: pal.muted, bg }, r);
      cx = text(frame, cx, r.y + 1, "■ ", { fg: pal.coral, bg }, r);
      text(frame, cx, r.y + 1, "uncached", { fg: pal.muted, bg }, r);
    }
  }
}

function drawDiagnosis(frame: Frame, r: Rect, a: SessionAnalytics, state: AuditState, pal: VrelPalette): void {
  const bg = pal.surface;
  state.findingHitBoxes = [];
  const innerW = Math.max(12, r.columns - 4);
  const limit = r.y + r.rows - 1;
  const findings = a.findings;
  // Lines of a wrapped paragraph, at most `max`; the last kept line ends in … when text was left out.
  const wrapped = (raw: string, width: number, max: number): string[] => {
    const all = wrap(raw.replace(/\s+/g, " ").trim(), Math.max(4, width));
    if (all.length <= max) return all;
    const kept = all.slice(0, max);
    kept[max - 1] = truncate(`${kept[max - 1]!} ${all[max]!}`, width);
    return kept;
  };
  type Block = { f: SessionFinding; detail: string[]; action: string[] };
  const layoutAs = (detailLines: number, actionLines: number): Block[] => findings.map((f) => ({
    f,
    detail: detailLines > 0 && f.detail ? wrapped(f.detail, innerW - 2, detailLines) : [],
    action: f.action ? wrapped(f.action, innerW - 4, actionLines) : [],
  }));
  const rowsOf = (list: Block[]): number => list.reduce((n, b) => n + 1 + b.detail.length + b.action.length, 0);
  const avail = Math.max(1, limit - (r.y + 3));
  const fitCount = (list: Block[]): number => {
    let n = 0;
    for (let used = 0; n < list.length; n++) {
      const need = rowsOf([list[n]!]);
      if (used + need > avail) break;
      used += need;
    }
    return n;
  };
  // Fullest form that shows every finding: two detail lines, then one, then none, with the fix whole (up to five
  // lines). When even that hides a finding, a fix may end in … if cutting it gets another finding onto the panel.
  const forms: Array<[number, number]> = [[2, 5], [1, 5], [0, 5], [2, 3], [1, 3], [0, 4], [0, 3]];
  let blocks = layoutAs(2, 5);
  let shown = fitCount(blocks);
  for (const [detailLines, actionLines] of forms) {
    if (shown >= findings.length) break;
    const candidate = layoutAs(detailLines, actionLines);
    const n = fitCount(candidate);
    if (n > shown) {
      blocks = candidate;
      shown = n;
    }
  }

  const count = shown < findings.length ? `${shown} of ${findings.length}` : "";
  const headings = count ? [`DIAGNOSIS & WHAT TO DO · ${count}`, `DIAGNOSIS · ${count}`, "DIAGNOSIS"] : ["DIAGNOSIS & WHAT TO DO", "DIAGNOSIS"];
  const keys: string[] = [];
  if (a.errorCount > 0) keys.push("[x] error");
  if (a.bustCount > 0) keys.push("[b] bust");
  keys.push("[c] handoff");
  const fullQk = keys.join(" · ");
  const shortQk = [a.errorCount > 0 ? "[x]" : "", a.bustCount > 0 ? "[b]" : "", "[c]"].filter(Boolean).join(" ");
  const qk = r.columns - widthOf(fullQk) - 4 > widthOf(headings[0]!) + 2
    ? fullQk
    : r.columns - widthOf(shortQk) - 4 > widthOf(headings[headings.length - 1]!) + 2
      ? shortQk
      : "";
  const headMax = qk ? Math.max(8, r.columns - widthOf(qk) - 6) : Math.max(8, r.columns - 4);
  text(frame, r.x + 2, r.y + 1, truncate(fitText(headings, headMax), headMax), { fg: pal.fgBright, bg, bold: true }, r);
  if (qk) text(frame, r.x + r.columns - widthOf(qk) - 2, r.y + 1, qk, { fg: pal.accent, bg, bold: true }, r);
  text(frame, r.x + 2, r.y + 2, "─".repeat(Math.max(1, r.columns - 4)), { fg: pal.border, bg }, r);

  let y = r.y + 3;
  for (const block of blocks.slice(0, shown)) {
    const f = block.f;
    const icon = f.severity === "error" ? "✕ " : f.severity === "warn" ? "⚡ " : "✓ ";
    const fg = f.severity === "error" ? pal.coral : f.severity === "warn" ? pal.amber : pal.mint;
    const y0 = y;
    text(frame, r.x + 2, y, truncate(`${icon}${f.title}`, innerW), { fg, bg, bold: true }, r);
    y += 1;
    for (const line of block.detail) {
      text(frame, r.x + 4, y, line, { fg: pal.fg, bg }, r);
      y += 1;
    }
    const actionFg = f.shortcut === "x" ? pal.coral : f.shortcut === "b" ? pal.amber : pal.accent;
    for (const [j, line] of block.action.entries()) {
      text(frame, r.x + 4, y, `${j === 0 ? "→ " : "  "}${line}`, { fg: actionFg, bg }, r);
      y += 1;
    }
    state.findingHitBoxes.push({ finding: f, x0: r.x + 1, x1: r.x + r.columns - 2, y0, y1: y - 1 });
  }
}

/** `T12`, or where the item entered before the loaded turns of a windowed load, `early`. */
export function contextItemTurn(item: ContextItem, view: ContextTurnView): { label: string; loaded: boolean } {
  const n = item.turn - view.offset;
  if (n >= view.firstTurn) return { label: `T${n}`, loaded: true };
  return { label: view.windowed ? "early" : `T${item.turn}`, loaded: false };
}

function drawContext(frame: Frame, r: Rect, a: SessionAnalytics, state: AuditState, view: ContextTurnView, pal: VrelPalette, unit: CostUnit): void {
  state.heavyRows = [];
  if (r.rows < 4 || r.columns < 14) return;
  const bg = pal.surface;
  const report = a.context;
  const heading = "WHERE THE CONTEXT WENT";
  const right = r.x + r.columns - 2;
  const items = report?.heaviest ?? [];
  const keyHint = items.length > 0 ? (state.heavyFocus ? "[h] events" : "[h] select") : "";
  const tag = report ? `${fmtTokens(report.windowTokens)} now · split est.` : "";
  const tags = [[tag, keyHint].filter(Boolean).join(" · "), tag, report ? `${fmtTokens(report.windowTokens)} now · est.` : "", "est.", ""];
  const tagShown = fitText(tags, r.columns - widthOf(heading) - 6);
  text(frame, r.x + 2, r.y + 1, truncate(heading, Math.max(6, r.columns - 4 - (tagShown ? widthOf(tagShown) + 2 : 0))), { fg: pal.fgBright, bg, bold: true }, r);
  if (tagShown) text(frame, right - widthOf(tagShown), r.y + 1, tagShown, { fg: pal.muted, bg }, r);
  const bottom = r.y + r.rows - 1;
  if (!report) {
    const msg = a.totalTurns > 0 ? "This session's transcript records no token usage to break down." : "No turns yet.";
    for (const [i, line] of wrap(msg, r.columns - 4).slice(0, Math.max(0, bottom - r.y - 2)).entries()) {
      text(frame, r.x + 2, r.y + 2 + i, line, { fg: pal.muted, bg }, r);
    }
    return;
  }

  // Legend under the bar (row 2 is the pixel ribbon): every slice with its share of the window and its tokens.
  const slices = contextSlices(report);
  const total = Math.max(1, sliceTotal(slices));
  const maxLegendRows = r.rows >= 9 ? 2 : 1;
  const legendW = r.columns - 4;
  const entry = (sl: ContextSlice, form: number): string => {
    const pct = `${Math.round((sl.tokens / total) * 100)}%`;
    if (form === 0) return `${sl.title} ${pct} ${fmtTokens(sl.tokens)}`;
    if (form === 1) return `${sl.short} ${pct} ${fmtTokens(sl.tokens)}`;
    if (form === 2) return `${sl.title} ${pct}`;
    if (form === 3) return `${sl.short} ${pct}`;
    return `${sl.terse} ${pct}`;
  };
  const pack = (list: ContextSlice[], form: number, reserve = 0): Array<Array<{ slice: ContextSlice; label: string }>> | undefined => {
    const rows: Array<Array<{ slice: ContextSlice; label: string }>> = [[]];
    let used = 0;
    for (const sl of list) {
      const label = entry(sl, form);
      const w = 2 + widthOf(label);
      const gap = rows[rows.length - 1]!.length > 0 ? 2 : 0;
      // The last row leaves room for the "+N more" note when slices are being left out.
      if (used + gap + w > legendW - (rows.length >= maxLegendRows ? reserve : 0)) {
        if (rows.length >= maxLegendRows) return undefined;
        rows.push([]);
        used = 0;
      } else {
        used += gap;
      }
      rows[rows.length - 1]!.push({ slice: sl, label });
      used += w;
    }
    return rows;
  };
  let legend = pack(slices, 0) ?? pack(slices, 1) ?? pack(slices, 2) ?? pack(slices, 3) ?? pack(slices, 4);
  // Even the short names overflow: keep the largest slices that fit, and say how many were left out.
  let dropped = 0;
  for (let n = slices.length - 1; !legend && n > 0; n--) {
    dropped = slices.length - n;
    legend = pack(slices.slice(0, n), 4, widthOf(`  +${dropped} more`));
  }
  let y = r.y + 3;
  for (const row of legend ?? []) {
    if (y >= bottom) break;
    let lx = r.x + 2;
    for (const { slice, label } of row) {
      if (lx > r.x + 2) lx = text(frame, lx, y, "  ", { bg }, r);
      lx = text(frame, lx, y, "■ ", { fg: hexCss(pal.hexContext[slice.group]!), bg }, r);
      lx = text(frame, lx, y, label, { fg: pal.muted, bg }, r);
    }
    if (dropped > 0 && row === legend![legend!.length - 1]) {
      const rest = `  +${dropped} more`;
      if (lx + widthOf(rest) <= right) text(frame, lx, y, rest, { fg: pal.faint, bg }, r);
    }
    y += 1;
  }

  // HEAVIEST: blocks that entered after start-up, by size times the requests that carried them.
  const noteRows = report.earlierTokens !== undefined ? 1 : 0;
  const modelRow = a.modelBreakdown.length > 0 ? 1 : 0;
  if (y + 1 < bottom && items.length > 0) {
    if (bottom - y >= 6 + noteRows) y += 1;
    text(frame, r.x + 2, y, "HEAVIEST", { fg: pal.muted, bg, bold: true }, r);
    const colHint = fitText(["size × requests carrying it = total", "size × requests = total", ""], r.columns - 14);
    if (colHint) text(frame, right - widthOf(colHint), y, colHint, { fg: pal.faint, bg }, r);
    y += 1;
    const room = Math.max(1, bottom - y - noteRows - (bottom - y - noteRows > 3 ? modelRow : 0));
    if (state.heavySelected >= items.length) state.heavySelected = items.length - 1;
    const shown = items.slice(0, room);
    const turnW = Math.max(4, ...shown.map((it) => widthOf(contextItemTurn(it, view).label))) + 1;
    const nameW = Math.min(16, Math.max(6, Math.floor((r.columns - 4) * 0.27)));
    for (const [i, item] of shown.entries()) {
      const sel = state.heavyFocus && i === state.heavySelected;
      const rowBg = sel ? pal.accentBg : bg;
      if (sel) {
        text(frame, r.x + 1, y, " ".repeat(Math.max(1, r.columns - 2)), { bg: rowBg }, r);
        text(frame, r.x + 1, y, "▌", { fg: pal.accent, bg: rowBg, bold: true }, r);
      }
      const turn = contextItemTurn(item, view);
      const name = fitText([contextItemTitle(item.source, item.name), contextShareName(item.source, item.name)], nameW);
      const g = CONTEXT_GROUPS.findIndex((group) => group.sources.includes(item.source));
      let cx = r.x + 2;
      cx = text(frame, cx, y, turn.label.padEnd(turnW), { fg: turn.loaded ? (sel ? pal.fgBright : pal.fg) : pal.faint, bg: rowBg, bold: sel }, r);
      cx = text(frame, cx, y, "■ ", { fg: hexCss(pal.hexContext[g >= 0 ? g : CONTEXT_GROUPS.length - 1]!), bg: rowBg }, r);
      cx = text(frame, cx, y, truncate(name, nameW).padEnd(nameW + 1), { fg: sel ? pal.fgBright : pal.fg, bg: rowBg, bold: sel }, r);
      const size = fmtTokens(item.tokens).padStart(5);
      const carry = fmtTokens(item.carryTokens).padStart(6);
      const reqs = String(item.requests);
      const left = right - cx;
      const variants = [`${size} ×${reqs.padStart(4)} = ${carry}`, `${size} ×${reqs.padStart(3)} ${carry}`, `${size} ${carry}`];
      const nums = variants.find((v) => widthOf(v) <= left) ?? "";
      cx = text(frame, cx, y, nums, { fg: sel ? pal.fgBright : pal.muted, bg: rowBg }, r);
      if (item.label && right - cx >= 10) text(frame, cx + 2, y, truncate(item.label, right - cx - 2), { fg: sel ? pal.fgBright : pal.faint, bg: rowBg }, r);
      state.heavyRows.push({ index: i, y, x0: r.x, x1: r.x + r.columns - 1 });
      y += 1;
    }
  } else if (y < bottom && items.length === 0) {
    text(frame, r.x + 2, y, truncate("No single item above 2k tokens entered after start-up.", r.columns - 4), { fg: pal.faint, bg }, r);
    y += 1;
  }

  if (report.earlierTokens !== undefined && y < bottom) {
    const earlier = fmtTokens(report.earlierTokens);
    const before = view.windowed ? "before this window" : `before T${view.firstTurn}`;
    const note = fitText([
      `Turns ${before} (${earlier}) are not itemised here; vrel inspect has the whole session`,
      `Turns ${before} (${earlier}) not itemised; vrel inspect has them`,
      `Turns ${before} not itemised; vrel inspect has them`,
      `${earlier} from earlier turns not itemised`,
    ], r.columns - 4);
    text(frame, r.x + 2, y, truncate(note, r.columns - 4), { fg: pal.faint, bg }, r);
    y += 1;
  }

  // One BY MODEL line when there is room.
  if (y < bottom && a.modelBreakdown.length > 0) {
    const modelTok = (m: SessionAnalytics["modelBreakdown"][number]): number => m.inputTokens + m.outputTokens;
    const models = [...a.modelBreakdown].sort((m1, m2) => modelTok(m2) - modelTok(m1) || m2.turns - m1.turns);
    const m = models[0]!;
    const amount = unit === "tokens" ? `${fmtTokShort(modelTok(m))} tok` : m.unpriced ? "unpriced" : `$${m.costUsd.toFixed(2)}`;
    const more = models.length > 1 ? ` · +${models.length - 1} more` : "";
    const statsText = fitText([`${m.turns}t · ${(m.hitRatio * 100).toFixed(0)}% hit · ${amount}${more}`, `${m.turns}t · ${amount}${more}`, amount], r.columns - 24);
    let mx = text(frame, r.x + 2, y, "BY MODEL ", { fg: pal.muted, bg, bold: true }, r);
    mx = text(frame, mx, y, truncate(m.model, Math.max(4, right - mx - widthOf(statsText) - 2)), { fg: pal.fgBright, bg }, r);
    text(frame, right - widthOf(statsText), y, statsText, { fg: m.unpriced && unit === "usd" ? pal.amber : pal.muted, bg }, r);
  }
}

function drawStream(frame: Frame, r: Rect, events: SessionEvent[], state: AuditState, pal: VrelPalette, unit: CostUnit): void {
  const bg = pal.surface;
  state.eventRows = [];
  state.filterHitBoxes = [];
  state.streamRect = r;
  if (r.rows < 4 || r.columns < 20) return;
  const list = visibleEvents(events, state);
  syncAuditSelection(state, list);

  let x = text(frame, r.x + 2, r.y + 1, "EVENT STREAM", { fg: pal.fgBright, bg, bold: true }, r);
  text(frame, x, r.y + 1, `  ${list.length}${list.length !== events.length ? ` of ${events.length}` : ""}`, { fg: pal.muted, bg }, r);
  const search = state.typingQuery ? ` / ${state.query}` : state.query ? ` / ${state.query} ` : "[/] search";
  const sx = r.x + r.columns - Math.min(26, widthOf(search) + 1) - 2;
  const end = text(frame, sx, r.y + 1, truncate(search, r.x + r.columns - sx - 2), {
    fg: state.typingQuery || state.query ? pal.fgBright : pal.muted,
    bg: state.typingQuery ? pal.accentBg : bg,
    bold: state.typingQuery,
  }, r);
  if (state.typingQuery) frame.cursor = { x: Math.min(r.x + r.columns - 3, end), y: r.y + 1 };

  const counts = { all: events.length, err: 0, bust: 0, tools: 0 };
  for (const e of events) {
    if (matchesFilter(e, "err")) counts.err += 1;
    if (matchesFilter(e, "bust")) counts.bust += 1;
    if (matchesFilter(e, "tools")) counts.tools += 1;
  }
  const compactPills = r.columns < 52;
  const pills: Array<{ id: EventFilter; label: string; tone: Color }> = [
    { id: "all", label: compactPills ? `a ${counts.all}` : `a All ${counts.all}`, tone: pal.accent },
    { id: "err", label: compactPills ? `e ✕${counts.err}` : `e ✕ Err ${counts.err}`, tone: pal.coral },
    { id: "bust", label: compactPills ? `B ⚡${counts.bust}` : `B ⚡ Bust ${counts.bust}`, tone: pal.amber },
    { id: "tools", label: compactPills ? `T ${counts.tools}` : `T Tools ${counts.tools}`, tone: pal.violet },
  ];
  x = r.x + 2;
  for (const p of pills) {
    const label = ` ${p.label} `;
    if (x + widthOf(label) > r.x + r.columns - 1) break;
    const active = state.filter === p.id;
    const x0 = x;
    x = text(frame, x, r.y + 2, label, active ? { fg: pal.bg, bg: p.tone, bold: true } : { fg: pal.muted, bg: pal.surfaceAlt }, r);
    state.filterHitBoxes.push({ filter: p.id, x0, x1: x - 1, y: r.y + 2 });
    x = text(frame, x, r.y + 2, " ", { bg }, r);
  }
  text(frame, r.x + 2, r.y + 3, "─".repeat(Math.max(1, r.columns - 4)), { fg: pal.border, bg }, r);

  const top = r.y + 4;
  const avail = Math.max(1, r.rows - 6);
  state.pageRows = Math.max(1, avail - 1);
  if (list.length === 0) {
    text(frame, r.x + 2, top + 1, truncate(events.length === 0 ? "No events yet." : "No events match. Press [a] for all or Esc to clear search.", r.columns - 4), { fg: pal.muted, bg }, r);
  } else {
    if (state.selectedIndex < state.scrollOffset) state.scrollOffset = state.selectedIndex;
    else if (state.selectedIndex >= state.scrollOffset + avail) state.scrollOffset = state.selectedIndex - avail + 1;
    state.scrollOffset = Math.max(0, Math.min(state.scrollOffset, Math.max(0, list.length - avail)));
    const labelW = Math.min(16, Math.max(9, Math.floor(r.columns * 0.2)));
    for (let row = 0; row < avail; row++) {
      const idx = state.scrollOffset + row;
      const e = list[idx];
      if (!e) break;
      const y = top + row;
      const sel = idx === state.selectedIndex;
      const rowBg = sel ? pal.accentBg : bg;
      if (sel) {
        text(frame, r.x + 1, y, " ".repeat(Math.max(1, r.columns - 2)), { bg: rowBg }, r);
        text(frame, r.x + 1, y, "▌", { fg: pal.accent, bg: rowBg, bold: true }, r);
      }
      const icon = e.kind === "error" ? "✕" : e.kind === "bust" ? "⚡" : e.kind === "prompt" ? "›" : e.kind === "reply" ? "◆" : e.kind === "log" ? (e.level === "error" ? "✕" : "▲") : e.level === "warn" ? "▲" : "●";
      const tone = e.level === "error" ? pal.coral : e.kind === "bust" || e.level === "warn" ? pal.amber : e.kind === "prompt" ? pal.accent : e.kind === "reply" ? pal.violet : pal.mint;
      let cx = r.x + 2;
      cx = text(frame, cx, y, (e.turnNumber > 0 ? `T${e.turnNumber}` : "·").padEnd(6), { fg: sel ? pal.fgBright : pal.muted, bg: rowBg, bold: sel }, r);
      cx = text(frame, cx, y, `${icon}  `, { fg: tone, bg: rowBg, bold: true }, r);
      cx = text(frame, cx, y, truncate(e.label, labelW).padEnd(labelW + 1), { fg: e.level === "error" ? pal.coral : sel ? pal.fgBright : pal.fg, bg: rowBg, bold: e.kind === "bust" || e.level === "error" }, r);
      const dur = e.durationMs !== undefined && e.kind !== "reply" ? `(${fmtMs(e.durationMs)})` : "";
      const durX = r.x + r.columns - widthOf(dur) - 2;
      const room = (dur ? durX - 1 : r.x + r.columns - 2) - cx;
      if (room > 3) {
        const fg = e.level === "error" ? pal.coral : e.kind === "bust" ? pal.amber : sel ? pal.fgBright : e.kind === "prompt" ? pal.fgBright : pal.fg;
        text(frame, cx, y, truncate(e.text, room), { fg, bg: rowBg }, r);
      }
      if (dur) text(frame, durX, y, dur, { fg: pal.faint, bg: rowBg }, r);
      state.eventRows.push({ index: idx, id: e.id, y, x0: r.x, x1: r.x + r.columns - 1 });
    }
  }
  const counter = list.length > 0 ? `${state.selectedIndex + 1}/${list.length}` : "0/0";
  const hint = state.heavyFocus ? "↑↓ and Enter act on HEAVIEST · [h] back here" : "↑↓ move · Enter or click opens the turn in Session";
  const by = r.y + r.rows - 2;
  text(frame, r.x + 2, by, truncate(hint, Math.max(4, r.columns - widthOf(counter) - 6)), { fg: pal.faint, bg }, r);
  text(frame, r.x + r.columns - widthOf(counter) - 2, by, counter, { fg: pal.faint, bg }, r);
}

export function drawAuditOverlay(
  frame: Frame,
  layout: AuditLayout,
  a: SessionAnalytics,
  events: SessionEvent[],
  state: AuditState,
  pal: VrelPalette,
  unit: CostUnit = "tokens",
  view: ContextTurnView = { offset: 0, firstTurn: 1, windowed: false },
): void {
  drawKpis(frame, layout, a, pal, unit);
  drawDiagnosis(frame, layout.diagnosis, a, state, pal);
  drawContext(frame, layout.context, a, state, view, pal, unit);
  drawStream(frame, layout.stream, events, state, pal, unit);
}
