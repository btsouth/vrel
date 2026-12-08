import assert from "node:assert/strict";
import { test } from "node:test";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestApp } from "tui";
import { createAgent } from "tui/agent";
import { AGENT_NAVIGATION_KEYS, agentAllows } from "../src/agent-policy.ts";
import { attachAutopsies } from "../src/cache-diff.ts";
import { createDemoStore } from "../src/demo-data.ts";
import { BUST_CAUSE_FIX, buildHandoff, fmtTokens } from "../src/insight.ts";
import { computeSessionAnalytics, countDiscovered, pickFleetSessions, type FleetSessionRow } from "../src/stats.ts";
import type { SessionAgent } from "../src/sessions.ts";
import { fmtTokShort } from "../src/ui/units.ts";
import type { Span, Turn, VrelStore, WireMessage } from "../src/types.ts";
import { OBSIDIAN } from "../src/theme.ts";
import { createVrelUi } from "../src/ui/app.ts";

const screenOf = (app: { screen: () => string[] }): string => app.screen().join("\n");

function fleetRow(partial: Partial<FleetSessionRow> & { id: string; label: string }): FleetSessionRow {
  return {
    kind: "claude",
    agent: "claude-code",
    summary: "",
    mtimeMs: Date.now() - 10_000,
    turns: 1,
    truncatedTurns: 0,
    costUsd: 0.1,
    savedUsd: 0.5,
    unpricedTurns: 0,
    inputTokens: 100_000,
    cachedTokens: 90_000,
    outputTokens: 2_000,
    wastedTokens: 0,
    hitRatio: 0.9,
    contextFillRatio: 0.1,
    bustCount: 0,
    toolErrors: 0,
    model: "claude-opus-5-5",
    ...partial,
  };
}

function toolSpan(base: Span, id: string, name: string, status: "ok" | "error", detail: string, startMs: number): Span {
  return { ...base, id, name, kind: "tool", status, detail, startMs, durationMs: 400 };
}

function toolMsg(name: string, args: string, result: string, toolCallId?: string): WireMessage {
  return { role: "tool", label: name, content: "", toolName: name, toolArgs: args, toolResult: result, toolCallId };
}

/** A transcript session: T1 ok, T2 has a passing and a failing sibling read_file plus a leaked key, T3 has a retry loop. */
function brokenSession(): VrelStore {
  const demo = createDemoStore();
  const base = demo.turns[1]!;
  const llm: Span = { ...base.spans[0]!, id: "llm", kind: "llm", status: "ok", startMs: 0, durationMs: 800 };
  const t = (index: number, extra: Partial<Turn>): Turn => ({
    ...base,
    id: `t${index}`,
    index,
    model: "gemini-flash-worker-agy",
    costUsd: 0,
    autopsy: { ...base.autopsy!, status: "hit", diffs: [] },
    rawRequestJson: "",
    rawResponseJson: "",
    requestHeaders: [],
    responseHeaders: [],
    spans: [llm],
    messages: [],
    ...extra,
  });
  const t1 = t(1, {
    spans: [llm, toolSpan(llm, "c1", "run_command", "ok", "ok", 900)],
    messages: [toolMsg("run_command", JSON.stringify({ command: "cd /repo && npm run lint" }), "ok", "c1")],
  });
  const t2 = t(2, {
    spans: [
      llm,
      toolSpan(llm, "ok-read", "read_file", "ok", "Showing lines 1-50 of ok.ts", 900),
      toolSpan(llm, "bad-read", "read_file", "error", "file does not exist: missing.ts", 1400),
    ],
    messages: [
      { role: "user", label: "User", content: "Deploy with key sk-ant-REALSECRETVALUE1234567890 please" },
      toolMsg("read_file", JSON.stringify({ file_path: "/repo/src/ok.ts" }), "Showing lines 1-50 of ok.ts", "ok-read"),
      toolMsg("read_file", JSON.stringify({ file_path: "/repo/src/missing.ts" }), "file does not exist: missing.ts", "bad-read"),
    ],
  });
  const fails = [0, 1, 2].map((i) => toolSpan(llm, `pt${i}`, "run_command", "error", "exit 1: FAIL test/a.test.ts", 900 + i * 500));
  const t3 = t(3, {
    spans: [llm, ...fails],
    messages: fails.map((s) => toolMsg("run_command", JSON.stringify({ command: "npm test" }), "exit 1: FAIL test/a.test.ts", s.id)),
  });
  return { ...demo, mode: "live", provenance: "transcript", proxyPort: 0, sessionName: "antigravity · broken", turns: [t1, t2, t3], logs: [] };
}

test("demo without a fleet has two tabs, starts on Session, and switches inspector modes", () => {
  const store = createDemoStore();
  const ui = createVrelUi({
    store,
    sessions: () => [
      { id: "__demo__", label: "demo · acme-billing", meta: "built-in" },
      { id: "real-1", label: "claude · toolport", meta: "claude · 24 KB" },
    ],
    onSelectSession: (id) => (id === "real-1" ? { ...createDemoStore(), sessionName: "claude · toolport" } : createDemoStore()),
  });
  const app = createTestApp({ ...ui.options, columns: 132, rows: 34 });
  const screen = () => screenOf(app);

  assert.equal(ui.getTab(), "session");
  assert.equal(store.turns[ui.getSelectedTurnIndex()]?.index, 5);
  let s = screen();
  assert.match(s, /1 Session/);
  assert.match(s, /2 Audit/);
  assert.doesNotMatch(s, /3 Audit|Fleet/);
  assert.match(s, /TURNS 6/);
  assert.match(s, /TURN 5 · 55\.4s · \+133k new · 0% cached/);
  assert.match(s, /d Detail/);
  assert.match(s, /⚡ CACHE BUST/);
  assert.doesNotMatch(s, /output tokens/);
  assert.doesNotMatch(s, /╭/);
  // Feed is newest first: T6 sits above T5.
  assert.ok(s.indexOf("T6 ") < s.indexOf("T5 "));

  app.press("p");
  assert.equal(ui.getInspectorMode(), "diff");
  assert.match(screen(), /PREFIX DIFF/);
  assert.match(screen(), /PREFIX DIFF · TURN 4 VS TURN 5/);
  assert.match(screen(), /cache-ttl +117,174 tokens cached +│ +0 read from cache/);
  assert.match(screen(), /✓ all 12 tool schemas \(13,870 tok\) matched/);
  app.press("m");
  assert.equal(ui.getInspectorMode(), "wire");
  app.press("d");
  assert.equal(ui.getInspectorMode(), "detail");

  app.press("2");
  assert.equal(ui.getTab(), "audit");
  s = screen();
  for (const label of ["CACHE HIT", "CONTEXT WINDOW", "CONTEXT GROWTH", "DIAGNOSIS & WHAT TO DO", "WHERE THE CONTEXT WENT", "HEAVIEST", "EVENT STREAM"]) {
    assert.match(s, new RegExp(label));
  }
  assert.doesNotMatch(s, /output tokens/);
  const tab = app.find("1 Session");
  assert.ok(tab);
  app.click(tab.x, tab.y);
  assert.equal(ui.getTab(), "session");

  app.press("ctrl+k");
  assert.match(screen(), /COMMAND PALETTE/i);
  app.type("switch theme");
  app.press("enter");
  assert.match(screen(), /Theme: paper/i);

  app.press("s");
  assert.match(screen(), /SWITCH SESSION/i);
  app.type("toolport");
  app.press("enter");
  assert.match(screen(), /claude · toolport/);

  app.resize(76, 24);
  assert.equal(app.screen().length, 24);
  assert.doesNotMatch(screen(), /\bNaN\b|\bInfinity\b/);
});

test("session feed moves visually, filters, and the body scrolls by key and wheel", () => {
  const store = createDemoStore();
  const ui = createVrelUi({ store, initialTurnIndex: 2 });
  const app = createTestApp({ ...ui.options, columns: 132, rows: 34 });
  assert.equal(ui.getSelectedTurnIndex(), 2);
  app.press("up");
  assert.equal(ui.getSelectedTurnIndex(), 3, "up moves to the row drawn above (newer)");
  app.press("down");
  app.press("down");
  assert.equal(ui.getSelectedTurnIndex(), 1, "down moves to the row drawn below (older)");

  app.press("e");
  assert.match(screenOf(app), /e ✕ Err 1/);
  assert.equal(store.turns[ui.getSelectedTurnIndex()]?.index, 5);
  app.press("e");
  app.press("B");
  assert.equal(store.turns[ui.getSelectedTurnIndex()]?.autopsy?.status, "bust");
  app.press("a");

  const tag = () => screenOf(app).match(/DETAIL · (\d+)\/(\d+)/);
  assert.ok(tag());
  const top = Number(tag()![1]);
  app.press("j");
  app.press("j");
  assert.ok(Number(tag()![1]) > top, "j scrolls the inspector body");
  const where = app.find("DETAIL ·");
  assert.ok(where);
  const before = Number(tag()![1]);
  app.wheel(where.x, where.y + 4, "down");
  assert.ok(Number(tag()![1]) > before, "the wheel over the inspector scrolls the body");
});

