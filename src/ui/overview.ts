import { type Color, type Frame, type Rect, split, text, truncate, widthOf } from "tui";
import { fmtCount } from "../insight.ts";
import { agentShortName, type SessionAgent } from "../sessions.ts";
import type { FleetDiscovery, FleetSessionRow } from "../stats.ts";
import type { VrelPalette } from "../theme.ts";
import { PixelSurface } from "./surface.ts";
import { fitText, fmtTokShort, type CostUnit } from "./units.ts";

export type FleetFilter = "all" | "live" | "busts" | "errors" | "claude" | "codex" | "gemini";

export interface OverviewState {
  selectedIndex: number;
  selectedId: string;
  scrollOffset: number;
  filter: FleetFilter;
  query: string;
  typingQuery: boolean;
  rowHitBoxes: Array<{ index: number; id: string; y: number }>;
  filterHitBoxes: Array<{ filter: FleetFilter; x0: number; x1: number; y: number }>;
}

export function createOverviewState(): OverviewState {
  return {
    selectedIndex: 0,
    selectedId: "",
    scrollOffset: 0,
    filter: "all",
    query: "",
    typingQuery: false,
    rowHitBoxes: [],
    filterHitBoxes: [],
  };
}

export function syncOverviewSelection(state: OverviewState, filtered: FleetSessionRow[]): void {
  if (filtered.length === 0) {
    state.selectedIndex = 0;
    state.selectedId = "";
    return;
  }
  if (state.selectedId) {
    const pinned = filtered.findIndex((r) => r.id === state.selectedId);
    if (pinned >= 0) {
      state.selectedIndex = pinned;
      return;
    }
  }
  state.selectedIndex = Math.max(0, Math.min(filtered.length - 1, state.selectedIndex));
  state.selectedId = filtered[state.selectedIndex]!.id;
}

export interface OverviewLayout {
  kpiSpend: Rect;
  kpiFleet: Rect;
  kpiAlerts: Rect;
  table: Rect;
}

const LIVE_THRESHOLD_MS = 180_000;

export function isRowLive(row: FleetSessionRow, nowMs = Date.now()): boolean {
  return nowMs - row.mtimeMs < LIVE_THRESHOLD_MS;
}

export function filterFleetRows(rows: FleetSessionRow[], state: OverviewState, nowMs = Date.now()): FleetSessionRow[] {
  const q = state.query.trim().toLowerCase();
  return rows.filter((row) => {
    if (state.filter === "live" && !isRowLive(row, nowMs)) return false;
    if (state.filter === "busts" && row.bustCount === 0) return false;
    if (state.filter === "errors" && row.toolErrors === 0) return false;
    if (state.filter === "claude" && row.kind !== "claude") return false;
    if (state.filter === "codex" && row.kind !== "codex") return false;
    if (state.filter === "gemini" && row.kind !== "gemini") return false;
    if (q) {
      return (
        row.label.toLowerCase().includes(q) ||
        row.summary.toLowerCase().includes(q) ||
        row.model.toLowerCase().includes(q)
      );
    }
    return true;
  });
}

function fmtUsdDigits(usd: number): string {
  const abs = Math.abs(usd);
  if (abs >= 100) return `${Math.round(abs)}`;
  if (abs >= 10) return abs.toFixed(1);
  return abs.toFixed(2);
}

interface FleetTokenTotals {
  input: number;
  cached: number;
  output: number;
  wasted: number;
  /** Token-weighted: cached input over all input across the rows. */
  hitRatio: number;
}

function fleetTokenTotals(rows: FleetSessionRow[]): FleetTokenTotals {
  let input = 0;
  let cached = 0;
  let output = 0;
  let wasted = 0;
  for (const r of rows) {
    input += r.inputTokens ?? 0;
    cached += r.cachedTokens ?? 0;
    output += r.outputTokens ?? 0;
    wasted += r.wastedTokens ?? 0;
  }
  return { input, cached, output, wasted, hitRatio: input > 0 ? cached / input : 0 };
}

