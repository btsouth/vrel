import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  center,
  matchesShortcut,
  paint,
  type AppOptions,
  type Frame,
  type Key,
  type Rect,
  split,
  text,
  truncate,
  widthOf,
} from "tui";
import { exportBundle } from "../bundle.ts";
import { buildContextReport, mergeContextHistory, turnWithContext, type ContextReport } from "../context.ts";
import { buildHandoff, buildSessionEvents, summarizeTurn, turnErrors, type SessionEvent, type TurnSummary } from "../insight.ts";
import { computeSessionAnalytics, type FleetDiscovery, type FleetSessionRow, type SessionAnalytics, type SessionFinding } from "../stats.ts";
import { OBSIDIAN, PAPER, type VrelPalette } from "../theme.ts";
import type { Turn, VrelStore } from "../types.ts";
import {
  computeAuditLayout,
  contextItemTurn,
  createAuditState,
  drawAuditOverlay,
  paintAuditSurface,
  syncAuditSelection,
  visibleEvents,
  type ContextTurnView,
  type EventFilter,
} from "./audit.ts";
import {
  createOverviewState,
  drawOverviewOverlay,
  filterFleetRows,
  paintOverviewSurface,
  syncOverviewSelection,
  type FleetFilter,
} from "./overview.ts";
import {
  buildCurlForTurn,
  computeSessionLayout,
  createSessionViewState,
  drawSessionOverlay,
  paintSessionSurface,
  turnMatchesFilter,
  visibleTurnIndexes,
  type InspectorAction,
  type InspectorMode,
  type TurnFilter,
} from "./session.ts";
import { PixelSurface } from "./surface.ts";
import { fmtTokShort, initialCostUnit, type CostUnit } from "./units.ts";

export type TabId = "overview" | "session" | "audit";

export interface SessionChoice {
  id: string;
  label: string;
  meta: string;
  /** Extra words the filter matches, such as the "gemini" group an Antigravity session belongs to. */
  keywords?: string;
}

interface PaletteCommand {
  id: string;
  label: string;
  shortcut: string;
  run: (frame: Frame) => void;
}

export interface VrelUiController {
  options: AppOptions;
  getTab: () => TabId;
  getSelectedTurnIndex: () => number;
  setSelectedTurnIndex: (idx: number) => void;
  setTab: (tab: TabId) => void;
  setStore: (next: VrelStore) => void;
  updateStore: (next: VrelStore) => void;
  showToast: (msg: string) => void;
  getInspectorMode: () => InspectorMode;
  getUnit: () => CostUnit;
  getAnalytics: () => SessionAnalytics;
  /** A modal (command palette, session switcher) or a search field has the keys: letters type, enter runs. */
  capturingInput: () => boolean;
}

export interface CreateVrelUiOptions {
  store: VrelStore;
  initialTab?: TabId;
  initialTurnIndex?: number;
  initialSessionId?: string;
  fleet?: () => FleetSessionRow[];
  /** What discovery found per agent, for the Fleet header; the list itself may show fewer sessions. */
  fleetSummary?: () => FleetDiscovery | undefined;
  onRefreshFleet?: () => FleetSessionRow[];
  /**
   * The whole session's turns from a stats-only pass, for the open session when its load kept only the latest turns
   * (loadContextHistory). Cached by the caller; `refresh` asks for a new pass after the window moved past the cached one.
   */
  contextHistory?: (refresh: boolean) => Turn[] | undefined;
  sessions?: () => SessionChoice[];
  onSelectSession?: (id: string) => VrelStore | null;
  onExportPath?: () => string;
  onQuit?: () => void;
}

interface Derived {
  key: string;
  summaries: TurnSummary[];
  events: SessionEvent[];
  analytics: SessionAnalytics;
  contextView: ContextTurnView;
}