test("empty live serve screen shows the OpenAI v1 endpoint and follows ring-buffer evictions", () => {
  const store: VrelStore = {
    mode: "live",
    proxyPort: 4319,
    sessionName: "live-proxy",
    turns: [],
    logs: [],
    latencySamplesMs: [],
    p95SamplesMs: [],
  };
  const ui = createVrelUi({ store });
  const app = createTestApp({ ...ui.options, columns: 132, rows: 34 });
  assert.match(screenOf(app), /http:\/\/127\.0\.0\.1:4319\/openai\/v1/);
  assert.match(screenOf(app), /READY FOR LIVE TRAFFIC/);

  const template: Turn = createDemoStore().turns[0]!;
  for (let i = 1; i <= 202; i++) {
    store.turns.push({ ...template, id: `live-${i}`, index: i });
    if (store.turns.length > 200) store.turns.shift();
    app.frame.redraw();
    app.settle();
  }
  assert.equal(store.turns.length, 200);
  assert.equal(store.turns[ui.getSelectedTurnIndex()]?.id, "live-202");
});

test("session switcher scrolls past the viewport and huge turns render cleanly", () => {
  const store = createDemoStore();
  const longTurn = store.turns[0]!;
  longTurn.durationMs = 4_139_970;
  longTurn.spans = [longTurn.spans[0]!];
  longTurn.context.cachedTokens = 66_257_400;
  store.turns[4]!.autopsy!.wastedTokens = 1_250_000;
  const choices = Array.from({ length: 24 }, (_, i) => ({ id: `sess-${i + 1}`, label: `claude · project-${i + 1}`, meta: `${i + 1}m ago` }));
  let picked = "";
  const ui = createVrelUi({
    store,
    initialTurnIndex: 0,
    sessions: () => choices,
    onSelectSession: (id) => {
      picked = id;
      return null;
    },
  });
  const app = createTestApp({ ...ui.options, columns: 132, rows: 24 });
  const s = screenOf(app);
  assert.match(s, /1h9m/);
  assert.match(s, /66\.8M tok/);
  assert.doesNotMatch(s, /\bNaN\b|\bInfinity\b/);
  app.press("$");
  assert.match(screenOf(app), /66\.3M/);
  assert.doesNotMatch(screenOf(app), /\bNaN\b|\bInfinity\b/);
  app.press("$");

  app.press("s");
  for (let i = 0; i < 20; i++) app.press("down");
  assert.match(screenOf(app), /21\/24/);
  assert.match(screenOf(app), /▸ claude · project-21/);
  app.press("enter");
  assert.equal(picked, "sess-21");

  app.press("ctrl+k");
  app.type("prompt-cache bust");
  app.press("enter");
  assert.equal(ui.getSelectedTurnIndex(), 4);
  app.press("d");
  // With one failure above it, the bust section starts on the Detail's first page.
  assert.match(screenOf(app), /Re-sent: 1\.3M tokens that had been cached/);
  assert.doesNotMatch(screenOf(app), /\bNaN\b|\bInfinity\b/);
  app.press("pagedown");
  assert.match(screenOf(app), /DETAIL · \d+\/\d+/);
  assert.doesNotMatch(screenOf(app), /\bNaN\b|\bInfinity\b/);
});

test("live updateStore follows the newest turn and keeps a pinned turn and scroll", () => {
  const demo = createDemoStore();
  const initialStore: VrelStore = { ...demo, mode: "live", turns: demo.turns.slice(0, 6).map((t) => ({ ...t })) };
  let scanCalls = 0;
  let dynamicOrder = [
    { id: "/tmp/a.jsonl", label: "claude · alpha", meta: "1m ago · 10 KB" },
    { id: "/tmp/b.jsonl", label: "codex · beta", meta: "2m ago · 20 KB" },
  ];
  let selectedId = "";
  const ui = createVrelUi({
    store: initialStore,
    sessions: () => {
      scanCalls += 1;
      return dynamicOrder.slice();
    },
    onSelectSession: (id) => {
      selectedId = id;
      return null;
    },
  });
  const app = createTestApp({ ...ui.options, columns: 132, rows: 34 });
  assert.equal(ui.getSelectedTurnIndex(), 5);

  const turn7 = { ...demo.turns[5]!, id: "turn-7", index: 7 };
  ui.updateStore({ ...initialStore, turns: [...initialStore.turns, turn7] });
  app.frame.redraw();
  app.settle();
  assert.equal(ui.getSelectedTurnIndex(), 6);

  app.press("[");
  app.press("[");
  app.press("j");
  app.press("j");
  app.settle();
  assert.equal(ui.getSelectedTurnIndex(), 4);
  const tagBefore = screenOf(app).match(/DETAIL · \d+\/\d+/)?.[0];
  assert.ok(tagBefore);

  const turn8 = { ...demo.turns[5]!, id: "turn-8", index: 8 };
  ui.updateStore({ ...initialStore, turns: [...initialStore.turns, turn7, turn8] });
  app.frame.redraw();
  app.settle();
  assert.equal(ui.getSelectedTurnIndex(), 4);
  assert.equal(screenOf(app).match(/DETAIL · \d+\/\d+/)?.[0], tagBefore);

  app.press("s");
  assert.equal(scanCalls, 1);
  app.press("down");
  assert.equal(scanCalls, 1);
  dynamicOrder = [dynamicOrder[1]!, dynamicOrder[0]!];
  app.press("enter");
  assert.equal(scanCalls, 1);
  assert.equal(selectedId, "/tmp/b.jsonl");
});

test("fleet has three tabs, shows busts and errors, opens on Enter, and hides :0", () => {
  const demo = createDemoStore();
  const manyTurns = Array.from({ length: 120 }, (_, i) => ({ ...demo.turns[0]!, id: `turn-${i + 1}`, index: i + 1, durationMs: 12_400 }));
  const liveTranscript: VrelStore = { ...demo, mode: "live", provenance: "transcript", proxyPort: 0, sessionName: "antigravity · vrel", turns: manyTurns };
  const fleet = [
    fleetRow({ id: "/tmp/s1.jsonl", kind: "gemini", agent: "antigravity", label: "antigravity · vrel", summary: "Build borderless TUI", turns: 120, toolErrors: 2, model: "gemini-4-neon-high" }),
    fleetRow({ id: "/tmp/s2.jsonl", label: "claude · billing", summary: "Fix checkout deadlock", mtimeMs: Date.now() - 300_000, bustCount: 3, contextFillRatio: 0.88, latestIssue: "T7 Model switched a -> b" }),
    fleetRow({ id: "/tmp/s3.jsonl", label: "codex · both", summary: "Both kinds", mtimeMs: Date.now() - 600_000, bustCount: 16, toolErrors: 6 }),
  ];
  let openedId = "";
  const ui = createVrelUi({
    store: liveTranscript,
    initialTab: "overview",
    fleet: () => fleet,
    onSelectSession: (id) => {
      openedId = id;
      return liveTranscript;
    },
  });
  const app = createTestApp({ ...ui.options, columns: 132, rows: 34 });
  let s = screenOf(app);
  assert.match(s, /1 Fleet/);
  assert.match(s, /2 Session/);
  assert.match(s, /3 Audit/);
  assert.match(s, /Build borderless TUI/);
  assert.match(s, /✕ 2 err/);
  assert.match(s, /⚡ 3 busts/);
  assert.match(s, /⚡16 · ✕6/);

  app.press("down");
  s = screenOf(app);
  assert.match(s, /▸ claude · billing/, "the preview follows the highlighted row");
  assert.match(s, /T7 Model switched a -> b/);

  app.press("b");
  s = screenOf(app);
  assert.match(s, /claude · billing/);
  assert.doesNotMatch(s, /antigravity · vrel/);
  app.press("enter");
  assert.equal(openedId, "/tmp/s2.jsonl", "the busts filter keeps recency order, so the newest busted session opens");
  assert.equal(ui.getTab(), "session");
  s = screenOf(app);
  assert.doesNotMatch(s, /:0\b/);
  assert.match(s, /T120/);

  app.press("escape");
  assert.equal(ui.getTab(), "overview");
});

test("fleet: click selects, double click opens, and a tab click opens the highlighted row", () => {
  const sessionA: VrelStore = { ...createDemoStore(), sessionName: "claude · first" };
  const sessionB = brokenSession();
  const fleet = [
    fleetRow({ id: "/tmp/a.jsonl", label: "claude · first", summary: "First session" }),
    fleetRow({ id: "/tmp/b.jsonl", kind: "gemini", agent: "antigravity", label: "antigravity · broken", summary: "Has missing file error", mtimeMs: Date.now() - 20_000, turns: 3, toolErrors: 4, unpricedTurns: 3, costUsd: 0 }),
  ];
  const opened: string[] = [];
  const make = () => {
    const ui = createVrelUi({
      store: sessionA,
      initialTab: "overview",
      initialSessionId: "/tmp/a.jsonl",
      fleet: () => fleet,
      onSelectSession: (id) => {
        opened.push(id);
        return id === "/tmp/b.jsonl" ? sessionB : sessionA;
      },
    });
    return { ui, app: createTestApp({ ...ui.options, columns: 140, rows: 38 }) };
  };

  {
    const { ui, app } = make();
    const row = app.find("antigravity · broken");
    assert.ok(row);
    app.click(row.x, row.y);
    assert.equal(ui.getTab(), "overview", "a single click only selects");
    assert.equal(opened.length, 0);
    app.click(row.x, row.y);
    assert.equal(ui.getTab(), "session", "a double click opens");
    assert.deepEqual(opened, ["/tmp/b.jsonl"]);
  }

  opened.length = 0;
  const { ui, app } = make();
  app.press("down");
  const auditTab = app.find("3 Audit");
  assert.ok(auditTab);
  app.click(auditTab.x, auditTab.y);
  assert.equal(ui.getTab(), "audit");
  assert.deepEqual(opened, ["/tmp/b.jsonl"]);
  let s = screenOf(app);
  assert.match(s, /antigravity · broken/);
  assert.match(s, /run_command failed 3x/i);
  assert.doesNotMatch(s, /\$0\.00|unpriced/);
  app.press("$");
  s = screenOf(app);
  assert.match(s, /unpriced/);
  assert.doesNotMatch(s, /\$0\.00/);
  app.press("$");
  assert.doesNotMatch(s, /output tokens/);
  assert.doesNotMatch(s, /REALSECRETVALUE/);

  // x walks every individual failure (newest first): 3 failures on T3, then bad-read on T2.
  app.press("x");
  assert.equal(ui.getTab(), "session");
  assert.equal(ui.getSelectedTurnIndex(), 2);
  app.press("x");
  assert.equal(ui.getSelectedTurnIndex(), 2);
  app.press("x");
  assert.equal(ui.getSelectedTurnIndex(), 2);
  app.press("x");
  assert.equal(ui.getSelectedTurnIndex(), 1);
  s = screenOf(app);
  assert.match(s, /✕ FAILED\s+read_file/);
  assert.match(s, /file does not exist: missing\.ts/);
  const callout = s.split("\n").find((l) => l.includes("✕ FAILED")) ?? "";
  assert.doesNotMatch(callout, /Showing lines 1-50/, "never borrow a sibling's output");
  // Real previews in the feed, never blank.
  assert.match(s, /run_command: (cd \/repo && )?npm run lint|run_command: npm/);

  // Handoff is copied and redacted.
  app.press("c");
  const copied = app.copied();
  assert.equal(copied.length, 1);
  assert.match(copied[0]!, /missing\.ts/);
  assert.doesNotMatch(copied[0]!, /REALSECRETVALUE/);
  assert.match(copied[0]!, /\[redacted\]/);
});