function fmtAgeShort(mtimeMs: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - mtimeMs) / 1000));
  if (sec < 180) return "● LIVE";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

/** The tools Fleet counts, in card and ribbon order. */
const FLEET_AGENTS: SessionAgent[] = ["claude-code", "codex", "antigravity", "gemini-cli"];

/** Sessions per tool: everything discovery found (main sessions plus subagent transcripts), or the listed rows. */
function agentCounts(rows: FleetSessionRow[], discovery?: FleetDiscovery): { counts: Array<{ agent: SessionAgent; count: number }>; found: boolean } {
  if (discovery) {
    return {
      counts: FLEET_AGENTS.map((agent) => {
        const k = discovery.found.find((f) => f.agent === agent);
        return { agent, count: k ? k.sessions + k.subagents : 0 };
      }),
      found: true,
    };
  }
  return { counts: FLEET_AGENTS.map((agent) => ({ agent, count: rows.filter((r) => r.agent === agent).length })), found: false };
}

function agentColor(agent: SessionAgent | undefined, pal: VrelPalette): { fg: Color; hex: number } {
  if (agent === "codex") return { fg: pal.violet, hex: pal.hexViolet };
  if (agent === "antigravity") return { fg: pal.mint, hex: pal.hexMint };
  if (agent === "gemini-cli") return { fg: pal.indigo, hex: pal.hexIndigo };
  return { fg: pal.accent, hex: pal.hexAccent };
}

export function computeOverviewLayout(rect: Rect): OverviewLayout {
  const [topRow, mainRow] = split(rect, "rows", [7, -1], 1);
  const [kpiSpend, kpiFleet, kpiAlerts] = split(topRow!, "columns", [-10, -10, -10], 1);
  return {
    kpiSpend: kpiSpend!,
    kpiFleet: kpiFleet!,
    kpiAlerts: kpiAlerts!,
    table: mainRow!,
  };
}