export function createVrelUi(opts: CreateVrelUiOptions): VrelUiController {
  let store: VrelStore = opts.store;
  let storeVersion = 0;
  let activeTab: TabId = opts.initialTab ?? (opts.fleet ? "overview" : "session");
  if (activeTab === "overview" && !opts.fleet) activeTab = "session";
  let activeSessionId = opts.initialSessionId ?? "";
  let lastFleetClick = { id: "", at: 0 };
  let palette: VrelPalette = OBSIDIAN;
  let unit: CostUnit = initialCostUnit();
  let selectedTurnIndex = Math.min(
    Math.max(0, opts.initialTurnIndex ?? Math.max(0, store.turns.length - 1)),
    Math.max(0, store.turns.length - 1),
  );
  if (opts.initialTurnIndex === undefined && store.mode !== "live" && store.turns.length > 0) {
    const bustIdx = store.turns.findIndex((t) => t.autopsy?.status === "bust");
    if (bustIdx >= 0) selectedTurnIndex = bustIdx;
  }
  let lastLatestTurnId = store.turns.at(-1)?.id ?? "";
  let selectedTurnId = store.turns[selectedTurnIndex]?.id ?? "";

  let modalMode: "none" | "commands" | "sessions" = "none";
  let modalQuery = "";
  let modalSelected = 0;
  let sessionSnapshot: SessionChoice[] = [];
  let toastText = "";
  let toastUntil = 0;
  let derivedCache: Derived | undefined;
  let historyRefreshed = false;

  const surface = new PixelSurface();
  const overviewState = createOverviewState();
  const sessionState = createSessionViewState();
  const auditState = createAuditState();
  let tabHitBoxes: Array<{ id: TabId; x0: number; x1: number; y: number }> = [];

  function derived(): Derived {
    const last = store.turns.at(-1);
    const key = `${storeVersion}|${store.turns.length}|${last?.id ?? ""}|${last?.spans.length ?? 0}|${last?.messages.length ?? 0}|${last?.durationMs ?? 0}|${last?.autopsy?.status ?? ""}|${store.logs.length}`;
    if (derivedCache && derivedCache.key === key) return derivedCache;
    const summaries = store.turns.map((t, i) => summarizeTurn(t, store.turns[i - 1]));
    const ctx = sessionContext();
    derivedCache = { key, summaries, events: buildSessionEvents(store), analytics: computeSessionAnalytics(store, ctx.report), contextView: ctx.view };
    return derivedCache;
  }

  /**
   * The context report for the open session. A load that kept only the latest turns is merged with the whole-session
   * pass, so the breakdown covers every turn; without that pass (a very large file) the report names what it left out.
   */
  function sessionContext(): { report: ContextReport | undefined; view: ContextTurnView } {
    const loaded = store.turns;
    const windowed = store.olderBytesSkipped === true;
    const view: ContextTurnView = { offset: 0, firstTurn: loaded[0]?.index ?? 1, windowed };
    const partial = Boolean(store.truncatedTurns) || windowed;
    if (!partial || !opts.contextHistory || loaded.length === 0) return { report: buildContextReport(loaded), view };
    // Turn ids are the same in any read of the file (a recorded id, or the byte offset of the turn's first record).
    // The first window turns can still differ from the whole-file pass when the window starts inside a step, so align
    // on the first loaded turn that is the same request in both loads: same id, start time and tokens.
    const align = (list: Turn[] | undefined): { from: number; at: number } | undefined => {
      if (!list) return undefined;
      const byId = new Map<string, number>();
      for (let i = 0; i < list.length; i++) byId.set(list[i]!.id, i);
      for (let from = 0; from < Math.min(loaded.length, 8); from++) {
        const t = loaded[from]!;
        const k = byId.get(t.id);
        if (k === undefined) continue;
        const c = list[k]!.context;
        if (list[k]!.timestamp === t.timestamp && c.cachedTokens === t.context.cachedTokens && c.uncachedInputTokens === t.context.uncachedInputTokens) {
          return { from, at: k };
        }
      }
      return undefined;
    };
    let full = opts.contextHistory(false);
    let found = align(full);
    if (full && !found && !historyRefreshed) {
      // The window moved past the cached pass (a live session grew a lot): one new pass per opened session at most.
      historyRefreshed = true;
      full = opts.contextHistory(true);
      found = align(full);
    }
    if (!full || !found) return { report: buildContextReport(loaded), view };
    const { from, at } = found;
    const merged = mergeContextHistory(loaded, full, from);
    const offset = full[at]!.index - loaded[from]!.index;
    if (offset !== 0) {
      // Give the loaded turns their whole-session numbers too, so every item's turn is in one numbering.
      for (let k = at; k < merged.length; k++) {
        let t = merged[k]!;
        if (t === loaded[k - at + from]) {
          t = turnWithContext(t, t.contextAdded, t.growthTokens, t.contextChainStart, t.contextRescale, t.contextThread);
          merged[k] = t;
        }
        t.index += offset;
      }
    }
    return { report: buildContextReport(merged), view: { offset, firstTurn: view.firstTurn, windowed } };
  }

  function visibleTabs(): Array<{ id: TabId; key: string; label: string }> {
    return opts.fleet
      ? [
          { id: "overview", key: "1", label: "Fleet" },
          { id: "session", key: "2", label: "Session" },
          { id: "audit", key: "3", label: "Audit" },
        ]
      : [
          { id: "session", key: "1", label: "Session" },
          { id: "audit", key: "2", label: "Audit" },
        ];
  }

  function showToast(msg: string, frame?: Frame): void {
    toastText = msg;
    toastUntil = (frame?.time ?? 0) + 2800;
  }

  function toggleUnit(frame?: Frame): void {
    unit = unit === "tokens" ? "usd" : "tokens";
    showToast(unit === "usd" ? "Showing est. API cost ($)" : "Showing tokens", frame);
  }

  function clearToast(): void {
    toastText = "";
    toastUntil = 0;
  }

  function switchTab(next: TabId): void {
    if (next === "overview" && !opts.fleet) return;
    if (activeTab !== next) {
      activeTab = next;
      clearToast();
    }
  }

  function selectTurn(idx: number): void {
    if (store.turns.length === 0) return;
    const clamped = Math.max(0, Math.min(store.turns.length - 1, idx));
    selectedTurnIndex = clamped;
    selectedTurnId = store.turns[clamped]?.id ?? "";
    sessionState.focusedSpanIndex = null;
  }

  function setStore(next: VrelStore): void {
    store = next;
    storeVersion += 1;
    lastLatestTurnId = store.turns.at(-1)?.id ?? "";
    const bustIdx = store.mode !== "live" ? store.turns.findIndex((t) => t.autopsy?.status === "bust") : -1;
    selectedTurnIndex = bustIdx >= 0 ? bustIdx : Math.max(0, store.turns.length - 1);
    selectedTurnId = store.turns[selectedTurnIndex]?.id ?? "";
    sessionState.filter = "all";
    sessionState.feedScroll = 0;
    sessionState.focusedSpanIndex = null;
    sessionState.bodyScroll = 0;
    sessionState.bodyKey = "";
    sessionState.mode = "detail";
    auditState.selectedId = "";
    auditState.selectedIndex = 0;
    auditState.scrollOffset = 0;
    auditState.query = "";
    auditState.typingQuery = false;
    auditState.heavyFocus = false;
    auditState.heavySelected = 0;
    historyRefreshed = false;
  }

  function updateStore(next: VrelStore): void {
    store = next;
    storeVersion += 1;
    heavyFocused();
  }

  function moveOverviewSelection(delta: number): void {
    const rows = opts.fleet ? filterFleetRows(opts.fleet(), overviewState) : [];
    syncOverviewSelection(overviewState, rows);
    if (rows.length === 0) return;
    overviewState.selectedIndex = Math.max(0, Math.min(rows.length - 1, overviewState.selectedIndex + delta));
    overviewState.selectedId = rows[overviewState.selectedIndex]!.id;
  }

  function openSessionById(id: string, label: string, frame?: Frame, targetTab: TabId = "session"): boolean {
    if (!opts.onSelectSession) return false;
    const loaded = opts.onSelectSession(id);
    if (!loaded) {
      showToast(`Could not load ${label}`, frame);
      return false;
    }
    activeSessionId = id;
    setStore(loaded);
    switchTab(targetTab);
    showToast(`Opened ${label}`, frame);
    return true;
  }

  /** Leaving Fleet always opens the highlighted row, so a session tab never shows a stale session. */
  function ensureFleetSessionLoaded(frame?: Frame, targetTab: TabId = "session"): "loaded" | "same" | "failed" {
    if (activeTab !== "overview" || !opts.fleet || !opts.onSelectSession) return "same";
    const rows = filterFleetRows(opts.fleet(), overviewState);
    syncOverviewSelection(overviewState, rows);
    const chosen = rows[overviewState.selectedIndex];
    if (!chosen) {
      showToast("No session matches — press [a] or Esc to clear", frame);
      return "failed";
    }
    if (chosen.id !== activeSessionId) {
      return openSessionById(chosen.id, chosen.label, frame, targetTab) ? "loaded" : "failed";
    }
    return "same";
  }

  function enterTab(next: TabId, frame?: Frame): boolean {
    if (next !== "overview") {
      const res = ensureFleetSessionLoaded(frame, next);
      if (res === "failed") return false;
      if (res === "loaded") return true;
    }
    switchTab(next);
    return true;
  }

  // --- Session turn feed: newest at top; up/down follow the screen, not the turn numbers. ---
  function moveFeed(delta: number): void {
    const visible = visibleTurnIndexes(store, sessionState.filter);
    if (visible.length === 0) return;
    let pos = visible.indexOf(selectedTurnIndex);
    if (pos < 0) pos = 0;
    else pos = Math.max(0, Math.min(visible.length - 1, pos + delta));
    selectTurn(visible[pos]!);
  }

  function setFeedFilter(filter: TurnFilter): void {
    sessionState.filter = sessionState.filter === filter && filter !== "all" ? "all" : filter;
    sessionState.feedScroll = 0;
    const visible = visibleTurnIndexes(store, sessionState.filter);
    if (visible.length > 0 && !visible.includes(selectedTurnIndex)) selectTurn(visible[0]!);
  }

  function scrollBody(delta: number): void {
    sessionState.bodyScroll = Math.max(0, Math.min(sessionState.bodyMaxScroll, sessionState.bodyScroll + delta));
  }

  function setMode(mode: InspectorMode): void {
    if (sessionState.mode !== mode) {
      sessionState.mode = mode;
      sessionState.bodyScroll = 0;
    }
  }

  function revealTurn(idx: number): void {
    selectTurn(idx);
    sessionState.centerFeed = true;
    if (!turnMatchesFilter(store.turns[idx]!, sessionState.filter)) sessionState.filter = "all";
    sessionState.bodyScroll = 0;
    sessionState.bodyKey = "";
  }

  function openTurnInSession(idx: number, mode: InspectorMode = "detail", focusedSpanIndex: number | null = null): void {
    if (idx < 0 || idx >= store.turns.length) return;
    revealTurn(idx);
    sessionState.focusedSpanIndex = focusedSpanIndex;
    setMode(mode);
    sessionState.bodyKey = "";
    switchTab("session");
  }

  function jumpToError(frame: Frame): void {
    if (ensureFleetSessionLoaded(frame, "session") === "failed") return;
    const errs: Array<{ turnIndex: number; spanIndex: number; display: string }> = [];
    for (let i = 0; i < store.turns.length; i++) {
      const t = store.turns[i]!;
      const turnErrs = turnErrors(t)
        .map((e, ord) => ({ e, ord, startMs: t.spans[e.spanIndex]?.startMs ?? 0 }))
        .sort((a, b) => a.startMs - b.startMs || a.ord - b.ord);
      for (const { e } of turnErrs) {
        errs.push({ turnIndex: i, spanIndex: e.spanIndex, display: e.display });
      }
    }
    if (errs.length === 0) {
      showToast("No errors in this session", frame);
      return;
    }
    // Newest failure first; pressing again walks every failing call (including multiple on one turn) and wraps.
    let pos = -1;
    if (activeTab === "session" && sessionState.focusedSpanIndex !== null) {
      pos = errs.findIndex((e) => e.turnIndex === selectedTurnIndex && e.spanIndex === sessionState.focusedSpanIndex);
    }
    pos = pos >= 0 ? (pos > 0 ? pos - 1 : errs.length - 1) : errs.length - 1;
    const target = errs[pos]!;
    openTurnInSession(target.turnIndex, "detail", target.spanIndex);
    showToast(`Turn ${store.turns[target.turnIndex]!.index} · ${target.display} (${errs.length - pos}/${errs.length}, newest first)`, frame);
  }

  function jumpToBust(frame: Frame): void {
    if (ensureFleetSessionLoaded(frame, "session") === "failed") return;
    const busts: number[] = [];
    for (let i = 0; i < store.turns.length; i++) if (store.turns[i]!.autopsy?.status === "bust") busts.push(i);
    if (busts.length === 0) {
      showToast("No cache busts in this session", frame);
      return;
    }
    let pos = busts.indexOf(selectedTurnIndex);
    pos = activeTab === "session" && pos >= 0 ? (pos > 0 ? pos - 1 : busts.length - 1) : busts.length - 1;
    const target = busts[pos]!;
    openTurnInSession(target, "diff");
    showToast(`Turn ${store.turns[target]!.index} · cache bust ${busts.length - pos} of ${busts.length}, newest first`, frame);
  }

  function copyHandoff(frame: Frame): void {
    if (ensureFleetSessionLoaded(frame, activeTab === "overview" ? "session" : activeTab) === "failed") return;
    if (store.turns.length === 0) {
      showToast("Nothing to hand off yet", frame);
      return;
    }
    const a = derived().analytics;
    const md = buildHandoff(store, a);
    frame.copy(md);
    showToast(`Copied fresh-thread handoff (${md.split("\n").length} lines)`, frame);
  }

  function copyCurl(frame: Frame): void {
    const t = store.turns[selectedTurnIndex];
    if (!t) return;
    const curl = buildCurlForTurn(t, store.proxyPort);
    if (curl) {
      frame.copy(curl);
      showToast(`Copied Turn ${t.index} cURL`, frame);
    } else {
      showToast(`Turn ${t.index} has no captured HTTP request`, frame);
    }
  }

  function runExport(frame: Frame): void {
    const target = opts.onExportPath ? opts.onExportPath() : `.vrel/vrel-trace-${Date.now()}.vrel.json`;
    try {
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      exportBundle(store, target);
      showToast(`Exported ${target}`, frame);
    } catch {
      showToast("Export failed (check write permissions)", frame);
    }
  }

  function runFinding(f: SessionFinding, frame: Frame): void {
    if (f.shortcut === "c") {
      copyHandoff(frame);
    } else if (f.turnIndex !== undefined && f.turnIndex >= 0) {
      openTurnInSession(f.turnIndex, f.shortcut === "b" ? "diff" : "detail");
    } else if (f.shortcut === "x") {
      jumpToError(frame);
    } else if (f.shortcut === "b") {
      jumpToBust(frame);
    } else {
      switchTab("session");
    }
  }

  function runInspectorAction(id: InspectorAction, frame: Frame): void {
    if (id === "copy") copyHandoff(frame);
    else if (id === "curl") copyCurl(frame);
    else if (id === "export") runExport(frame);
    else setMode(id);
  }

  // --- Audit event stream ---
  function auditList(): SessionEvent[] {
    const list = visibleEvents(derived().events, auditState);
    syncAuditSelection(auditState, list);
    return list;
  }

  function moveAudit(delta: number): void {
    const list = auditList();
    if (list.length === 0) return;
    auditState.selectedIndex = Math.max(0, Math.min(list.length - 1, auditState.selectedIndex + delta));
    auditState.selectedId = list[auditState.selectedIndex]!.id;
  }

  function setAuditFilter(filter: EventFilter): void {
    auditState.filter = auditState.filter === filter && filter !== "all" ? "all" : filter;
    auditState.selectedIndex = 0;
    auditState.selectedId = "";
    auditState.scrollOffset = 0;
  }

  function openAuditEvent(e: SessionEvent | undefined, frame: Frame): void {
    if (!e) return;
    if (e.turnIndex < 0) {
      showToast("This event is not tied to a turn", frame);
      return;
    }
    openTurnInSession(e.turnIndex, e.kind === "bust" ? "diff" : "detail", e.spanIndex >= 0 ? e.spanIndex : null);
    showToast(`Turn ${e.turnNumber} · ${e.label}`, frame);
  }

  function heaviestItems(): NonNullable<SessionAnalytics["context"]>["heaviest"] {
    return derived().analytics.context?.heaviest ?? [];
  }

  /**
   * Whether the HEAVIEST list still has the keys. A reload can shorten or empty it: the selection is clamped, and an
   * empty list hands the arrows back to the events.
   */
  function heavyFocused(): boolean {
    if (!auditState.heavyFocus) return false;
    const n = heaviestItems().length;
    if (n === 0) {
      auditState.heavyFocus = false;
      auditState.heavySelected = 0;
      return false;
    }
    auditState.heavySelected = Math.max(0, Math.min(n - 1, auditState.heavySelected));
    return true;
  }

  function moveHeavy(delta: number): void {
    const n = heaviestItems().length;
    if (n === 0) return;
    auditState.heavySelected = Math.max(0, Math.min(n - 1, auditState.heavySelected + delta));
  }

  function openHeavyItem(index: number, frame: Frame): void {
    const d = derived();
    const item = d.analytics.context?.heaviest[index];
    if (!item) return;
    const turn = contextItemTurn(item, d.contextView);
    const idx = turn.loaded ? store.turns.findIndex((t) => t.index === item.turn - d.contextView.offset) : -1;
    if (idx < 0) {
      showToast(`${turn.label === "early" ? "That item" : turn.label} is before the loaded turns; vrel inspect has the whole session`, frame);
      return;
    }
    openTurnInSession(idx, "detail");
    showToast(`${turn.label} · ${item.label ? item.label : "context item"}`, frame);
  }

  function openSessionModal(): void {
    clearToast();
    sessionSnapshot = opts.sessions ? opts.sessions() : [];
    modalMode = "sessions";
    modalQuery = "";
    modalSelected = 0;
  }

  function closeModal(): void {
    modalMode = "none";
    modalQuery = "";
    sessionSnapshot = [];
  }

  function getCommands(): PaletteCommand[] {
    const tabs = visibleTabs();
    const keyOf = (id: TabId): string => tabs.find((t) => t.id === id)?.key ?? "";
    const cmds: PaletteCommand[] = [
      { id: "jump-error", label: "Jump to next error (exact failing command and output)", shortcut: "x", run: (f) => jumpToError(f) },
      { id: "jump-bust", label: "Jump to next prompt-cache bust", shortcut: "b", run: (f) => jumpToBust(f) },
      { id: "copy-handoff", label: "Copy fresh-thread handoff (redacted markdown)", shortcut: "c", run: (f) => copyHandoff(f) },
      { id: "tab-session", label: "Open Session debugger (turn feed + inspector)", shortcut: keyOf("session"), run: (f) => enterTab("session", f) },
      { id: "tab-audit", label: "Open Audit (diagnosis, re-sent tokens, event stream)", shortcut: keyOf("audit"), run: (f) => enterTab("audit", f) },
      { id: "mode-detail", label: "Inspector: Detail", shortcut: "d", run: (f) => { if (enterTab("session", f)) setMode("detail"); } },
      { id: "mode-diff", label: "Inspector: Cache Diff", shortcut: "p", run: (f) => { if (enterTab("session", f)) setMode("diff"); } },
      { id: "mode-wire", label: "Inspector: Raw Wire (redacted)", shortcut: "m", run: (f) => { if (enterTab("session", f)) setMode("wire"); } },
      {
        id: "toggle-theme",
        label: `Switch Theme (${palette.name === "obsidian" ? "Paper Light" : "Obsidian Dark"})`,
        shortcut: "t",
        run: (frame) => {
          palette = palette.name === "obsidian" ? PAPER : OBSIDIAN;
          showToast(`Theme: ${palette.name}`, frame);
        },
      },
      {
        id: "toggle-unit",
        label: unit === "tokens" ? "Show est. API cost ($)" : "Show tokens",
        shortcut: "$",
        run: (frame) => toggleUnit(frame),
      },
      { id: "copy-curl", label: "Copy selected turn as cURL", shortcut: "y", run: (f) => copyCurl(f) },
      { id: "export-bundle", label: "Export portable trace (.vrel.json)", shortcut: "E", run: (f) => runExport(f) },
    ];
    if (opts.fleet) cmds.splice(3, 0, { id: "tab-fleet", label: "Open Fleet (all local sessions)", shortcut: "1", run: () => switchTab("overview") });
    if (opts.sessions && opts.onSelectSession) {
      cmds.unshift({ id: "switch-session", label: "Switch local session (Claude, Codex, Gemini)", shortcut: "s", run: () => openSessionModal() });
    }
    return cmds;
  }

  function filteredCommands(): PaletteCommand[] {
    const all = getCommands();
    if (!modalQuery.trim()) return all;
    const q = modalQuery.toLowerCase();
    return all.filter((c) => c.label.toLowerCase().includes(q) || c.id.includes(q));
  }

  function filteredSessions(): SessionChoice[] {
    if (!modalQuery.trim()) return sessionSnapshot;
    const q = modalQuery.toLowerCase();
    return sessionSnapshot.filter((s) => s.label.toLowerCase().includes(q) || s.meta.toLowerCase().includes(q) || (s.keywords ?? "").includes(q));
  }

  function fleetHeaderLabel(shown: number): string {
    const found = opts.fleetSummary?.();
    const total = found ? found.found.reduce((n, k) => n + k.sessions + k.subagents, 0) : 0;
    return total > shown ? `● Fleet (${shown} of ${total.toLocaleString("en-US")})` : `● Fleet (${shown} sessions)`;
  }

  function drawHeader(frame: Frame, rect: Rect): void {
    paint(frame, rect, { bg: palette.bg });
    tabHitBoxes = [];
    let x = rect.x + 1;
    x = text(frame, x, rect.y, " vrel ", { fg: palette.bg, bg: palette.accent, bold: true }, rect);
    x = text(frame, x, rect.y, "  ", { bg: palette.bg }, rect);
    const isLive = store.mode === "live";
    const fleetRows = opts.fleet ? opts.fleet() : [];
    const sessionLabel = activeTab === "overview"
      ? fleetHeaderLabel(fleetRows.length)
      : isLive && store.proxyPort > 0
        ? `● ${store.sessionName} :${store.proxyPort}`
        : `● ${store.sessionName}`;
    x = text(frame, x, rect.y, truncate(sessionLabel, Math.min(30, Math.max(12, Math.floor(rect.columns * 0.22)))), {
      fg: isLive || activeTab === "overview" ? palette.mint : palette.muted,
      bg: palette.bg,
      bold: isLive || activeTab === "overview",
    }, rect);
    x = text(frame, x, rect.y, "  ", { bg: palette.bg }, rect);
    for (const tab of visibleTabs()) {
      const active = activeTab === tab.id;
      const x0 = x;
      x = text(frame, x, rect.y, ` ${tab.key} ${tab.label} `, active ? { fg: palette.bg, bg: palette.accent, bold: true } : { fg: palette.muted, bg: palette.bg }, rect);
      tabHitBoxes.push({ id: tab.id, x0, x1: x - 1, y: rect.y });
      x = text(frame, x, rect.y, " ", { bg: palette.bg }, rect);
    }
    let right = "[Ctrl+K]";
    let alert = false;
    if (activeTab !== "overview") {
      const a = derived().analytics;
      const parts: string[] = [];
      if (a.errorCount > 0) parts.push(`✕ ${a.errorCount} err`);
      if (a.bustCount > 0) parts.push(`⚡ ${a.bustCount} bust`);
      alert = parts.length > 0;
      const spend = unit === "tokens"
        ? `${fmtTokShort(a.totalInputTokens + a.totalOutputTokens)} tok`
        : a.totalCostUsd === 0 && a.unpricedTurns > 0 ? "unpriced" : `$${a.totalCostUsd.toFixed(2)}`;
      right = `${alert ? parts.join(" · ") : `${store.turns.length} turns`} · ${spend}   [Ctrl+K]`;
    }
    const rx = rect.x + rect.columns - widthOf(right) - 1;
    if (rx > x + 1) text(frame, rx, rect.y, right, { fg: alert ? palette.coral : palette.muted, bg: palette.bg, bold: alert }, rect);
  }

  function drawFooter(frame: Frame, rect: Rect): void {
    paint(frame, rect, { bg: palette.bg });
    const esc = opts.fleet ? " · Esc fleet" : "";
    // Longest first; the last of each list fits 100 columns with room to spare, so a hint is never cut mid-word.
    const ladder = activeTab === "overview"
      ? [
          "↑/↓ select · Enter open · b busts · x err · l live · c/o/g agent · / search · r refresh · d demo · q quit · $ units",
          "↑/↓ select · Enter open · b busts · x err · l live · / search · r refresh · d demo · q quit · $ units",
          "↑/↓ select · Enter open · b busts · x err · / search · q quit · $ units",
          "Enter open · / search · q quit",
        ]
      : activeTab === "session"
        ? [
            `↑/↓ turn · j/k scroll · d/p/m view · x err · b bust · c handoff · a/e/B/w filter${esc} · q quit · $ units`,
            `↑/↓ turn · j/k scroll · d/p/m view · x err · b bust · c handoff${esc} · q quit · $ units`,
            `↑/↓ turn · j/k scroll · d/p/m view · x err · b bust${esc} · q quit`,
            "↑/↓ turn · q quit",
          ]
        : [
            `↑/↓ event · Enter open · h heaviest · a/e/B/T filter · / search · x err · b bust · c handoff${esc} · q quit · $ units`,
            `↑/↓ event · Enter open · h heaviest · a/e/B/T filter · / search · c handoff${esc} · q quit · $ units`,
            `↑/↓ event · Enter open · h heaviest · / search${esc} · q quit · $ units`,
            "↑/↓ event · Enter open · q quit",
          ];
    const showToastNow = toastText.length > 0 && (frame.time === 0 || frame.time <= toastUntil);
    const toastMsg = showToastNow ? ` ${toastText} ` : "";
    const reserved = showToastNow ? widthOf(toastMsg) + 3 : 2;
    const room = Math.max(10, rect.columns - reserved);
    const hints = ladder.find((h) => widthOf(h) <= room) ?? "";
    if (hints) text(frame, rect.x + 1, rect.y, hints, { fg: palette.faint, bg: palette.bg }, rect);
    if (showToastNow) {
      const tx = Math.max(rect.x + 2, rect.x + rect.columns - widthOf(toastMsg) - 1);
      text(frame, tx, rect.y, toastMsg, { fg: palette.bg, bg: palette.mint, bold: true }, rect);
    }
  }

  function drawModalOverlay(frame: Frame): void {
    const isSessions = modalMode === "sessions";
    const items = isSessions
      ? filteredSessions().map((s) => ({ label: s.label, right: s.meta ?? "" }))
      : filteredCommands().map((c) => ({ label: c.label, right: c.shortcut ? `[${c.shortcut}]` : "" }));
    const w = Math.min(76, Math.max(40, frame.rect.columns - 10));
    const h = Math.min(frame.rect.rows - 4, Math.max(8, items.length + 5));
    const modal = center(frame.rect, w, h);
    paint(frame, modal, { bg: palette.surfaceAlt });
    text(frame, modal.x, modal.y, "▀".repeat(modal.columns), { fg: palette.accent, bg: palette.surfaceAlt }, modal);
    text(frame, modal.x + 2, modal.y + 1, isSessions ? "SWITCH SESSION · Esc to close" : "COMMAND PALETTE · Esc to close", { fg: palette.accent, bg: palette.surfaceAlt, bold: true }, modal);
    let ix = text(frame, modal.x + 2, modal.y + 2, "› ", { fg: palette.accent, bg: palette.surfaceAlt, bold: true }, modal);
    const displayQ = modalQuery.length > 0 ? modalQuery : isSessions ? "Filter Claude, Codex, Gemini..." : "Type a command...";
    ix = text(frame, ix, modal.y + 2, truncate(displayQ, modal.columns - 6), { fg: modalQuery.length > 0 ? palette.fgBright : palette.muted, bg: palette.surfaceAlt }, modal);
    frame.cursor = { x: modalQuery.length > 0 ? Math.min(modal.x + modal.columns - 3, ix) : modal.x + 4, y: modal.y + 2 };
    text(frame, modal.x + 2, modal.y + 3, "─".repeat(Math.max(1, modal.columns - 4)), { fg: palette.border, bg: palette.surfaceAlt }, modal);
    if (modalSelected >= items.length) modalSelected = Math.max(0, items.length - 1);
    const visible = Math.max(1, modal.rows - 5);
    const startIdx = items.length > visible ? Math.max(0, Math.min(modalSelected - Math.floor(visible / 2), items.length - visible)) : 0;
    if (items.length > visible) {
      const counter = `${modalSelected + 1}/${items.length}`;
      text(frame, modal.x + modal.columns - counter.length - 2, modal.y + 1, counter, { fg: palette.muted, bg: palette.surfaceAlt }, modal);
    }
    for (let row = 0; row < Math.min(visible, items.length - startIdx); row++) {
      const idx = startIdx + row;
      const item = items[idx]!;
      const y = modal.y + 4 + row;
      const isSel = idx === modalSelected;
      const bg = isSel ? palette.accentBg : palette.surfaceAlt;
      paint(frame, { x: modal.x + 1, y, columns: modal.columns - 2, rows: 1 }, { bg });
      text(frame, modal.x + 2, y, truncate(`${isSel ? "▸ " : "  "}${item.label}`, Math.max(10, modal.columns - widthOf(item.right) - 6)), { fg: isSel ? palette.fgBright : palette.fg, bg, bold: isSel }, modal);
      if (item.right) text(frame, modal.x + modal.columns - widthOf(item.right) - 2, y, item.right, { fg: palette.muted, bg }, modal);
    }
  }

  function inRect(r: Rect, x: number, y: number): boolean {
    return x >= r.x && x < r.x + r.columns && y >= r.y && y < r.y + r.rows;
  }

  function handleMouse(key: Key, frame: Frame): boolean {
    const m = key.mouse!;
    if (m.action === "press" && m.button === "left") {
      if (modalMode !== "none") return true;
      for (const box of tabHitBoxes) {
        if (m.y === box.y && m.x >= box.x0 && m.x <= box.x1) {
          enterTab(box.id, frame);
          return true;
        }
      }
      if (activeTab === "overview") {
        for (const fb of overviewState.filterHitBoxes) {
          if (m.y === fb.y && m.x >= fb.x0 && m.x <= fb.x1) {
            overviewState.filter = fb.filter;
            overviewState.selectedIndex = 0;
            overviewState.selectedId = "";
            overviewState.scrollOffset = 0;
            return true;
          }
        }
        for (const rb of overviewState.rowHitBoxes) {
          if (m.y !== rb.y) continue;
          const rows = opts.fleet ? filterFleetRows(opts.fleet(), overviewState) : [];
          const target = rows.find((r) => r.id === rb.id) ?? rows[rb.index];
          if (target) {
            // A single click selects; a second click on the same row within 450ms opens it.
            const now = Date.now();
            const isDouble = lastFleetClick.id === target.id && now - lastFleetClick.at <= 450;
            overviewState.selectedIndex = rb.index;
            overviewState.selectedId = target.id;
            lastFleetClick = isDouble ? { id: "", at: 0 } : { id: target.id, at: now };
            if (isDouble) openSessionById(target.id, target.label, frame, "session");
          }
          return true;
        }
      } else if (activeTab === "session") {
        for (const fb of sessionState.filterHitBoxes) {
          if (m.y === fb.y && m.x >= fb.x0 && m.x <= fb.x1) {
            setFeedFilter(fb.filter);
            return true;
          }
        }
        for (const ab of sessionState.actionHitBoxes) {
          if (m.y === ab.y && m.x >= ab.x0 && m.x <= ab.x1) {
            runInspectorAction(ab.id, frame);
            return true;
          }
        }
        for (const row of sessionState.feedRows) {
          if (m.y === row.y && m.x >= row.x0 && m.x <= row.x1) {
            selectTurn(row.turnIndex);
            return true;
          }
        }
      } else {
        for (const fb of auditState.filterHitBoxes) {
          if (m.y === fb.y && m.x >= fb.x0 && m.x <= fb.x1) {
            setAuditFilter(fb.filter);
            return true;
          }
        }
        for (const row of auditState.eventRows) {
          if (m.y === row.y && m.x >= row.x0 && m.x <= row.x1) {
            const list = auditList();
            auditState.selectedIndex = row.index;
            auditState.selectedId = row.id;
            openAuditEvent(list[row.index], frame);
            return true;
          }
        }
        for (const hb of auditState.heavyRows) {
          if (m.y === hb.y && m.x >= hb.x0 && m.x <= hb.x1) {
            auditState.heavyFocus = true;
            auditState.heavySelected = hb.index;
            openHeavyItem(hb.index, frame);
            return true;
          }
        }
        for (const fb of auditState.findingHitBoxes) {
          if (m.y >= fb.y0 && m.y <= fb.y1 && m.x >= fb.x0 && m.x <= fb.x1) {
            runFinding(fb.finding, frame);
            return true;
          }
        }
      }
      return false;
    }
    if (m.action === "scroll-down" || m.action === "scroll-up") {
      const delta = m.action === "scroll-down" ? 1 : -1;
      if (modalMode !== "none") return true;
      if (activeTab === "overview") moveOverviewSelection(delta);
      else if (activeTab === "session") {
        if (inRect(sessionState.inspectorRect, m.x, m.y)) scrollBody(delta * 3);
        else moveFeed(delta);
      } else if (inRect(auditState.streamRect, m.x, m.y)) moveAudit(delta);
      return true;
    }
    return false;
  }

  function handleKey(key: Key, frame: Frame): boolean {
    if (key.name === "mouse" && key.mouse) return handleMouse(key, frame);

    if (modalMode !== "none") {
      if (key.name === "escape" || matchesShortcut(key, "ctrl+k")) {
        closeModal();
        return true;
      }
      const count = modalMode === "sessions" ? filteredSessions().length : filteredCommands().length;
      if (key.name === "up") {
        modalSelected = Math.max(0, modalSelected - 1);
        return true;
      }
      if (key.name === "down") {
        modalSelected = Math.min(Math.max(0, count - 1), modalSelected + 1);
        return true;
      }
      if (key.name === "enter") {
        if (modalMode === "sessions") {
          const chosen = filteredSessions()[modalSelected];
          closeModal();
          if (chosen) openSessionById(chosen.id, chosen.label, frame, activeTab === "overview" ? "session" : activeTab);
        } else {
          const chosen = filteredCommands()[modalSelected];
          closeModal();
          if (chosen) chosen.run(frame);
        }
        return true;
      }
      if (key.name === "backspace") {
        modalQuery = modalQuery.slice(0, -1);
        modalSelected = 0;
        return true;
      }
      if (key.name === "char" && !key.ctrl && !key.alt && key.text.length === 1) {
        modalQuery += key.text;
        modalSelected = 0;
      }
      return true;
    }

    if (activeTab === "overview" && overviewState.typingQuery) {
      if (key.name === "escape") {
        overviewState.typingQuery = false;
        overviewState.query = "";
        overviewState.selectedIndex = 0;
      } else if (key.name === "enter") {
        overviewState.typingQuery = false;
      } else if (key.name === "backspace") {
        overviewState.query = overviewState.query.slice(0, -1);
        overviewState.selectedIndex = 0;
      } else if (key.name === "char" && !key.ctrl && !key.alt && key.text.length === 1) {
        overviewState.query += key.text;
        overviewState.selectedIndex = 0;
      }
      return true;
    }

    if (activeTab === "audit" && auditState.typingQuery) {
      if (key.name === "escape") {
        auditState.typingQuery = false;
        auditState.query = "";
      } else if (key.name === "enter") {
        auditState.typingQuery = false;
      } else if (key.name === "backspace") {
        auditState.query = auditState.query.slice(0, -1);
      } else if (key.name === "char" && !key.ctrl && !key.alt && key.text.length === 1) {
        auditState.query += key.text;
      }
      auditState.selectedIndex = 0;
      auditState.selectedId = "";
      auditState.scrollOffset = 0;
      return true;
    }

    if (matchesShortcut(key, "ctrl+k")) {
      clearToast();
      modalMode = "commands";
      modalQuery = "";
      modalSelected = 0;
      return true;
    }

    if (key.name === "char" && !key.ctrl && !key.alt) {
      const ch = key.text;
      if (ch === "q") {
        opts.onQuit?.();
        return true;
      }
      const tab = visibleTabs().find((t) => t.key === ch);
      if (tab) {
        enterTab(tab.id, frame);
        return true;
      }
      if (ch === "t") {
        palette = palette.name === "obsidian" ? PAPER : OBSIDIAN;
        showToast(`Theme: ${palette.name}`, frame);
        return true;
      }
      if (ch === "$") {
        toggleUnit(frame);
        return true;
      }
      if (ch === "s" && opts.sessions && opts.onSelectSession) {
        openSessionModal();
        return true;
      }

      if (activeTab === "overview") {
        const setFilter = (f: FleetFilter): void => {
          overviewState.filter = overviewState.filter === f && f !== "all" ? "all" : f;
          if (f === "all") overviewState.query = "";
          overviewState.selectedIndex = 0;
          overviewState.selectedId = "";
          overviewState.scrollOffset = 0;
        };
        if (ch === "a") setFilter("all");
        else if (ch === "l") setFilter("live");
        else if (ch === "b") setFilter("busts");
        else if (ch === "x") setFilter("errors");
        else if (ch === "c") setFilter("claude");
        else if (ch === "o") setFilter("codex");
        else if (ch === "g") setFilter("gemini");
        else if (ch === "/") overviewState.typingQuery = true;
        else if (ch === "j") moveOverviewSelection(1);
        else if (ch === "k") moveOverviewSelection(-1);
        else if (ch === "d") openSessionById("__demo__", "built-in demo", frame, "session");
        else if (ch === "r" && opts.onRefreshFleet) {
          opts.onRefreshFleet();
          showToast("Refreshed local sessions", frame);
        } else return false;
        return true;
      }

      if (ch === "x") {
        jumpToError(frame);
        return true;
      }
      if (ch === "b") {
        jumpToBust(frame);
        return true;
      }
      if (ch === "c") {
        copyHandoff(frame);
        return true;
      }
      if (ch === "y") {
        copyCurl(frame);
        return true;
      }
      if (ch === "E") {
        runExport(frame);
        return true;
      }
      if (ch === "/" && activeTab === "audit") {
        auditState.typingQuery = true;
        return true;
      }
      if (ch === "/") {
        clearToast();
        modalMode = "commands";
        modalQuery = "";
        modalSelected = 0;
        return true;
      }

      if (activeTab === "session") {
        if (ch === "d") setMode("detail");
        else if (ch === "p") setMode("diff");
        else if (ch === "m") setMode(sessionState.mode === "wire" ? "detail" : "wire");
        else if (ch === "a") setFeedFilter("all");
        else if (ch === "e") setFeedFilter("err");
        else if (ch === "B") setFeedFilter("bust");
        else if (ch === "w") setFeedFilter("slow");
        else if (ch === "f") {
          const order: TurnFilter[] = ["all", "err", "bust", "slow"];
          setFeedFilter(order[(order.indexOf(sessionState.filter) + 1) % order.length]!);
        } else if (ch === "j") scrollBody(2);
        else if (ch === "k") scrollBody(-2);
        else if (ch === "[") selectTurn(selectedTurnIndex - 1);
        else if (ch === "]") selectTurn(selectedTurnIndex + 1);
        else return false;
        return true;
      }

      if (activeTab === "audit") {
        if (ch === "h") {
          auditState.heavyFocus = !auditState.heavyFocus && heaviestItems().length > 0;
          return true;
        }
        if ((ch === "j" || ch === "k") && heavyFocused()) {
          moveHeavy(ch === "j" ? 1 : -1);
          return true;
        }
        if (ch === "a") setAuditFilter("all");
        else if (ch === "e") setAuditFilter("err");
        else if (ch === "B") setAuditFilter("bust");
        else if (ch === "T") setAuditFilter("tools");
        else if (ch === "f") {
          const order: EventFilter[] = ["all", "err", "bust", "tools"];
          setAuditFilter(order[(order.indexOf(auditState.filter) + 1) % order.length]!);
        } else if (ch === "j") moveAudit(1);
        else if (ch === "k") moveAudit(-1);
        else return false;
        return true;
      }
      return false;
    }

    if (key.name === "escape") {
      if (activeTab === "overview" && (overviewState.query || overviewState.filter !== "all")) {
        overviewState.query = "";
        overviewState.filter = "all";
        overviewState.selectedIndex = 0;
        overviewState.selectedId = "";
        overviewState.scrollOffset = 0;
        return true;
      }
      if (activeTab === "audit" && auditState.heavyFocus) {
        auditState.heavyFocus = false;
        return true;
      }
      if (activeTab === "audit" && auditState.query) {
        auditState.query = "";
        return true;
      }
      if (opts.fleet && activeTab !== "overview") {
        switchTab("overview");
        return true;
      }
      return false;
    }
    if (key.name === "tab") {
      const tabs = visibleTabs();
      const idx = tabs.findIndex((t) => t.id === activeTab);
      const step = key.shift ? tabs.length - 1 : 1;
      enterTab(tabs[(idx + step) % tabs.length]!.id, frame);
      return true;
    }
    if (key.name === "up" || key.name === "down") {
      const delta = key.name === "down" ? 1 : -1;
      if (activeTab === "overview") moveOverviewSelection(delta);
      else if (activeTab === "session") moveFeed(delta);
      else if (heavyFocused()) moveHeavy(delta);
      else moveAudit(delta);
      return true;
    }
    if (key.name === "pageup" || key.name === "pagedown") {
      const sign = key.name === "pagedown" ? 1 : -1;
      if (activeTab === "session") scrollBody(sign * sessionState.bodyPage);
      else if (activeTab === "audit") moveAudit(sign * auditState.pageRows);
      else moveOverviewSelection(sign * 10);
      return true;
    }
    if (key.name === "home" || key.name === "end") {
      if (activeTab === "session") {
        const visible = visibleTurnIndexes(store, sessionState.filter);
        const target = key.name === "home" ? visible[0] : visible.at(-1);
        if (target !== undefined) selectTurn(target);
      } else if (activeTab === "audit") {
        moveAudit(key.name === "home" ? -1e9 : 1e9);
      }
      return true;
    }
    if (key.name === "enter") {
      if (activeTab === "overview") {
        const rows = opts.fleet ? filterFleetRows(opts.fleet(), overviewState) : [];
        syncOverviewSelection(overviewState, rows);
        const chosen = rows[overviewState.selectedIndex];
        if (chosen) {
          if (chosen.id === activeSessionId) switchTab("session");
          else openSessionById(chosen.id, chosen.label, frame, "session");
        }
        return true;
      }
      if (activeTab === "audit" && heavyFocused()) {
        openHeavyItem(auditState.heavySelected, frame);
        return true;
      }
      if (activeTab === "audit") {
        const list = auditList();
        openAuditEvent(list[auditState.selectedIndex], frame);
        return true;
      }
      return false;
    }
    if ((key.name === "left" || key.name === "right") && activeTab === "session") {
      const modes: InspectorMode[] = ["detail", "diff", "wire"];
      const idx = modes.indexOf(sessionState.mode);
      const next = modes[(idx + (key.name === "right" ? 1 : modes.length - 1)) % modes.length]!;
      setMode(next);
      return true;
    }
    return false;
  }

  function followLive(): void {
    if (store.mode !== "live") return;
    const latestId = store.turns.at(-1)?.id ?? "";
    if (latestId !== lastLatestTurnId) {
      const wasAtLatest = lastLatestTurnId === "" || selectedTurnId === lastLatestTurnId;
      lastLatestTurnId = latestId;
      if (store.turns.length > 0) {
        if (wasAtLatest) selectTurn(store.turns.length - 1);
        else {
          const pinned = store.turns.findIndex((t) => t.id === selectedTurnId);
          if (pinned >= 0) selectedTurnIndex = pinned;
          else selectTurn(0);
        }
      }
    } else if (store.turns.length > 0 && store.turns[selectedTurnIndex]?.id !== selectedTurnId) {
      const pinned = store.turns.findIndex((t) => t.id === selectedTurnId);
      if (pinned >= 0) selectedTurnIndex = pinned;
      else selectTurn(store.turns.length - 1);
    }
  }

  function view(frame: Frame): void {
    followLive();
    if (selectedTurnIndex >= store.turns.length) selectTurn(store.turns.length - 1);
    frame.theme = palette.tuiTheme;
    paint(frame, frame.rect, { bg: palette.bg });
    const [headerRect, bodyRect, footerRect] = split(frame.rect, "rows", [1, -1, 1], 0);
    drawHeader(frame, headerRect!);
    const stage: Rect = { x: bodyRect!.x + 1, y: bodyRect!.y, columns: Math.max(20, bodyRect!.columns - 2), rows: Math.max(4, bodyRect!.rows) };
    surface.begin(frame.rect.columns, frame.rect.rows, palette.hexBg);

    if (activeTab === "overview") {
      const fleetRows = opts.fleet ? opts.fleet() : [];
      const discovery = opts.fleetSummary?.();
      const layout = paintOverviewSurface(surface, stage, fleetRows, palette, unit, discovery);
      surface.flush(frame, stage);
      drawOverviewOverlay(frame, layout, fleetRows, overviewState, activeSessionId, palette, unit, discovery);
    } else if (store.turns.length === 0) {
      surface.card(stage, palette.hexSurface, palette.hexBg, palette.hexAccent);
      if (palette.name === "obsidian") surface.glow(stage.x + 20, stage.y * 2 + 8, 28, 10, palette.hexAccent, 0.16, stage);
      surface.flush(frame, stage);
      const sx = stage.x + 4;
      const sy = stage.y + 2;
      const bg = palette.surface;
      text(frame, sx, sy, "READY FOR LIVE TRAFFIC", { fg: palette.accent, bg, bold: true }, stage);
      text(frame, sx, sy + 2, "Point any coding agent or local OpenTelemetry exporter at vrel:", { fg: palette.fgBright, bg }, stage);
      text(frame, sx, sy + 4, `ANTHROPIC_BASE_URL=http://127.0.0.1:${store.proxyPort}/anthropic claude`, { fg: palette.accent, bg }, stage);
      text(frame, sx, sy + 5, `OPENAI_BASE_URL=http://127.0.0.1:${store.proxyPort}/openai/v1 codex`, { fg: palette.accent, bg }, stage);
      text(frame, sx, sy + 6, `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:${store.proxyPort}`, { fg: palette.mint, bg }, stage);
      text(frame, sx, sy + 8, "Turns appear in the Session feed as they arrive, newest at the top.", { fg: palette.muted, bg }, stage);
    } else if (activeTab === "session") {
      const d = derived();
      const turn = store.turns[selectedTurnIndex];
      const layout = computeSessionLayout(stage, turn);
      paintSessionSurface(surface, layout, turn, palette);
      surface.flush(frame, stage);
      drawSessionOverlay(frame, layout, {
        store,
        selectedIndex: selectedTurnIndex,
        summaries: d.summaries,
        contextWindow: d.analytics.contextWindow,
        unit,
      }, sessionState, palette);
    } else {
      const d = derived();
      const layout = computeAuditLayout(stage, d.analytics);
      paintAuditSurface(surface, layout, d.analytics, palette, unit);
      surface.flush(frame, stage);
      drawAuditOverlay(frame, layout, d.analytics, d.events, auditState, palette, unit, d.contextView);
    }

    drawFooter(frame, footerRect!);
    if (modalMode !== "none") drawModalOverlay(frame);
  }

  return {
    options: { view, keys: handleKey, theme: palette.tuiTheme, mouse: { motion: false } },
    getTab: () => activeTab,
    getSelectedTurnIndex: () => selectedTurnIndex,
    setSelectedTurnIndex: (idx: number) => selectTurn(idx),
    setTab: (tab: TabId) => switchTab(tab),
    setStore,
    updateStore,
    showToast: (msg: string) => showToast(msg),
    getInspectorMode: () => sessionState.mode,
    getUnit: () => unit,
    /** The open session's analytics as the Audit tab shows them, including the merged whole-session context. */
    getAnalytics: () => derived().analytics,
    capturingInput: () => modalMode !== "none" ||
      (activeTab === "overview" && overviewState.typingQuery) ||
      (activeTab === "audit" && auditState.typingQuery),
  };
}