test("audit stream moves visually and Enter jumps to the turn in Session", () => {
  const store = brokenSession();
  const ui = createVrelUi({ store, initialTab: "audit" });
  const app = createTestApp({ ...ui.options, columns: 140, rows: 40 });
  assert.equal(ui.getTab(), "audit");
  app.press("e");
  const rows = () => screenOf(app).split("\n").filter((l) => /▌.*(✕|⚡|▲|·)/.test(l));
  const first = screenOf(app).split("\n").findIndex((l) => l.includes("▌"));
  app.press("down");
  const second = screenOf(app).split("\n").findIndex((l) => l.includes("▌"));
  assert.ok(second > first, "down moves the highlight to the row drawn below");
  app.press("up");
  assert.equal(screenOf(app).split("\n").findIndex((l) => l.includes("▌")), first);
  assert.ok(rows().length >= 1);
  app.press("enter");
  assert.equal(ui.getTab(), "session");
  assert.equal(ui.getSelectedTurnIndex(), 2, "newest error opens first");
});

test("Fleet CTX shows a percentage only for a known window, the prompt size otherwise, and a dash when nothing is known", () => {
  const demo = createDemoStore();
  const fleet = [
    fleetRow({ id: "/tmp/known.jsonl", label: "codex · known", contextWindow: 400_000, latestContextTokens: 284_000, contextFillRatio: 0.71 }),
    fleetRow({ id: "/tmp/unknown.jsonl", label: "claude · unknown", contextWindow: 0, latestContextTokens: 172_000, contextFillRatio: 0 }),
    fleetRow({ id: "/tmp/empty.jsonl", label: "claude · empty", contextWindow: 0, latestContextTokens: 0, contextFillRatio: 0 }),
  ];
  const ui = createVrelUi({ store: demo, initialTab: "overview", fleet: () => fleet, onSelectSession: () => demo });
  const app = createTestApp({ ...ui.options, columns: 140, rows: 30 });
  const lines = screenOf(app).replace(/▀/g, " ").split("\n");
  const rowOf = (name: string): string => lines.find((l) => l.includes(name)) ?? "";
  assert.match(rowOf("codex · known"), /\s1t\s+71%\s+90%/);
  assert.match(rowOf("claude · unknown"), /\s1t\s+172k\s+90%/);
  assert.match(rowOf("claude · empty"), /\s1t\s+–\s+90%/);
});

test("narrow 80-col fleet keeps columns separated, handles empty fleet, and guards overview without fleet", () => {
  const demo = createDemoStore();
  // Without fleet, switching to overview is ignored
  const noFleetUi = createVrelUi({ store: demo });
  noFleetUi.setTab("overview");
  assert.equal(noFleetUi.getTab(), "session");

  // Narrow 80-col fleet hides TASK column cleanly instead of colliding into TURNS/CTX
  const fleet = [
    fleetRow({ id: "/tmp/a.jsonl", label: "antigravity · vrel", summary: "Very long task prompt that must not collide", turns: 12, contextFillRatio: 0.16, hitRatio: 0.9, costUsd: 0.81, toolErrors: 3 }),
  ];
  const narrowUi = createVrelUi({ store: demo, initialTab: "overview", fleet: () => fleet, onSelectSession: () => demo });
  const narrowApp = createTestApp({ ...narrowUi.options, columns: 80, rows: 24 });
  const headerLine = (screenOf(narrowApp).split("\n").find((l) => l.includes("TURNS")) ?? "").replace(/▀/g, " ");
  assert.match(headerLine, /AGE\s+SESSION\s+TURNS\s+CTX\s+HIT\s+TOKENS\s+STATUS/);
  narrowApp.press("$");
  const usdHeader = (screenOf(narrowApp).split("\n").find((l) => l.includes("TURNS")) ?? "").replace(/▀/g, " ");
  assert.match(usdHeader, /AGE\s+SESSION\s+TURNS\s+CTX\s+HIT\s+COST\s+STATUS/);
  narrowApp.press("$");

  // 100x30 Fleet never lets TASK / FIRST PROMPT collide into TURNS, and empty search clears on a/Esc without opening stale session
  const medApp = createTestApp({ ...narrowUi.options, columns: 100, rows: 30 });
  const medHeader = (screenOf(medApp).split("\n").find((l) => l.includes("TURNS")) ?? "").replace(/▀/g, " ");
  assert.doesNotMatch(medHeader, /PROMPTURNS/);
  medApp.press("/");
  medApp.type("zzzz-no-match");
  medApp.press("enter");
  assert.match(screenOf(medApp), /No sessions match/);
  medApp.press("3");
  assert.equal(narrowUi.getTab(), "overview", "pressing 3 on an empty Fleet search must not open a stale session");
  medApp.press("escape");
  assert.match(screenOf(medApp), /antigravity · vrel/, "Esc clears an empty Fleet search");

  // Empty fleet filter handles up/down cleanly without crashing
  narrowApp.press("b");
  narrowApp.press("down");
  narrowApp.press("up");
  assert.match(screenOf(narrowApp), /No sessions match/);

  // Session mode bar shows [c] Handoff even at 132 cols and footer never truncates q quit
  const wideUi = createVrelUi({ store: demo, initialTab: "session", fleet: () => fleet, onSelectSession: () => demo });
  const wideApp = createTestApp({ ...wideUi.options, columns: 132, rows: 34 });
  const screen = screenOf(wideApp);
  assert.match(screen, /\[c\] Handoff/);
  assert.match(screen, /q quit/);
  // Error callout prints the next-error hint once, not repeated per failure
  assert.equal((screen.match(/\[x\] next error/g) ?? []).length, 1);

  // Session left/right arrows switch inspector modes without moving the turn feed
  const turnBefore = wideUi.getSelectedTurnIndex();
  wideApp.press("right");
  assert.equal(wideUi.getInspectorMode(), "diff");
  assert.equal(wideUi.getSelectedTurnIndex(), turnBefore);
  wideApp.press("right");
  assert.equal(wideUi.getInspectorMode(), "wire");
  wideApp.press("left");
  assert.equal(wideUi.getInspectorMode(), "diff");

  // Audit event stream stays visible at 60x24, 80x15, and 100x30 without heading overlaps
  for (const [columns, rows] of [[60, 24], [80, 15], [100, 30]] as const) {
    const auditUi = createVrelUi({ store: demo, initialTab: "audit" });
    const auditApp = createTestApp({ ...auditUi.options, columns, rows });
    const ascr = screenOf(auditApp);
    assert.match(ascr, /EVENT STREAM/, `event stream must stay visible at ${columns}x${rows}`);
    if (columns === 100) {
      assert.match(ascr, /T \d+|T Tools/, "Tools filter pill must stay visible at 100x30");
    }
  }

  // Empty Session filter (B on a 0-bust session) clears the inspector instead of leaving a non-bust turn visible
  const cleanStore: VrelStore = { ...demo, turns: [demo.turns[0]!] };
  const cleanUi = createVrelUi({ store: cleanStore, initialTab: "session" });
  const cleanApp = createTestApp({ ...cleanUi.options, columns: 132, rows: 34 });
  cleanApp.press("B");
  assert.match(screenOf(cleanApp), /No cache-bust turns in this session/);
});