export function paintOverviewSurface(
  surface: PixelSurface,
  rect: Rect,
  rows: FleetSessionRow[],
  pal: VrelPalette,
  unit: CostUnit = "tokens",
  discovery?: FleetDiscovery,
): OverviewLayout {
  const layout = computeOverviewLayout(rect);
  const totalCost = rows.reduce((a, r) => a + r.costUsd, 0);
  const tok = fleetTokenTotals(rows);
  const bustedSessions = rows.filter((r) => r.bustCount > 0).length;
  const avgHit = rows.length > 0 ? rows.reduce((a, r) => a + r.hitRatio, 0) / rows.length : 0;

  // Card 1: Fleet Spend
  surface.card(layout.kpiSpend, pal.hexSurface, pal.hexBg);
  if (pal.name === "obsidian") {
    surface.glow(layout.kpiSpend.x + 12, layout.kpiSpend.y * 2 + 6, 20, 7, pal.hexMint, 0.16, layout.kpiSpend);
  }
  if (unit === "tokens") {
    surface.digits(layout.kpiSpend.x + 2, layout.kpiSpend.y * 2 + 4, String(Math.round(tok.hitRatio * 100)), pal.hexMint);
  } else {
    surface.digits(layout.kpiSpend.x + 4, layout.kpiSpend.y * 2 + 4, fmtUsdDigits(totalCost), pal.hexBright);
  }
  surface.bar(
    layout.kpiSpend.x + 2,
    (layout.kpiSpend.y + layout.kpiSpend.rows) * 2 - 3,
    Math.max(6, layout.kpiSpend.columns - 4),
    unit === "tokens" ? tok.hitRatio : avgHit,
    pal.hexMint,
    pal.hexTrack,
  );

  // Card 2: Active Fleet + Provider Ribbon
  surface.card(layout.kpiFleet, pal.hexSurface, pal.hexBg);
  if (pal.name === "obsidian") {
    surface.glow(layout.kpiFleet.x + 10, layout.kpiFleet.y * 2 + 6, 18, 7, pal.hexAccent, 0.15, layout.kpiFleet);
  }
  surface.digits(layout.kpiFleet.x + 2, layout.kpiFleet.y * 2 + 4, String(rows.length), pal.hexAccent);
  // The ribbon is what discovery found per agent when known, else the listed rows.
  const kinds = agentCounts(rows, discovery);
  surface.ribbon(
    layout.kpiFleet.x + 2,
    (layout.kpiFleet.y + layout.kpiFleet.rows) * 2 - 4,
    Math.max(6, layout.kpiFleet.columns - 4),
    2,
    kinds.counts.map((k) => ({ value: k.count, color: agentColor(k.agent, pal).hex })),
    pal.hexTrack,
  );

  // Card 3: Alerts (Busted sessions & errors)
  const hasBusts = bustedSessions > 0;
  const alertHex = hasBusts ? pal.hexCoral : pal.hexMint;
  surface.card(layout.kpiAlerts, pal.hexSurface, pal.hexBg, hasBusts ? pal.hexCoral : undefined);
  if (pal.name === "obsidian") {
    surface.glow(layout.kpiAlerts.x + 10, layout.kpiAlerts.y * 2 + 6, 20, 7, alertHex, hasBusts ? 0.22 : 0.14, layout.kpiAlerts);
  }
  surface.digits(layout.kpiAlerts.x + 2, layout.kpiAlerts.y * 2 + 4, String(bustedSessions), alertHex);
  const bustShare = rows.length > 0 ? bustedSessions / rows.length : 0;
  surface.bar(
    layout.kpiAlerts.x + 2,
    (layout.kpiAlerts.y + layout.kpiAlerts.rows) * 2 - 3,
    Math.max(6, layout.kpiAlerts.columns - 4),
    hasBusts ? Math.max(0.06, bustShare) : 1,
    alertHex,
    pal.hexTrack,
  );

  // Main Table Card
  surface.card(layout.table, pal.hexSurface, pal.hexBg);
  return layout;
}