test("review regressions: failed Fleet load stays on Fleet, Raw Wire masks cookies, legacy empty error never borrows sibling", () => {
  const demo = createDemoStore();
  // 1. Raw Wire masks Cookie / Authorization headers regardless of value format
  const withCookie: VrelStore = {
    ...demo,
    turns: [{
      ...demo.turns[0]!,
      requestHeaders: [
        { key: "Cookie", value: "session_id=topsecretcookie123" },
        { key: "x-api-key", value: "plain-short-key" },
      ],
      responseHeaders: [{ key: "Set-Cookie", value: "sid=respsecret456; HttpOnly" }],
    }],
  };
  const wireUi = createVrelUi({ store: withCookie, initialTab: "session" });
  const wireApp = createTestApp({ ...wireUi.options, columns: 132, rows: 34 });
  wireApp.press("m");
  const wireScreen = screenOf(wireApp);
  assert.doesNotMatch(wireScreen, /topsecretcookie123|plain-short-key|respsecret456/);
  assert.match(wireScreen, /Cookie: \[redacted\]/);

  // 2. Fleet stays on Fleet (never shows stale A) when B fails to load via tab, key, or command palette
  const fleet = [
    fleetRow({ id: "/tmp/a.jsonl", label: "claude · alpha", summary: "Session A" }),
    fleetRow({ id: "/tmp/b.jsonl", label: "codex · missing", summary: "Unreadable B" }),
  ];
  const staleUi = createVrelUi({
    store: { ...demo, sessionName: "claude · alpha" },
    initialTab: "overview",
    initialSessionId: "/tmp/a.jsonl",
    fleet: () => fleet,
    onSelectSession: (id) => (id === "/tmp/a.jsonl" ? { ...demo, sessionName: "claude · alpha" } : null),
  });
  const staleApp = createTestApp({ ...staleUi.options, columns: 132, rows: 34 });
  staleApp.press("down");
  staleApp.press("2");
  assert.equal(staleUi.getTab(), "overview", "pressing 2 when highlighted B fails to load must not open stale A");
  staleApp.press("ctrl+k");
  staleApp.type("Raw Wire");
  staleApp.press("enter");
  assert.equal(staleUi.getTab(), "overview", "palette Raw Wire must not open stale A when B fails to load");

  // 3. Legacy failed span with empty detail must not borrow even a SILENT successful sibling's command
  const base = demo.turns[0]!;
  const llm = { ...base.spans[0]!, id: "llm", kind: "llm" as const, status: "ok" as const };
  const legacyTurn: Turn = {
    ...base,
    spans: [
      llm,
      toolSpan(llm, "s1", "Bash", "ok", "", 100),
      toolSpan(llm, "s2", "Bash", "error", "", 200),
    ],
    messages: [
      { role: "tool", label: "Bash", content: "", toolName: "Bash", toolArgs: JSON.stringify({ command: "mkdir -p ok_dir" }), toolResult: "" },
    ],
  };
  const legacyUi = createVrelUi({ store: { ...demo, turns: [legacyTurn] }, initialTab: "session" });
  const legacyApp = createTestApp({ ...legacyUi.options, columns: 132, rows: 34 });
  const legacyScreen = screenOf(legacyApp);
  assert.match(legacyScreen, /✕ FAILED\s+Bash/);
  const failSection = legacyScreen.split("TOOL CALLS")[0] ?? "";
  assert.doesNotMatch(failSection, /mkdir -p ok_dir/, "empty-detail failed span must not borrow silent sibling command");

  // 4. Long 450-char final stderr line is fully visible in Raw Wire, legacy span.detail error appears in Raw Wire,
  //    and first x picks the chronologically newest failure even when spans are out of timestamp order
  const longLine = `ERR_START_MARKER ${"z".repeat(420)} ERR_END_MARKER`;
  const longOutput = `${"warning line\n".repeat(40)}${longLine}`;
  const longTurn: Turn = {
    ...base,
    rawRequestJson: "",
    rawResponseJson: "",
    requestHeaders: [],
    responseHeaders: [],
    spans: [
      llm,
      // Intentionally stored out of startMs order: f_newer (startMs 500) before f_older (startMs 100)
      toolSpan(llm, "f_newer", "Bash", "error", longOutput, 500),
      toolSpan(llm, "f_older", "Read", "error", "LEGACY_SPAN_ONLY_ERR", 100),
    ],
    messages: [
      { role: "tool", label: "Bash", content: "", toolName: "Bash", toolArgs: JSON.stringify({ command: "cargo test" }), toolResult: longOutput, toolCallId: "f_newer" },
    ],
  };
  const longUi = createVrelUi({ store: { ...demo, turns: [longTurn] }, initialTab: "session" });
  const longApp = createTestApp({ ...longUi.options, columns: 132, rows: 34 });
  assert.match(screenOf(longApp), /ERR_END_MARKER/, "Detail must show final stderr line of a long multiline error");
  // First x with no focused span lands on chronologically newest failure (f_newer = Bash, 1/2)
  longApp.press("x");
  const afterX = screenOf(longApp);
  assert.match(afterX, /Bash \(1\/2, newest first\)/);
  longApp.press("m");
  let wireText = screenOf(longApp);
  for (let i = 0; i < 6; i++) {
    longApp.press("pagedown");
    wireText += "\n" + screenOf(longApp);
  }
  assert.match(wireText, /ERR_START_MARKER/, "Raw Wire must keep the start of a 450-char final stderr line");
  assert.match(wireText, /ERR_END_MARKER/, "Raw Wire must keep the end of a 450-char final stderr line");
  assert.match(wireText, /LEGACY_SPAN_ONLY_ERR/, "Raw Wire must include errors stored only in span.detail");
});

test("S+++ UI review regressions: wire Turn 1 evidence, diff tails, Fleet 100x30 full prompt & Bedrock model, Audit 100% hit & est. API", () => {
  const demo = createDemoStore();
  // 1. Turn 1 of a wire trace says captured HTTP request; side-by-side diff keeps distinct tails after ' · '
  const t1Ui = createVrelUi({ store: demo, initialTab: "session", initialTurnIndex: 0 });
  const t1App = createTestApp({ ...t1Ui.options, columns: 130, rows: 34 });
  t1App.press("p");
  assert.match(screenOf(t1App), /Evidence: captured HTTP request/, "Turn 1 of a wire trace must report captured HTTP request");

  const diffStore = createDemoStore();
  const baseT = diffStore.turns[4]!;
  diffStore.turns[4] = {
    ...baseT,
    autopsy: {
      ...baseT.autopsy!,
      matchedSections: ["system prompt (0 tok) matched", "all 0 tool schemas (0 tok) matched"],
      diffs: [
        { section: "tools", kind: "removed", leftText: "old · ALPHA", rightText: "" },
        { section: "tools", kind: "added", leftText: "", rightText: "new · OMEGA" },
      ],
    },
  };
  const diffUi = createVrelUi({ store: diffStore, initialTab: "session", initialTurnIndex: 4 });
  const diffApp = createTestApp({ ...diffUi.options, columns: 130, rows: 34 });
  diffApp.press("p");
  const diffScreen = screenOf(diffApp);
  assert.match(diffScreen, /old · ALPHA/, "side-by-side diff must keep changed text after ' · '");
  assert.match(diffScreen, /new · OMEGA/, "side-by-side diff must keep changed text after ' · '");
  assert.doesNotMatch(diffScreen, /system prompt \(0 tok\)|all 0 tool schemas/);

  // 2. Fleet 100x30 shows an 85-char prompt without clipping and long Bedrock model ID never overwrites label
  const prompt85 = "Audit checkout worker deadlock recovery and verify Postgres skip-locked queue retries";
  assert.equal(prompt85.length, 85);
  const bedrockFleet = [
    fleetRow({
      id: "/tmp/bedrock.jsonl",
      label: "claude · billing-api",
      summary: prompt85,
      model: "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-6-v1:0",
      turns: 14,
      contextFillRatio: 0.42,
      hitRatio: 0.96,
      costUsd: 2.5,
    }),
  ];
  const fleetUi = createVrelUi({ store: demo, initialTab: "overview", fleet: () => bedrockFleet, onSelectSession: () => demo });
  const fleetApp = createTestApp({ ...fleetUi.options, columns: 100, rows: 30 });
  const fleetScreen = screenOf(fleetApp);
  assert.match(fleetScreen, /▸ claude · billing-api/, "long Bedrock model ID must not overwrite session label");
  assert.ok(fleetScreen.includes(prompt85), "85-character prompt must render unclipped at 100x30");

  // 3. Audit at 100x30 with 100% cache hit never collides, and Audit labels cost as est. API (not actual)
  const hit100Store = createDemoStore();
  hit100Store.turns = [
    {
      ...hit100Store.turns[0]!,
      costUsd: 1.18,
      context: {
        ...hit100Store.turns[0]!.context,
        uncachedInputTokens: 0,
        cachedTokens: 100_000,
      },
    },
  ];
  const audit100Ui = createVrelUi({ store: hit100Store, initialTab: "audit" });
  const audit100App = createTestApp({ ...audit100Ui.options, columns: 100, rows: 30 });
  assert.match(screenOf(audit100App).replace(/▀/g, " "), /CACHE HIT\s+\d/, "tokens-mode hero keeps its title clear of the badge");
  audit100App.press("$");
  const audit100Screen = screenOf(audit100App);
  assert.doesNotMatch(audit100Screen, /SAVE100%/, "100% avg hit must not collide with NET CACHE SAVED at 100x30");
  assert.doesNotMatch(audit100Screen, /\$\d+\.\d{2} e…/, "Audit cost label must shorten cleanly instead of clipping to e…");
  const auditWideApp = createTestApp({ ...audit100Ui.options, columns: 160, rows: 40 });
  const auditWideScreen = screenOf(auditWideApp);
  assert.match(auditWideScreen, /est\. API/, "Audit KPI must label cost as est. API");
  assert.doesNotMatch(auditWideScreen, /\$1\.18 actual/, "Audit KPI must not label estimated cost as actual");

  // 4. Local transcript opened with mode: "live" (for file watching) still reports local transcript evidence
  const localTranscriptStore: VrelStore = {
    ...demo,
    mode: "live",
    provenance: "transcript",
    turns: [
      {
        ...demo.turns[0]!,
        rawRequestJson: "",
        rawResponseJson: "",
        systemPromptHash: "",
        toolSchemas: [],
      },
    ],
  };
  const localUi = createVrelUi({ store: localTranscriptStore, initialTab: "session", initialTurnIndex: 0 });
  const localApp = createTestApp({ ...localUi.options, columns: 130, rows: 34 });
  localApp.press("p");
  assert.match(screenOf(localApp), /Evidence: local transcript/, "imported local transcript with mode: live must report local transcript evidence");
});

function unitFleet(): FleetSessionRow[] {
  return [
    fleetRow({ id: "/tmp/main.jsonl", label: "claude · billing", summary: "Fix checkout deadlock", turns: 6, inputTokens: 5_800_000, cachedTokens: 5_500_000, outputTokens: 60_000, wastedTokens: 103_000, bustCount: 1, toolErrors: 2, costUsd: 6.42, savedUsd: 54.1 }),
    fleetRow({ id: "/tmp/sub.jsonl", label: "claude · billing", summary: "Explore invoice callers", turns: 3, inputTokens: 600_000, cachedTokens: 540_000, outputTokens: 9_000, costUsd: 0.8, parentSessionId: "/tmp/main.jsonl" }),
  ];
}

/** Dollar amounts on screen, ignoring SQL placeholders like `org_id=$1` in demo logs. */
function dollarAmounts(screen: string): string[] {
  return screen.replace(/=\s?\$\d+\b/g, "").match(/\$\d/g) ?? [];
}

test("tokens are the default unit and $ toggles every tab's slots both ways", () => {
  const ui = createVrelUi({ store: createDemoStore(), initialTab: "overview", fleet: unitFleet, onSelectSession: () => createDemoStore() });
  const app = createTestApp({ ...ui.options, columns: 122, rows: 33 });
  const s = () => screenOf(app).replace(/▀/g, " ");
  assert.equal(ui.getUnit(), "tokens");

  // Fleet: CACHE HIT hero, re-sent tokens on the bust card, TOKENS column.
  assert.match(s(), /CACHE HIT/);
  assert.match(s(), /206k tok re-sent|103k tok re-sent/);
  assert.match(s(), /HIT\s+TOKENS\s+STATUS/);
  assert.match(s(), /5\.9M/);
  assert.doesNotMatch(s(), /EST\. API COST|\bCOST\b/);
  app.press("$");
  assert.equal(ui.getUnit(), "usd");
  assert.match(s(), /Showing est\. API cost \(\$\)/);
  assert.match(s(), /EST\. API COST/);
  assert.match(s(), /HIT\s+COST\s+STATUS/);
  assert.match(s(), /\$6\.42/);
  app.press("$");
  assert.equal(ui.getUnit(), "tokens");
  assert.match(s(), /Showing tokens/);
  assert.match(s(), /HIT\s+TOKENS\s+STATUS/);

  // Session: header total, +N turn column, inspector header.
  app.press("enter");
  assert.equal(ui.getTab(), "session");
  assert.match(s(), /⚡ 1 bust · \d+k tok\s+\[Ctrl\+K\]/);
  assert.match(s(), /55\.4s \+133k /);
  assert.match(s(), /TURN 5 · 55\.4s · \+133k new · 0% cached/);
  app.press("$");
  assert.match(s(), /⚡ 1 bust · \$\d+\.\d\d\s+\[Ctrl\+K\]/);
  assert.match(s(), /55\.4s\s+\$\d+\.\d\d /);
  assert.match(s(), /TURN 5 · 55\.4s · \$\d+\.\d\d/);
  assert.match(s(), /tokens that had been cached\s+\(\+\$\d+\.\d\d est\. API\)\s/);
  app.press("$");
  assert.match(s(), /Re-sent: [\d.]+k tokens that had been cached/);
  assert.doesNotMatch(s(), /Wasted|full input price/);
  assert.doesNotMatch(s(), /est\. API/);

  // Audit: CACHE HIT hero and token legend.
  app.press("3");
  assert.match(s(), /CACHE HIT/);
  assert.match(s(), /re-sent by busts/);
  assert.match(s(), /WHERE THE CONTEXT WENT/);
  assert.match(s(), /⚡ 5m cache expired after a pause \(117k tok re-sent\)/);
  app.press("$");
  assert.match(s(), /NET CACHE SAVED/);
  app.press("$");
  assert.match(s(), /CACHE HIT/);

  // A focused search field takes `$` as text, and the palette entry toggles too.
  app.press("/");
  app.type("$");
  assert.equal(ui.getUnit(), "tokens");
  app.press("escape");
  app.press("ctrl+k");
  app.type("est. API");
  app.press("enter");
  assert.equal(ui.getUnit(), "usd");
});

test("VREL_USD=1 starts in dollars", () => {
  const prev = process.env.VREL_USD;
  process.env.VREL_USD = "1";
  try {
    const ui = createVrelUi({ store: createDemoStore() });
    assert.equal(ui.getUnit(), "usd");
    const app = createTestApp({ ...ui.options, columns: 122, rows: 33 });
    assert.match(screenOf(app), /TURN 5 · 55\.4s · \$\d+\.\d\d/);
    process.env.VREL_USD = "0";
    assert.equal(createVrelUi({ store: createDemoStore() }).getUnit(), "tokens");
  } finally {
    if (prev === undefined) delete process.env.VREL_USD;
    else process.env.VREL_USD = prev;
  }
});

test("+N new-token column warns on a bust turn and stays muted otherwise", () => {
  const ui = createVrelUi({ store: createDemoStore() });
  const app = createTestApp({ ...ui.options, columns: 122, rows: 33 });
  const bust = app.find("55.4s +133k");
  const normal = app.find("37.3s  +34k");
  assert.ok(bust && normal);
  const bustCell = app.cell(bust.x + 6, bust.y);
  const normalCell = app.cell(normal.x + 7, normal.y);
  assert.equal(bustCell.text, "+");
  assert.equal(normalCell.text, "+");
  assert.deepEqual(bustCell.fg, OBSIDIAN.amber);
  assert.equal(bustCell.bold, true);
  assert.deepEqual(normalCell.fg, OBSIDIAN.muted);
  assert.equal(normalCell.bold, false);
});

test("tokens mode shows no dollar amounts on Fleet, Session or Audit at launch sizes", () => {
  for (const [columns, rows] of [[122, 33], [100, 30], [80, 24]] as const) {
    const ui = createVrelUi({ store: createDemoStore(), initialTab: "overview", fleet: unitFleet, onSelectSession: () => createDemoStore() });
    const app = createTestApp({ ...ui.options, columns, rows });
    const screens: Record<string, string> = { fleet: screenOf(app) };
    app.press("enter");
    screens.detail = screenOf(app);
    for (let i = 0; i < 40; i++) app.press("j");
    screens.detailEnd = screenOf(app);
    app.press("p");
    screens.diff = screenOf(app);
    for (let i = 0; i < 40; i++) app.press("j");
    screens.diffEnd = screenOf(app);
    app.press("3");
    screens.audit = screenOf(app);
    for (const [name, screen] of Object.entries(screens)) {
      assert.deepEqual(dollarAmounts(screen), [], `${name} at ${columns}x${rows} shows a dollar amount`);
      assert.doesNotMatch(screen, /est\. API|EST\. API|NET CACHE SAVED|unpriced/, `${name} at ${columns}x${rows}`);
    }
    app.press("$");
    // At 80 columns the saved amount is only the pixel digits after a `$`.
    if (columns >= 100) assert.ok(dollarAmounts(screenOf(app)).length > 0, `usd mode shows dollars on Audit at ${columns}x${rows}`);
    else assert.match(screenOf(app), /SAVED[\s\S]*\$/, `usd mode shows the saved card at ${columns}x${rows}`);
  }
});

test("subagent Fleet rows get a dim ↳ marker and a subagent preview tag", () => {
  const ui = createVrelUi({ store: createDemoStore(), initialTab: "overview", fleet: unitFleet, onSelectSession: () => createDemoStore() });
  const app = createTestApp({ ...ui.options, columns: 122, rows: 33 });
  const lines = () => screenOf(app).split("\n");
  const subRow = lines().find((l) => l.includes("Explore invoice callers")) ?? "";
  assert.match(subRow, /↳ Explore invoice callers/);
  assert.doesNotMatch(lines().find((l) => l.includes("Fix checkout deadlock")) ?? "", /↳/);
  const marker = app.find("↳");
  assert.ok(marker);
  assert.deepEqual(app.cell(marker.x, marker.y).fg, OBSIDIAN.faint);
  assert.doesNotMatch(screenOf(app), /· subagent/);
  app.press("down");
  assert.match(screenOf(app), /claude-opus-5-5 · 3t · subagent/);
});