export function drawOverviewOverlay(
  frame: Frame,
  layout: OverviewLayout,
  rows: FleetSessionRow[],
  state: OverviewState,
  activeSessionPath: string,
  pal: VrelPalette,
  unit: CostUnit = "tokens",
  discovery?: FleetDiscovery,
): void {
  const nowMs = Date.now();
  const bg = pal.surface;
  const totalCost = rows.reduce((a, r) => a + r.costUsd, 0);
  const totalSaved = rows.reduce((a, r) => a + r.savedUsd, 0);
  const avgHit = rows.length > 0 ? rows.reduce((a, r) => a + r.hitRatio, 0) / rows.length : 0;
  const liveCount = rows.filter((r) => isRowLive(r, nowMs)).length;
  const bustedCount = rows.filter((r) => r.bustCount > 0).length;
  const errCount = rows.filter((r) => r.toolErrors > 0).length;
  const kinds = agentCounts(rows, discovery);

  const tok = fleetTokenTotals(rows);
  const turnsSum = rows.reduce((a, row) => a + row.turns, 0);

  // --- Card 1: cache hit (tokens) or Fleet Spend (usd) ---
  if (unit === "tokens") {
    const r = layout.kpiSpend;
    text(frame, r.x + 2, r.y + 1, "CACHE HIT", { fg: pal.muted, bg, bold: true }, r);
    const cachedStr = `${fmtTokShort(tok.cached)} cached`;
    if (r.columns - cachedStr.length - 2 > 16) {
      text(frame, r.x + r.columns - cachedStr.length - 2, r.y + 1, cachedStr, { fg: pal.mint, bg, bold: true }, r);
    }
    const pct = String(Math.round(tok.hitRatio * 100));
    const unitX = r.x + 2 + pct.length * 4;
    text(frame, unitX, r.y + 3, "%", { fg: pal.mint, bg, bold: true }, r);
    const infoX = unitX + 3;
    const w = r.x + r.columns - infoX - 2;
    if (w >= 4) {
      const total = fmtTokShort(tok.input + tok.output);
      text(frame, infoX, r.y + 2, truncate(fitText([`${total} tokens`, `${total} tok`], w), w), { fg: pal.fg, bg }, r);
      text(frame, infoX, r.y + 3, truncate(fitText([`${fmtCount(turnsSum)} turns`, `${turnsSum}t`], w), w), { fg: pal.muted, bg }, r);
    }
  } else {
    const r = layout.kpiSpend;
    text(frame, r.x + 2, r.y + 1, "EST. API COST", { fg: pal.muted, bg, bold: true }, r);
    const hitStr = `${(avgHit * 100).toFixed(0)}% avg hit`;
    if (r.columns - hitStr.length - 2 > 16) {
      text(frame, r.x + r.columns - hitStr.length - 2, r.y + 1, hitStr, { fg: pal.mint, bg, bold: true }, r);
    }

    const bigStr = fmtUsdDigits(totalCost);
    text(frame, r.x + 2, r.y + 2, "$", { fg: pal.fgBright, bg, bold: true }, r);
    const bigW = bigStr.replace(/\./g, "").length * 4 + (bigStr.includes(".") ? 2 : 0);
    const infoX = r.x + 4 + bigW + 2;
    if (infoX < r.x + r.columns - 8) {
      text(frame, infoX, r.y + 2, truncate(`$${totalSaved.toFixed(0)} saved`, r.x + r.columns - infoX - 2), { fg: pal.mint, bg }, r);
      text(frame, infoX, r.y + 3, truncate(`${fmtCount(turnsSum)} turns`, r.x + r.columns - infoX - 2), { fg: pal.muted, bg }, r);
    }
  }

  // --- Card 2: sessions shown, and what discovery found per agent ---
  {
    const r = layout.kpiFleet;
    const liveBadge = liveCount > 0 ? `● ${liveCount} LIVE (<3m)` : "IDLE";
    const shortBadge = liveCount > 0 ? `● ${liveCount} LIVE` : "IDLE";
    const badge = r.columns - widthOf(liveBadge) - 2 > 18 ? liveBadge : shortBadge;
    const n = (v: number): string => v.toLocaleString("en-US");
    const total = kinds.counts.reduce((sum, k) => sum + k.count, 0);
    const titles = kinds.found && total > rows.length
      ? [`SHOWN OF ${n(total)} FOUND`, `SHOWN OF ${n(total)}`, "SHOWN"]
      : ["RECENT SESSIONS", "SESSIONS"];
    text(frame, r.x + 2, r.y + 1, fitText(titles, r.columns - widthOf(badge) - 6), { fg: pal.muted, bg, bold: true }, r);
    text(frame, r.x + r.columns - widthOf(badge) - 2, r.y + 1, badge, { fg: liveCount > 0 ? pal.mint : pal.muted, bg, bold: liveCount > 0 }, r);

    const digitsW = String(rows.length).length * 4;
    const infoX = Math.max(r.x + 2 + digitsW + 2, r.x + 12);
    const w = r.x + r.columns - infoX - 2;
    if (w >= 6) {
      // One line per tool that was found, in the ribbon's colours.
      const lines = kinds.counts.filter((k) => k.count > 0)
        .map((k) => ({ label: agentShortName(k.agent), count: k.count, fg: agentColor(k.agent, pal).fg }));
      const suffix = kinds.found && lines.length <= 3 && lines.every((line) => widthOf(`${n(line.count)} ${line.label} found`) <= w) ? " found" : "";
      // The card has room for three lines. A fourth tool shares the last one with Antigravity, or, when the two do not
      // fit, they read as one "gemini" count, the group Fleet's filter uses for both.
      const rowsOut: Array<Array<{ label: string; count: number; fg: Color }>> = lines.map((line) => [line]);
      if (lines.length > 3) {
        const [a, b] = [lines[2]!, lines[3]!];
        rowsOut.length = 2;
        rowsOut.push(widthOf(`${n(a.count)} ${a.label} · ${n(b.count)} ${b.label}`) <= w
          ? [a, b]
          : [{ label: "gemini", count: a.count + b.count, fg: a.fg }]);
      }
      for (const [i, parts] of rowsOut.entries()) {
        let x = infoX;
        for (const [j, line] of parts.entries()) {
          const room = infoX + w - x;
          if (room <= 0) break;
          const piece = `${j > 0 ? " · " : ""}${n(line.count)} ${line.label}${suffix}`;
          x = text(frame, x, r.y + 2 + i, truncate(piece, room), { fg: line.fg, bg }, r);
        }
      }
    }
  }

  // --- Card 3: Alerts ---
  {
    const r = layout.kpiAlerts;
    const fullBadge = bustedCount > 0 ? "⚡ ATTENTION" : "✓ HEALTHY";
    const badge = r.columns - widthOf(fullBadge) - 5 >= widthOf("CACHE BUSTS") ? fullBadge : bustedCount > 0 ? "⚡" : "✓";
    text(frame, r.x + 2, r.y + 1, "CACHE BUSTS", { fg: pal.muted, bg, bold: true }, r);
    text(frame, r.x + r.columns - widthOf(badge) - 2, r.y + 1, badge, { fg: bustedCount > 0 ? pal.coral : pal.mint, bg, bold: true }, r);

    const digitsW = String(bustedCount).length * 4;
    const infoX = Math.max(r.x + 2 + digitsW + 2, r.x + 10);
    if (infoX < r.x + r.columns - 8 && unit === "tokens") {
      const w = r.x + r.columns - infoX - 2;
      const wasted = fmtTokShort(tok.wasted);
      const resent = fitText([`${wasted} tok re-sent`, `${wasted} re-sent`], w);
      text(frame, infoX, r.y + 2, truncate(resent, w), { fg: tok.wasted > 0 ? pal.coral : pal.muted, bg, bold: tok.wasted > 0 }, r);
      const errs = fitText([`${errCount} sessions with tool errors`, `${errCount} with tool errors`, `${errCount} w/ tool err`, `✕ ${errCount} err`], w);
      text(frame, infoX, r.y + 3, truncate(errs, w), { fg: errCount > 0 ? pal.amber : pal.muted, bg }, r);
      const hint = bustedCount > 0 ? fitText(["press [b] to isolate", "[b] isolate"], w) : fitText(["all prefixes healthy", "healthy"], w);
      text(frame, infoX, r.y + 4, truncate(hint, w), { fg: bustedCount > 0 ? pal.coral : pal.mint, bg }, r);
    } else if (infoX < r.x + r.columns - 8) {
      text(
        frame,
        infoX,
        r.y + 2,
        truncate(`${errCount} with tool errors`, r.x + r.columns - infoX - 2),
        { fg: errCount > 0 ? pal.amber : pal.muted, bg },
        r,
      );
      text(
        frame,
        infoX,
        r.y + 3,
        truncate(bustedCount > 0 ? "press [b] to isolate" : "all prefixes healthy", r.x + r.columns - infoX - 2),
        { fg: bustedCount > 0 ? pal.coral : pal.mint, bg },
        r,
      );
    }
  }

  // --- Main Interactive Sessions Table ---
  const t = layout.table;
  state.rowHitBoxes = [];
  state.filterHitBoxes = [];
  if (t.rows < 6 || t.columns < 50) return;

  // Filter Bar (Row +1)
  const filters: Array<{ id: FleetFilter; label: string }> = [
    { id: "all", label: `All ${rows.length}` },
    { id: "live", label: `Live ${liveCount}` },
    { id: "busts", label: `Busts ${bustedCount}` },
    { id: "errors", label: `Errors ${errCount}` },
    { id: "claude", label: `Claude` },
    { id: "codex", label: `Codex` },
    { id: "gemini", label: `Gemini` },
  ];
  let fx = t.x + 2;
  for (const f of filters) {
    const active = state.filter === f.id;
    const pill = ` ${f.label} `;
    const pw = widthOf(pill);
    if (fx + pw > t.x + t.columns - 24) break;
    const x0 = fx;
    const fg = active ? pal.bg : f.id === "busts" && bustedCount > 0 ? pal.coral : pal.muted;
    const fbg = active ? (f.id === "busts" ? pal.coral : pal.accent) : pal.surfaceAlt;
    fx = text(frame, fx, t.y + 1, pill, { fg, bg: fbg, bold: active }, t);
    state.filterHitBoxes.push({ filter: f.id, x0, x1: fx - 1, y: t.y + 1 });
    fx = text(frame, fx, t.y + 1, " ", { bg }, t);
  }

  // Search box on right side of filter row
  const searchPrompt = state.typingQuery
    ? ` / ${state.query}`
    : state.query
      ? ` / ${state.query} `
      : " [/] search ";
  const sx = t.x + t.columns - Math.min(28, widthOf(searchPrompt) + 2) - 2;
  if (sx > fx + 2) {
    const sfg = state.typingQuery || state.query ? pal.fgBright : pal.muted;
    const sbg = state.typingQuery ? pal.accentBg : bg;
    const drawnEnd = text(frame, sx, t.y + 1, truncate(searchPrompt, t.x + t.columns - sx - 2), { fg: sfg, bg: sbg, bold: state.typingQuery }, t);
    if (state.typingQuery) {
      frame.cursor = { x: Math.min(t.x + t.columns - 3, drawnEnd), y: t.y + 1 };
    }
  }

  const filtered = filterFleetRows(rows, state, nowMs);
  syncOverviewSelection(state, filtered);

  // Column layout
  const innerW = t.columns - 4;
  const cMark = t.x + 2;
  const cAge = cMark + 3;
  const cSession = cAge + 8;
  const cStatus = t.x + t.columns - 14;
  const cCost = cStatus - 9;
  const cHit = cCost - 6;
  const cCtx = cHit - 6;
  const cTurns = cCtx - 6;
  const sessW = Math.min(24, Math.max(12, cTurns - cSession - 2));
  const cTask = cSession + sessW + 2;
  const taskW = cTurns - cTask - 2;

  text(frame, cAge, t.y + 3, "AGE", { fg: pal.faint, bg, bold: true }, t);
  text(frame, cSession, t.y + 3, "SESSION", { fg: pal.faint, bg, bold: true }, t);
  if (taskW >= 12) text(frame, cTask, t.y + 3, truncate("TASK / FIRST PROMPT", taskW), { fg: pal.faint, bg, bold: true }, t);
  text(frame, cTurns, t.y + 3, "TURNS", { fg: pal.faint, bg, bold: true }, t);
  text(frame, cCtx, t.y + 3, "CTX", { fg: pal.faint, bg, bold: true }, t);
  text(frame, cHit, t.y + 3, "HIT", { fg: pal.faint, bg, bold: true }, t);
  text(frame, cCost, t.y + 3, unit === "tokens" ? "TOKENS" : "COST", { fg: pal.faint, bg, bold: true }, t);
  text(frame, cStatus, t.y + 3, "STATUS", { fg: pal.faint, bg, bold: true }, t);
  text(frame, t.x + 2, t.y + 4, "─".repeat(Math.max(1, innerW)), { fg: pal.border, bg }, t);

  // Rows: header(1) filters(1) gap(1) columns(1) rule(1) ... preview rule(1) preview(3) hint(1) pad(1)
  const showPreview = t.rows >= 15;
  const avail = Math.max(1, t.rows - (showPreview ? 11 : 7));
  if (state.selectedIndex < state.scrollOffset) {
    state.scrollOffset = state.selectedIndex;
  } else if (state.selectedIndex >= state.scrollOffset + avail) {
    state.scrollOffset = state.selectedIndex - avail + 1;
  }
  state.scrollOffset = Math.max(0, Math.min(state.scrollOffset, Math.max(0, filtered.length - avail)));

  if (filtered.length === 0) {
    text(
      frame,
      t.x + 4,
      t.y + 6,
      truncate("No sessions match. Press [a] or Esc to clear filter/search, or [d] for the built-in demo.", innerW - 2),
      { fg: pal.muted, bg },
      t,
    );
  } else {
    for (let i = 0; i < Math.min(avail, filtered.length - state.scrollOffset); i++) {
      const idx = state.scrollOffset + i;
      const row = filtered[idx]!;
      const y = t.y + 5 + i;
      const isSel = idx === state.selectedIndex;
      const isOpen = row.id === activeSessionPath;
      const live = isRowLive(row, nowMs);
      const rowBg = isSel ? pal.accentBg : bg;

      if (isSel) {
        text(frame, t.x + 1, y, " ".repeat(Math.max(1, t.columns - 2)), { bg: rowBg }, t);
        text(frame, t.x + 1, y, "▌", { fg: pal.accent, bg: rowBg, bold: true }, t);
      }

      text(
        frame,
        cMark,
        y,
        isSel ? "▸" : isOpen ? "●" : " ",
        { fg: isSel ? pal.accent : pal.mint, bg: rowBg, bold: isSel },
        t,
      );

      const ageStr = fmtAgeShort(row.mtimeMs, nowMs);
      text(frame, cAge, y, ageStr, { fg: live ? pal.mint : pal.muted, bg: rowBg, bold: live || isSel }, t);

      const provColor = agentColor(row.agent, pal).fg;
      text(
        frame,
        cSession,
        y,
        truncate(row.label, sessW),
        { fg: isSel ? pal.fgBright : provColor, bg: rowBg, bold: isSel },
        t,
      );

      if (taskW >= 12) {
        const taskText = row.summary || "(no prompt recorded)";
        let tx = cTask;
        if (row.parentSessionId) tx = text(frame, tx, y, "↳ ", { fg: pal.faint, bg: rowBg }, t);
        text(
          frame,
          tx,
          y,
          truncate(taskText, taskW - (tx - cTask)),
          { fg: isSel ? pal.fgBright : pal.fg, bg: rowBg, bold: isSel },
          t,
        );
      }

      const turnsStr = row.truncatedTurns > 0 ? `${row.turns}+` : `${row.turns}t`;
      text(frame, cTurns, y, turnsStr, { fg: isSel ? pal.fgBright : pal.muted, bg: rowBg }, t);

      const ctxPct = Math.round(row.contextFillRatio * 100);
      const ctxFg = ctxPct >= 85 ? pal.coral : ctxPct >= 65 ? pal.amber : pal.muted;
      // Window not recorded or proven: the prompt size alone, never a fill percentage.
      const ctxTokens = row.latestContextTokens ?? 0;
      const ctxStr = (row.contextWindow ?? 0) > 0 ? `${ctxPct}%` : ctxTokens > 0 ? fmtTokShort(ctxTokens) : "–";
      text(frame, cCtx, y, ctxStr, { fg: ctxFg, bg: rowBg, bold: ctxPct >= 85 }, t);

      const hitPct = Math.round(row.hitRatio * 100);
      text(frame, cHit, y, `${hitPct}%`, { fg: hitPct >= 80 ? pal.mint : pal.amber, bg: rowBg }, t);

      const costStr = unit === "tokens"
        ? fmtTokShort((row.inputTokens ?? 0) + (row.outputTokens ?? 0))
        : row.costUsd === 0 && row.unpricedTurns > 0 ? "unpr." : `$${row.costUsd.toFixed(2)}`;
      text(frame, cCost, y, costStr, { fg: isSel ? pal.fgBright : pal.fg, bg: rowBg, bold: isSel }, t);

      let statusStr = ctxPct >= 85 ? `${ctxPct}% ctx` : "✓ clean";
      let statusFg = ctxPct >= 85 ? pal.amber : pal.mint;
      if (row.bustCount > 0 && row.toolErrors > 0) {
        statusStr = `⚡${row.bustCount} · ✕${row.toolErrors}`;
        statusFg = pal.coral;
      } else if (row.bustCount > 0) {
        statusStr = `⚡ ${row.bustCount} bust${row.bustCount === 1 ? "" : "s"}`;
        statusFg = pal.coral;
      } else if (row.toolErrors > 0) {
        statusStr = `✕ ${row.toolErrors} err`;
        statusFg = pal.amber;
      }
      text(frame, cStatus, y, truncate(statusStr, 12), { fg: statusFg, bg: rowBg, bold: row.bustCount > 0 || row.toolErrors > 0 || isSel }, t);

      state.rowHitBoxes.push({ index: idx, id: row.id, y });
    }
  }

  // Selected session preview: task prompt + latest problem before you open it.
  const barY = t.y + t.rows - 2;
  const chosen = filtered[state.selectedIndex];
  if (showPreview && chosen) {
    const py = barY - 4;
    text(frame, t.x + 2, py, "─".repeat(Math.max(1, innerW)), { fg: pal.border, bg }, t);
    const ctxPct = Math.round(chosen.contextFillRatio * 100);
    const scope = chosen.truncatedTurns > 0 ? `last ${chosen.turns}t` : `${chosen.turns}t`;
    const maxLabelW = Math.min(28, Math.max(12, Math.floor(innerW * 0.42)));
    let px = text(frame, t.x + 2, py + 1, "▸ ", { fg: pal.accent, bg, bold: true }, t);
    px = text(frame, px, py + 1, truncate(chosen.label, maxLabelW), { fg: pal.fgBright, bg, bold: true }, t);
    const maxTagW = Math.max(10, t.x + t.columns - px - 4);
    const tag = truncate(`${chosen.model || "unknown"} · ${scope}${chosen.parentSessionId ? " · subagent" : ""}`, maxTagW);
    const tagX = t.x + t.columns - widthOf(tag) - 2;
    if (tagX > px + 1) {
      text(frame, tagX, py + 1, tag, { fg: pal.muted, bg }, t);
    }
    const promptLine = chosen.summary || "(no prompt captured)";
    text(frame, t.x + 4, py + 2, truncate(promptLine, Math.max(10, t.columns - 6)), { fg: chosen.summary ? pal.fg : pal.muted, bg }, t);
    const issue = chosen.latestIssue || "";
    const issueFg = issue.startsWith("✕")
      ? pal.coral
      : issue.startsWith("⚡")
        ? pal.amber
        : chosen.toolErrors > 0
          ? pal.coral
          : chosen.bustCount > 0
            ? pal.amber
            : pal.mint;
    const issueText = issue
      ? `${issue}   [Enter] open`
      : ctxPct >= 75
        ? `⚡ Context ${ctxPct}% full: open and press [c] to copy a fresh-thread handoff`
        : "✓ No tool errors or cache busts in this session";
    text(frame, t.x + 4, py + 3, truncate(issueText, Math.max(10, t.columns - 6)), { fg: issue ? issueFg : ctxPct >= 75 ? pal.amber : pal.mint, bg, bold: Boolean(issue) }, t);
  }

  const counter = filtered.length > 0 ? `${state.selectedIndex + 1}/${filtered.length}` : "0/0";
  text(
    frame,
    t.x + 2,
    barY,
    truncate("Click or ↑/↓ to preview  ·  Enter or double-click to open  ·  [d] demo  ·  [r] refresh", t.columns - counter.length - 6),
    { fg: pal.faint, bg },
    t,
  );
  text(frame, t.x + t.columns - counter.length - 2, barY, counter, { fg: pal.faint, bg }, t);
}