test("an MCP agent cannot type into or run the command palette or a search field", () => {
  let exported = 0;
  let quit = 0;
  const ui = createVrelUi({
    store: createDemoStore(),
    fleet: () => [fleetRow({ id: "s1", label: "claude · alpha" })],
    onExportPath: () => {
      exported += 1;
      return join(realpathSync(tmpdir()), `vrel-agent-${process.pid}.vrel.json`);
    },
    onQuit: () => { quit += 1; },
  });
  const app = createTestApp({ ...ui.options, columns: 132, rows: 34 });
  const agent = createAgent(app, { allow: (action) => agentAllows(action, ui.capturingInput) });
  const press = (...keys: string[]) => agent.act({ steps: [{ ref: "", action: "press", args: keys }] });

  // No allowed key opens a palette, switcher or search field on any tab.
  for (const tab of ["1", "2", "3"]) {
    assert.ok(press(tab).ok);
    for (const key of AGENT_NAVIGATION_KEYS) {
      if (key === "enter" || key === "1" || key === "2" || key === "3" || key === "tab" || key === "shift+tab" || key === "d") continue;
      press(key);
      assert.equal(ui.capturingInput(), false, `${key} on tab ${tab} captured input`);
    }
    for (const key of ["/", "s", "ctrl+k", "c", "y", "E", "q", "t"]) assert.equal(press(key).ok, false, `${key} is allowed`);
  }
  assert.equal(press("tab").ok, true);
  assert.equal(ui.capturingInput(), false);

  // A person opens the palette; the agent may only close it.
  assert.ok(press("2").ok);
  app.press("ctrl+k");
  assert.equal(ui.capturingInput(), true);
  assert.match(screenOf(app), /COMMAND PALETTE/);
  const enter = press("enter");
  assert.equal(enter.ok, false);
  assert.equal(press("e").ok, false);
  assert.equal(press("down").ok, false);
  assert.equal(press("escape", "enter").ok, false);
  assert.equal(agent.act({ steps: [{ ref: "", action: "type", args: ["export"] }] }).ok, false);
  assert.match(screenOf(app), /COMMAND PALETTE/);
  assert.equal(press("escape").ok, true);
  assert.equal(ui.capturingInput(), false);
  assert.doesNotMatch(screenOf(app), /COMMAND PALETTE/);

  // The same for a search field a person opened.
  app.press("3");
  app.press("/");
  assert.equal(ui.capturingInput(), true);
  assert.equal(press("x").ok, false);
  assert.equal(press("escape").ok, true);
  assert.equal(ui.capturingInput(), false);
  assert.equal(exported, 0);
  assert.equal(quit, 0);
});

test("the agent policy allows focus and navigation presses only, and only escape while input is captured", () => {
  const free = () => false;
  const captured = () => true;
  assert.equal(agentAllows({ action: "focus", args: [] }, free), true);
  assert.equal(agentAllows({ action: "focus", args: [] }, captured), false);
  assert.equal(agentAllows({ action: "type", args: ["e"] }, free), false);
  assert.equal(agentAllows({ action: "select", args: ["x"] }, free), false);
  assert.equal(agentAllows({ action: "press", args: ["e", "enter"] }, free), true);
  assert.equal(agentAllows({ action: "press", args: ["e", "c"] }, free), false);
  assert.equal(agentAllows({ action: "press", args: ["escape"] }, captured), true);
  assert.equal(agentAllows({ action: "press", args: [] }, captured), false);
  assert.equal(agentAllows({ action: "press", args: ["enter"] }, captured), false);
});

test("one token formatter: billions, millions, thousands", () => {
  assert.equal(fmtTokens(2_225_600_000), "2.23B");
  assert.equal(fmtTokens(187_300_000), "187.3M");
  assert.equal(fmtTokens(999_999), "1.0M");
  assert.equal(fmtTokens(118_000), "118k");
  assert.equal(fmtTokens(1_200), "1.2k");
  assert.equal(fmtTokens(640), "640");
  assert.equal(fmtTokens(-15_400), "-15k");
  assert.equal(fmtTokShort(-5), "0");
});

test("Audit shows where the context went at 100x30 and 140x40, and HEAVIEST jumps to the turn", () => {
  for (const [columns, rows] of [[100, 30], [140, 40]] as const) {
    const store = createDemoStore();
    const ui = createVrelUi({ store, initialTab: "audit" });
    const app = createTestApp({ ...ui.options, columns, rows });
    const lines = screenOf(app).replace(/▀/g, " ").split("\n");
    const at = lines.findIndex((l) => l.includes("WHERE THE CONTEXT WENT"));
    assert.ok(at > 0, `panel heading at ${columns}x${rows}`);
    const panel = lines.slice(at, at + 8).map((l) => l.slice(0, Math.floor(columns / 2))).join("\n");
    assert.match(panel, /142k now/);
    assert.match(panel, /■ (Tool output|tool output|output) 61%/);
    assert.match(panel, /HEAVIEST/);
    assert.match(panel, /T3 +■ Read output +25k ×\s+4 =\s+98k/);
    assert.doesNotMatch(panel, /TOOL HOTSPOTS|\$\d/);
    if (columns >= 140) assert.match(panel, /split est\./);

    app.press("h");
    assert.match(screenOf(app), /↑↓ and Enter act on HEAVIEST/);
    app.press("down");
    app.press("enter");
    assert.equal(ui.getTab(), "session");
    assert.equal(store.turns[ui.getSelectedTurnIndex()]!.index, 2, "the second heaviest item (src/checkout.ts) entered on T2");

    app.press("2");
    const row = app.find("T3   ■");
    assert.ok(row, "the T3 row is drawn");
    app.click(row.x + 2, row.y);
    assert.equal(ui.getTab(), "session");
    assert.equal(store.turns[ui.getSelectedTurnIndex()]!.index, 3);
  }
});

test("Audit: a reload that shortens or empties HEAVIEST clamps the selection and hands the arrows back", () => {
  const store = createDemoStore();
  const ui = createVrelUi({ store, initialTab: "audit" });
  const app = createTestApp({ ...ui.options, columns: 140, rows: 40 });
  app.press("h");
  for (let i = 0; i < 6; i++) app.press("down");
  const items = ui.getAnalytics().context!.heaviest.length;
  assert.ok(items >= 3);
  // Reload with only the turns up to the first heavy item: the list shortens, Enter still opens a real item.
  const firstHeavy = ui.getAnalytics().context!.heaviest[0]!.turn;
  ui.updateStore({ ...store, turns: store.turns.filter((t) => t.index <= firstHeavy + 1) });
  const shorter = ui.getAnalytics().context!.heaviest.length;
  assert.ok(shorter >= 1 && shorter < items, `shorter list (${shorter} of ${items})`);
  app.press("enter");
  assert.equal(ui.getTab(), "session", "the clamped selection opens an item");

  // Reload with no context breakdown at all: the list is gone, so the arrows move the events again.
  ui.setTab("audit");
  app.press("h");
  ui.updateStore({ ...store, turns: store.turns.map((t) => ({ ...t, contextAdded: undefined, growthTokens: undefined, contextChainStart: undefined })) });
  assert.equal(ui.getAnalytics().context?.heaviest.length ?? 0, 0);
  app.press("down");
  const screen = screenOf(app);
  assert.doesNotMatch(screen, /act on HEAVIEST/);
  assert.match(screen, /↑↓ move · Enter or click opens the turn in Session/);
});

test("a partial load is merged with the whole-session pass, and a missing pass is said in one line", () => {
  const full = createDemoStore();
  const windowStore = (): VrelStore => ({ ...full, turns: full.turns.slice(3), truncatedTurns: 3 });
  let passes = 0;
  const ui = createVrelUi({ store: windowStore(), initialTab: "audit", contextHistory: () => { passes += 1; return full.turns; } });
  const app = createTestApp({ ...ui.options, columns: 140, rows: 40 });
  let s = screenOf(app);
  assert.match(s, /142k now/, "the window's composition counts the turns before the loaded ones");
  assert.match(s, /T3 +■ Read output/, "an item from before the loaded turns keeps its whole-session number");
  assert.equal(passes, 1);
  app.press("h");
  app.press("enter");
  assert.equal(ui.getTab(), "audit");
  assert.match(screenOf(app), /T3 is before the loaded turns; vrel inspect has the whole session/);

  // A very large file: no whole-session pass, so the first loaded turn carries an `earlier` block.
  const head = full.turns[3]!;
  const growth = head.context.cachedTokens + head.context.uncachedInputTokens;
  const earlier: Turn = { ...head, contextAdded: [{ source: "other", name: "earlier", tokens: growth, measured: false }], contextChainStart: true };
  const big: VrelStore = { ...full, turns: [earlier, ...full.turns.slice(4)], olderBytesSkipped: true };
  const ui2 = createVrelUi({ store: big, initialTab: "audit", contextHistory: () => undefined });
  const app2 = createTestApp({ ...ui2.options, columns: 140, rows: 40 });
  s = screenOf(app2);
  assert.match(s, /■ (Earlier turns|earlier) \d+% /);
  assert.match(s, /Turns before this window (\(\d+k\) )?not itemised; vrel inspect has them/);
});

test("Session shows how the context grew on the turn, apart from the new tokens", () => {
  for (const [columns, rows] of [[100, 30], [122, 33], [140, 40]] as const) {
    const ui = createVrelUi({ store: createDemoStore() });
    const app = createTestApp({ ...ui.options, columns, rows });
    const s = screenOf(app);
    assert.match(s, /TURN 5 · 55\.4s · \+133k new/);
    const line = s.split("\n").find((l) => l.includes("CONTEXT +")) ?? "";
    assert.match(line, columns >= 122 ? /CONTEXT \+15k  attached files 9\.0k · edited files 4\.1k/ : /CONTEXT \+15k  attached files 9\.0k/, `${columns}x${rows}`);
    assert.doesNotMatch(line, /\bnew\b/);
  }
});

test("Diagnosis wraps fix lines instead of cutting them, and no footer is cut at 100 or 122 columns", () => {
  const ui = createVrelUi({ store: createDemoStore(), initialTab: "audit" });
  const app = createTestApp({ ...ui.options, columns: 122, rows: 33 });
  const s = screenOf(app).replace(/▀/g, " ");
  assert.match(s, /→ For Claude Code, set promptCacheTtl to "1h" to\s.*\n.*keep the cache through pauses up to an hour \(1h\s.*\n.*cache writes count as 2x input\)\. · \[b\] inspect/);
  assert.match(s, /DIAGNOSIS & WHAT TO DO · 2 of 3/);

  for (const [columns, rows] of [[100, 30], [122, 33]] as const) {
    const ui2 = createVrelUi({ store: createDemoStore(), initialTab: "overview", fleet: unitFleet, onSelectSession: () => createDemoStore() });
    const app2 = createTestApp({ ...ui2.options, columns, rows });
    for (const key of ["1", "2", "3"]) {
      app2.press(key);
      const footer = screenOf(app2).split("\n").at(-1)!.trimEnd();
      assert.ok(footer.length > 20, `footer on tab ${key}`);
      assert.doesNotMatch(footer, /…$/, `footer on tab ${key} at ${columns}x${rows}: ${footer}`);
      assert.doesNotMatch(footer, /2 session · 3 audit/);
    }
  }
});

test("Fleet says what discovery found per tool, and picks each tool's recent main sessions", () => {
  const ui = createVrelUi({
    store: createDemoStore(), initialTab: "overview", fleet: unitFleet, onSelectSession: () => createDemoStore(),
    fleetSummary: () => ({ found: [
      { agent: "claude-code", sessions: 1_910, subagents: 1_098 },
      { agent: "antigravity", sessions: 151, subagents: 0 },
    ] }),
  });
  for (const [columns, rows] of [[100, 30], [122, 33]] as const) {
    const app = createTestApp({ ...ui.options, columns, rows });
    const s = screenOf(app).replace(/▀/g, " ");
    assert.match(s, /SHOWN OF 3,159/);
    assert.match(s, /3,008 claude/);
    assert.match(s, /151 antigravity/);
    // Only the tools that were found are listed, and no model name stands in for a tool.
    assert.doesNotMatch(s, /\d codex|neon/i);
    assert.match(s, / Gemini /, "one filter pill for Antigravity and Gemini CLI");
    assert.match(s, /Fleet \(\d+ of 3,159\)/);
  }
  // Four tools: the last two share the card's third line.
  const four = createVrelUi({
    store: createDemoStore(), initialTab: "overview", fleet: unitFleet, onSelectSession: () => createDemoStore(),
    fleetSummary: () => ({ found: [
      { agent: "claude-code", sessions: 12, subagents: 0 }, { agent: "codex", sessions: 3, subagents: 2 },
      { agent: "antigravity", sessions: 4, subagents: 0 }, { agent: "gemini-cli", sessions: 1, subagents: 0 },
    ] }),
  });
  for (const [columns, rows, third] of [[100, 30, /5 gemini\s/], [122, 33, /4 antigravity · 1 gemini/], [160, 33, /4 antigravity · 1 gemini/]] as const) {
    const s = screenOf(createTestApp({ ...four.options, columns, rows })).replace(/▀/g, " ");
    assert.match(s, /12 claude/);
    assert.match(s, /5 codex/);
    assert.match(s, third);
  }

  const now = Date.UTC(2026, 11, 6);
  const hour = 3_600_000;
  const all: Array<{ id: string; kind: FleetSessionRow["kind"]; agent?: SessionAgent; mtimeMs: number; parentSessionId?: string }> = [];
  for (let i = 0; i < 60; i++) all.push({ id: `c${i}`, kind: "claude", agent: "claude-code", mtimeMs: now - i * 60_000 });
  for (let i = 0; i < 30; i++) all.push({ id: `s${i}`, kind: "claude", agent: "claude-code", mtimeMs: now - i * 30_000, parentSessionId: "c0" });
  for (let i = 0; i < 7; i++) all.push({ id: `x${i}`, kind: "codex", agent: "codex", mtimeMs: now - (5 + i) * hour });
  for (let i = 0; i < 2; i++) all.push({ id: `xs${i}`, kind: "codex", agent: "codex", mtimeMs: now - i * 1_000, parentSessionId: "x0" });
  for (let i = 0; i < 6; i++) all.push({ id: `a${i}`, kind: "gemini", agent: "antigravity", mtimeMs: now - (20 + i) * hour });
  all.push({ id: "g-old", kind: "gemini", agent: "gemini-cli", mtimeMs: now - 30 * 24 * hour });
  all.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const { picked, discovery } = pickFleetSessions(all, now);
  assert.equal(picked.length, 40);
  assert.deepEqual(picked.map((p) => p.mtimeMs), [...picked].sort((a, b) => b.mtimeMs - a.mtimeMs).map((p) => p.mtimeMs), "still newest first");
  assert.equal(picked.filter((p) => p.parentSessionId === "x0").length, 2, "the newest subagents, Codex ones included");
  assert.equal(picked.filter((p) => p.kind === "codex" && !p.parentSessionId).length, 5, "codex keeps its five most recent");
  assert.equal(picked.filter((p) => p.agent === "antigravity").length, 5, "antigravity keeps its five most recent");
  assert.ok(picked.some((p) => p.id === "x0"));
  assert.equal(picked.filter((p) => p.parentSessionId).length, 8, "subagents are capped, Codex subagents counted");
  assert.ok(!picked.some((p) => p.id === "g-old"), "a tool with nothing from the last week reserves nothing");
  assert.deepEqual(discovery.found, [
    { agent: "claude-code", sessions: 60, subagents: 30 },
    { agent: "codex", sessions: 7, subagents: 2 },
    { agent: "antigravity", sessions: 6, subagents: 0 },
    { agent: "gemini-cli", sessions: 1, subagents: 0 },
  ]);
});

test("a window read from the end of a large file keeps the Session's turn numbers in HEAVIEST", () => {
  const full = createDemoStore();
  // The window numbers its turns from 1; the whole-session pass knows they are T4 to T6.
  const turns = full.turns.slice(3).map((t, i) => ({ ...t, index: i + 1 }));
  const store: VrelStore = { ...full, turns, olderBytesSkipped: true };
  const ui = createVrelUi({ store, initialTab: "audit", contextHistory: () => full.turns });
  const app = createTestApp({ ...ui.options, columns: 140, rows: 40 });
  const s = screenOf(app);
  assert.match(s, /early +■ Read output +25k/, "an item from before the window has no Session number");
  assert.match(s, /early +■ Read output +12k/);
  assert.match(s, /T1 +■ Read output +16k/, "T4 of the whole session is T1 here");
  app.press("h");
  app.press("down");
  app.press("down");
  app.press("enter");
  assert.equal(ui.getTab(), "session");
  assert.equal(ui.getSelectedTurnIndex(), 0);
});

test("context details: empty groups stay out of the legend, the jump says where it went, growth 0 and mismatched history", () => {
  const store = createDemoStore();
  const ui = createVrelUi({ store, initialTab: "audit" });
  const app = createTestApp({ ...ui.options, columns: 140, rows: 40 });
  const legend = screenOf(app).split("\n").filter((l) => l.includes("■ ")).join("\n");
  assert.doesNotMatch(legend, /Compaction|compact|Not attributed|other 0%/);
  app.press("h");
  app.press("enter");
  assert.match(screenOf(app), /T3 · src\/billing\/rollup\.ts/);

  // A turn whose prompt did not grow says so instead of listing parts.
  const flat = createDemoStore();
  const t = flat.turns[4]!;
  flat.turns[4] = { ...t, contextAdded: [], growthTokens: 0 };
  const flatApp = createTestApp({ ...createVrelUi({ store: flat }).options, columns: 122, rows: 33 });
  assert.match(screenOf(flatApp), /CONTEXT \+0  nothing added since the previous request/);
  const split = createTestApp({ ...createVrelUi({ store: createDemoStore() }).options, columns: 122, rows: 33 });
  assert.match(screenOf(split), /CONTEXT \+15k  attached files 9\.0k · edited files 4\.1k.*est\./, "the split is marked as an estimate");

  // History whose turn ids match but whose requests differ is not merged.
  const full = createDemoStore();
  const other = full.turns.map((x) => ({ ...x, timestamp: "2020-01-01T00:00:00.000Z" }));
  const ui2 = createVrelUi({ store: { ...full, turns: full.turns.slice(3), truncatedTurns: 3 }, initialTab: "audit", contextHistory: () => other });
  const s2 = screenOf(createTestApp({ ...ui2.options, columns: 140, rows: 40 }));
  assert.doesNotMatch(s2, /T3 +■ Read output/);
});

test("the Session inspector and Audit diagnosis give a bust the same context-aware fix as inspect and doctor", () => {
  const store = createDemoStore();
  const turn = store.turns[4]!;
  turn.autopsy = { ...turn.autopsy!, cause: "ttl5m", rootCause: "Cache expired after 7m idle (5m subagent cache)" };
  const ui = createVrelUi({ store, initialTurnIndex: 4 });
  const app = createTestApp({ ...ui.options, columns: 140, rows: 50 });
  const raw = screenOf(app).replace(/▀/g, " ");
  assert.match(raw, /⚡ CACHE BUST  5m cache expired after a pause/, "the heading names the kind of bust");
  assert.match(raw, /Root cause: Cache expired after 7m idle \(5m subagent cache\)/);
  const s = raw.replace(/\s+/g, " ");
  assert.match(s, /Fix: For Claude Code subagents, set subagentPromptCacheTtl to "1h" to keep the cache through pauses up to an hour \(1h cache writes count as 2x input\)\./, "a subagent's 5-minute bust names the subagent setting");
  assert.doesNotMatch(s, /For Claude Code, set promptCacheTtl/);
  const analytics = computeSessionAnalytics(store);
  const cause = analytics.bustCauses.find((c) => c.cause === "ttl5m")!;
  assert.match(cause.fix, /subagentPromptCacheTtl/, "Audit's diagnosis takes the same text");
  // Busts of one cause that need different advice fall back to the general fix.
  const mixed = createDemoStore();
  mixed.turns[4]!.autopsy = { ...mixed.turns[4]!.autopsy!, cause: "ttl5m", rootCause: "Cache expired after 7m idle (5m subagent cache)" };
  mixed.turns[5]!.autopsy = { ...mixed.turns[4]!.autopsy!, rootCause: "Cache expired after 9m idle (5m cache)" };
  assert.equal(computeSessionAnalytics(mixed).bustCauses.find((c) => c.cause === "ttl5m")!.fix, BUST_CAUSE_FIX.ttl5m);
  assert.doesNotMatch(BUST_CAUSE_FIX.ttl5m, /subagentPromptCacheTtl/);
});

test("app spans under a tool call (OTel http, db, cache) count as calls, their failures as errors, and draw in the waterfall", () => {
  // The demo has only the agent's own calls; add the traced app spans a real capture gets under the curl and the failing test.
  const store = createDemoStore();
  const t3 = store.turns[2]!;
  const t5 = store.turns[4]!;
  const curl = t3.spans.find((sp) => sp.name === "Bash")!;
  const npmTest = t5.spans.find((sp) => sp.name === "Bash" && sp.status === "error")!;
  t3.spans.push(
    { id: "s3-http", parentId: curl.id, name: "POST /api/v2/checkout", service: "otel:billing-api", kind: "http", status: "ok", startMs: curl.startMs + 130, durationMs: 412, detail: "200 OK · trace 8f31c902a1", attributes: [{ key: "http.status_code", value: "200" }] },
    { id: "s3-db", parentId: "s3-http", name: "db.SELECT invoices rollup", service: "otel:postgres", kind: "db", status: "warn", startMs: curl.startMs + 166, durationMs: 361, hot: true, detail: "361ms inside checkout tx", attributes: [{ key: "db.rows", value: "412890" }] },
  );
  t5.spans.push(
    { id: "s5-http", parentId: npmTest.id, name: "POST /api/v2/checkout", service: "otel:billing-api", kind: "http", status: "error", startMs: npmTest.startMs + 1880, durationMs: 1080, hot: true, detail: "500 deadlock detected", attributes: [{ key: "http.status_code", value: "500" }] },
    { id: "s5-cache", parentId: "s5-http", name: "redis.GET idempotency:chk_9921", service: "otel:redis", kind: "cache", status: "ok", startMs: npmTest.startMs + 1900, durationMs: 18, detail: "MISS", attributes: [{ key: "cache.hit", value: "false" }] },
    { id: "s5-db", parentId: "s5-http", name: "db.LOCK invoices", service: "otel:postgres", kind: "db", status: "error", startMs: npmTest.startMs + 1928, durationMs: 992, hot: true, detail: "ERROR 40P01: deadlock detected", attributes: [{ key: "sqlstate", value: "40P01" }] },
  );

  const a = computeSessionAnalytics(store);
  assert.equal(a.toolCallCount, 12 + 5, "the agent's 12 calls and the 5 app spans");
  assert.equal(a.errorCount, 3);
  assert.equal(a.checkErrorCount, 1, "only the npm test is a check");
  assert.deepEqual(a.errorSamples.map((e) => [e.toolName, e.check, e.turnNumber]), [
    ["Bash", true, 5], ["POST /api/v2/checkout", false, 5], ["db.LOCK invoices", false, 5],
  ]);
  assert.equal(a.findings[0]!.title, "3 tool errors (3 distinct calls)");

  const ui = createVrelUi({ store, initialTurnIndex: 4 });
  const app = createTestApp({ ...ui.options, columns: 140, rows: 50 });
  const raw = screenOf(app).replace(/▀/g, " ");
  assert.match(raw, /✕ 3 err · ⚡ 1 bust/);
  assert.match(raw, /HTTP POST \/api\/v2\/che… +[·▏▎▍▌▋▊▉█]+ +1\.1s/);
  assert.match(raw, /DB {3}db\.LOCK invoices +[·▏▎▍▌▋▊▉█]+ +992ms/);
  assert.match(raw, /\+2 more spans · all listed in Detail below/);
  assert.match(raw, /✕ FAILED  POST \/api\/v2\/checkout  500 deadlock detected/);
  assert.match(raw, /✕ FAILED  db\.LOCK invoices  ERROR 40P01: deadlock detected/);
  assert.match(raw, /TOOL CALLS \(5\)/);

  app.press("2");
  const audit = screenOf(app).replace(/▀/g, " ");
  assert.match(audit, /e ✕ Err 3/);
  assert.match(audit, /T Tools 17/);
  assert.match(audit, /✕ 3 tool errors \(3 distinct calls\)/);
});

test("a tool schema bust: the Session panel lists what changed, not the unchanged tool shown beside it", () => {
  // The demo's bust is a cache expiry; take its timing away and change one built-in tool's schema on turn 5 instead.
  const store = createDemoStore();
  for (const turn of store.turns) turn.startedAtMs = undefined;
  const bust = store.turns[4]!;
  bust.toolSchemas = bust.toolSchemas.map((tool, i) => (i === 3 ? { ...tool, hash: "e77d02" } : tool));
  attachAutopsies(store.turns);
  assert.equal(bust.autopsy?.cause, "toolSchema");
  assert.equal(bust.autopsy?.rootCause, "Tool schema 'Edit' (builtin) changed hash at index 3");
  assert.deepEqual(bust.autopsy?.diffs.find((d) => d.kind === "context"), {
    kind: "context", section: "tools[2]", leftText: "Bash (builtin) #c910a2", rightText: "Bash (builtin) #c910a2",
  }, "the autopsy keeps the unchanged tool before the change for the full diff");

  const ui = createVrelUi({ store, initialTurnIndex: 4 });
  const app = createTestApp({ ...ui.options, columns: 140, rows: 50 });
  const raw = screenOf(app).replace(/▀/g, " ");
  assert.match(raw, /⚡ CACHE BUST  Tool schema changed/);
  assert.match(raw, /Root cause: Tool schema 'Edit' \(builtin\) changed hash at index 3/);
  assert.match(raw.replace(/\s+/g, " "), /Fix: Tools come first in the cached prompt, so any change re-sends all of it\. Add or disable MCP servers and tools between sessions, not mid-task\./);
  const rows = raw.split("\n").map((l) => l.trim()).filter((l) => /^[-+~] /.test(l));
  assert.equal(rows.length, 3, rows.join("\n"));
  assert.match(rows[0]!, /^- Edit \(builtin\) #b82e10 · /);
  assert.match(rows[1]!, /^\+ Edit \(builtin\) #e77d02 · /);
  assert.equal(rows[2], "~ 117,174 tokens cached -> 0 read from cache");
  assert.doesNotMatch(raw, /Bash \(builtin\) #c910a2 -> Bash/, "an unchanged tool is not a change");

  // The full cache diff still shows it, as context around the changed tool.
  app.press("p");
  const diff = screenOf(app).replace(/▀/g, " ");
  assert.match(diff, /⚡ CACHE BUST · Tool schema changed/);
  assert.match(diff, /✓ first 3 tool schemas matched/);
  assert.match(diff, /tools\[2\] +Bash \(builtin\) #c910a2 +│ +Bash \(builtin\) #c910a2/);
  assert.match(diff, /tools\[3\] +- Edit \(builtin\) #b82e10 +│ \+ Edit \(builtin\) #e77d02/);
});

test("a session whose model was never named shows its context size without a made-up window", () => {
  const store = createDemoStore();
  store.contextWindow = undefined;
  for (const turn of store.turns) turn.model = "Unknown model";
  for (const [columns, rows] of [[100, 30], [122, 33]] as const) {
    const audit = screenOf(createTestApp({ ...createVrelUi({ store, initialTab: "audit" }).options, columns, rows })).replace(/▀/g, " ");
    assert.match(audit, /size unknown/);
    assert.match(audit, /CONTEXT GROWTH {2}142k peak/);
    assert.doesNotMatch(audit, /headroom|\/200k|\/1\.0M/);
    const session = screenOf(createTestApp({ ...createVrelUi({ store }).options, columns, rows })).replace(/▀/g, " ");
    assert.match(session, /ctx [\d.]+k\s/);
    assert.doesNotMatch(session, /ctx \d+%/);
    const known = screenOf(createTestApp({ ...createVrelUi({ store: createDemoStore(), initialTab: "audit" }).options, columns, rows })).replace(/▀/g, " ");
    assert.match(known, /\d+k headroom/);
    assert.match(known.split("\n")[4]!, /%\s+117k re-sent.*%\s/, "the fill percent sign is drawn when the window is known");
  }
  assert.match(buildHandoff(store, computeSessionAnalytics(store)), /- Context [\d.]+k, window size unknown, cache hit \d+%/);
  assert.match(buildHandoff(createDemoStore(), computeSessionAnalytics(createDemoStore())), /- Context 14% full \(142k of 1\.0M\), cache hit/);
});

test("bundles and the demo are counted apart from the tools in what discovery found", () => {
  const found = countDiscovered([
    { kind: "vrel", mtimeMs: 1 }, { kind: "vrel", mtimeMs: 2 }, { kind: "demo", mtimeMs: 3 },
    { kind: "codex", agent: "codex", mtimeMs: 4, parentSessionId: "p" },
  ]).found;
  assert.deepEqual(found, [
    { agent: "codex", sessions: 0, subagents: 1 },
    { agent: "vrel", sessions: 2, subagents: 0 },
    { agent: "demo", sessions: 1, subagents: 0 },
  ]);
});
