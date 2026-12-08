import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { createTestApp } from "tui";
import { buildInspectReport, formatInspectText, resolveSession } from "../src/inspect.ts";
import { collectDoctorReport, collectFleetRows, type FleetSessionRow } from "../src/stats.ts";
import { createDemoStore } from "../src/demo-data.ts";
import { claudeDefaultWindow } from "../src/pricing.ts";
import { createVrelUi } from "../src/ui/app.ts";

// Context windows are decided by evidence only (B1): a Claude prompt above 200k proves the 1M window, an automatic
// compaction at or below 200k shows the 200k one, and anything else is unknown. The evidence is the session's own.

const BASE_MS = Date.now() - 3_600_000;
const NOW_SEC = Math.floor(Date.now() / 1000);
// A model that comes in two window sizes (200k, or 1M as the [1m] variant), which no transcript records: the cases
// below are about what a session's own requests prove. CURRENT is a model with one window, 1M.
const MODEL = "claude-sonnet-4-6";
const CURRENT = "claude-opus-5-5";

function tempHome(t: TestContext): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "vrel-window-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

const at = (ms: number): string => new Date(BASE_MS + ms).toISOString();
const opts = (home: string) => ({ home, claudeConfigDir: "", codexHome: "", geminiHome: "", geminiCliHome: "", days: 7 });

function user(ms: number): unknown {
  return { type: "user", timestamp: at(ms), cwd: "/work/app", message: { role: "user", content: "more" } };
}

function asst(id: string, ms: number, read: number, write: number, model = MODEL): unknown {
  return {
    type: "assistant", timestamp: at(ms), cwd: "/work/app",
    message: { id, model, role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 100 } },
  };
}

function session(home: string, id: string, rows: unknown[], mtimeSec = NOW_SEC): void {
  const path = join(home, ".claude", "projects", "-work-app", `${id}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  utimesSync(path, mtimeSec, mtimeSec);
}

/** The reviewer's pair: one session whose latest request is 190,010 tokens, the same one a request later at 215,010. */
const AT_190K = "11111111-0000-4000-8000-000000000001";
const AT_215K = "22222222-0000-4000-8000-000000000002";
function at190k(home: string, mtimeSec = NOW_SEC): void {
  session(home, AT_190K, [user(0), asst("w1", 100, 0, 150_000), user(200), asst("w2", 300, 150_000, 40_000)], mtimeSec);
}
function at215k(home: string, mtimeSec = NOW_SEC): void {
  session(home, AT_215K, [user(0), asst("x1", 100, 0, 150_000), user(200), asst("x2", 300, 150_000, 40_000), user(400), asst("x3", 500, 190_000, 25_000)], mtimeSec);
}

function inspectContext(home: string, id: string): Record<string, unknown> {
  const report = buildInspectReport(resolveSession(id.slice(0, 8), opts(home)), { turns: 0, full: false });
  return report.context as Record<string, unknown>;
}

test("B1: a Claude session at 190k with nothing else to go on has no window and no pressure", (t) => {
  const home = tempHome(t);
  at190k(home);
  const ctx = inspectContext(home, AT_190K);
  assert.equal(ctx.latest, 190_010);
  assert.equal(ctx.window, null, "the window is not recorded");
  assert.equal(ctx.windowSource, null);
  assert.equal(ctx.fillRatio, null, "no fill ratio is claimed");
  const report = collectDoctorReport(opts(home));
  assert.equal(report.contextPressureCount, 0);
  assert.equal(report.findings.some((f) => f.kind === "contextPressure"), false);
  const row = collectFleetRows({ ...opts(home), sessions: undefined })[0]!;
  assert.equal(row.contextWindow, 0);
  assert.equal(row.contextFillRatio, 0);
  assert.equal(row.latestContextTokens, 190_010);
});

test("B1: the same session one request later, at 215k, proves the 1M window itself", (t) => {
  const home = tempHome(t);
  at215k(home);
  const ctx = inspectContext(home, AT_215K);
  assert.equal(ctx.latest, 215_010);
  assert.equal(ctx.window, 1_000_000);
  assert.equal(ctx.windowSource, "session");
  assert.equal(ctx.fillRatio, 0.215);
  assert.equal(collectDoctorReport(opts(home)).contextPressureCount, 0);
});

// The model id does not say which window an account has: two sessions on one model can have different windows. So a
// session's window is decided from that session alone, and what another session shows changes nothing.
const COMPACTED = "33333333-0000-4000-8000-000000000003";
function compactedAt(home: string, preTokens: number, trigger: string, mtimeSec: number): void {
  session(home, COMPACTED, [
    user(0), { type: "system", subtype: "compact_boundary", timestamp: at(50), compactMetadata: { trigger, preTokens } },
    asst("c1", 100, 0, 20_000),
  ], mtimeSec);
}

test("C2: another session's automatic compaction does not give a 190k session a window or a pressure finding", (t) => {
  const home = tempHome(t);
  at190k(home);
  compactedAt(home, 167_000, "auto", NOW_SEC - 60);
  const report = collectDoctorReport(opts(home));
  assert.equal(report.contextPressureCount, 0, "190k is not 95% of a window nobody recorded for this session");
  assert.deepEqual(report.contextPressure, []);
  assert.equal(report.findings.some((f) => f.kind === "contextPressure"), false);
  const rows = collectFleetRows(opts(home));
  const row = rows.find((r) => r.id.includes(AT_190K))!;
  assert.equal(row.contextWindow, 0);
  assert.equal(row.contextFillRatio, 0);
  assert.equal(row.latestContextTokens, 190_010);
  assert.equal(inspectContext(home, AT_190K).window, null);
  // The compacted session itself is decided by its own compaction.
  const own = rows.find((r) => r.id.includes(COMPACTED))!;
  assert.equal(own.contextWindow, 200_000);
  const ctx = inspectContext(home, COMPACTED);
  assert.equal(ctx.window, 200_000);
  assert.equal(ctx.windowSource, "session");
});

test("C2: another session's request over 200k does not give a 190k session the 1M window", (t) => {
  const home = tempHome(t);
  at190k(home, NOW_SEC);
  at215k(home, NOW_SEC - 60);
  const rows = collectFleetRows(opts(home));
  assert.equal(rows.find((r) => r.id.includes(AT_190K))!.contextWindow, 0);
  assert.equal(rows.find((r) => r.id.includes(AT_215K))!.contextWindow, 1_000_000);
  assert.equal(collectDoctorReport(opts(home)).contextPressureCount, 0);
  assert.equal(inspectContext(home, AT_190K).window, null);
});

test("B1: a session's own automatic compaction shows the 200k window; a manual one shows nothing", (t) => {
  const home = tempHome(t);
  session(home, AT_190K, [
    user(0), asst("w1", 100, 0, 150_000),
    { type: "system", subtype: "compact_boundary", timestamp: at(150), compactMetadata: { trigger: "auto", preTokens: 170_000 } },
    user(200), asst("w2", 300, 0, 190_000),
  ]);
  const report = collectDoctorReport(opts(home));
  assert.equal(report.contextPressureCount, 1);
  assert.equal(report.contextPressure[0]!.contextWindow, 200_000);
  assert.equal(Math.round(report.contextPressure[0]!.contextFillRatio * 100), 95);
  assert.match(report.findings.find((f) => f.kind === "contextPressure")!.title, /^1 session at 75%/);

  const manual = tempHome(t);
  session(manual, AT_190K, [
    user(0), asst("w1", 100, 0, 150_000),
    { type: "system", subtype: "compact_boundary", timestamp: at(150), compactMetadata: { trigger: "manual", preTokens: 120_000 } },
    user(200), asst("w2", 300, 0, 190_000),
  ]);
  assert.equal(collectDoctorReport(opts(manual)).contextPressureCount, 0, "the user chose when to compact");
  assert.equal(inspectContext(manual, AT_190K).window, null);
});

test("a current Claude model has its 1M window by default, and the session's own evidence still comes first", (t) => {
  const home = tempHome(t);
  session(home, AT_190K, [user(0), asst("w1", 100, 0, 150_000, CURRENT), user(200), asst("w2", 300, 150_000, 40_000, CURRENT)]);
  const context = inspectContext(home, AT_190K);
  assert.equal(context.window, 1_000_000);
  assert.equal(context.windowSource, "model");
  assert.equal(context.fillRatio, 0.19);
  assert.equal(collectDoctorReport(opts(home)).contextPressureCount, 0, "190k of 1M is not nearly full");
  const text = formatInspectText(buildInspectReport(resolveSession(AT_190K.slice(0, 8), opts(home)), { turns: 0, full: false }));
  assert.equal(text.split("\n").find((l) => l.startsWith("Context:")), "Context: 190k of 1.0M (19% full)");

  // Held at 200k (CLAUDE_CODE_DISABLE_1M_CONTEXT, or a gateway): the session compacts at or below 200k, and that wins.
  const held = tempHome(t);
  session(held, AT_190K, [
    user(0), asst("w1", 100, 0, 150_000, CURRENT),
    { type: "system", subtype: "compact_boundary", timestamp: at(150), compactMetadata: { trigger: "auto", preTokens: 170_000 } },
    user(200), asst("w2", 300, 0, 190_000, CURRENT),
  ]);
  const heldContext = inspectContext(held, AT_190K);
  assert.equal(heldContext.window, 200_000);
  assert.equal(heldContext.windowSource, "session");
  assert.equal(collectDoctorReport(opts(held)).contextPressureCount, 1);
});

test("the default window is only for models that have one size", () => {
  for (const model of ["claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4.8", "claude-sonnet-5", "claude-sonnet-5-5",
    "claude-haiku-5-5", "claude-fable-5-2", "claude-mythos-5-2", "claude-opus-5-5-20261001", "models/claude-sonnet-5-5"]) {
    assert.equal(claudeDefaultWindow(model), 1_000_000, model);
  }
  for (const model of ["claude-opus-4-6", "claude-sonnet-4-6", "claude-opus-4-5-20251101", "claude-opus-4-1", "claude-opus-4-20250514",
    "claude-sonnet-4-5-20250929", "claude-sonnet-4", "claude-haiku-4-5", "claude-3-7-sonnet-20250219", "gpt-6.2-sol", "gemini-4-neon", ""]) {
    assert.equal(claudeDefaultWindow(model), 0, model);
  }
});

test("B1: pressure starts at exactly 75% of a known window, not above it", (t) => {
  const boundary = (latest: number): number => {
    const home = tempHome(t);
    session(home, AT_190K, [
      user(0), asst("w1", 100, 0, 100_000),
      { type: "system", subtype: "compact_boundary", timestamp: at(150), compactMetadata: { trigger: "auto", preTokens: 170_000 } },
      user(200), asst("w2", 300, 0, latest - 10),
    ]);
    return collectDoctorReport(opts(home)).contextPressureCount;
  };
  assert.equal(boundary(150_000), 1, "150,000 of 200,000 is 75%");
  assert.equal(boundary(149_999), 0);
});

test("C1: inspect --text prints the prompt size and says the window is not recorded", (t) => {
  const home = tempHome(t);
  at190k(home);
  at215k(home, NOW_SEC - 60);
  const text = (id: string): string =>
    formatInspectText(buildInspectReport(resolveSession(id.slice(0, 8), opts(home)), { turns: 0, full: false }));
  const unknown = text(AT_190K).split("\n").find((l) => l.startsWith("Context:"));
  assert.equal(unknown, "Context: 190k (window size not recorded)");
  const known = text(AT_215K).split("\n").find((l) => l.startsWith("Context:"));
  assert.equal(known, "Context: 215k of 1.0M (22% full)");
});

test("B1: non-Claude windows come only from the transcript's record", (t) => {
  const home = tempHome(t);
  // Codex records model_context_window; Antigravity records none.
  const codex = join(home, ".codex", "sessions", "2026", "01", "01", "rollout-2026-01-01T00-00-00-aaaa.jsonl");
  mkdirSync(dirname(codex), { recursive: true });
  writeFileSync(codex, [
    { timestamp: at(0), type: "session_meta", payload: { cwd: "/work/app" } },
    { timestamp: at(1), type: "event_msg", payload: { type: "task_started", turn_id: "a" } },
    { timestamp: at(10), type: "turn_context", payload: { turn_id: "a", model: "gpt-6.2-sol" } },
    { timestamp: at(20), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] } },
    { timestamp: at(30), type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 300_000, cached_input_tokens: 290_000, output_tokens: 10 }, model_context_window: 320_000 } } },
    { timestamp: at(40), type: "event_msg", payload: { type: "task_complete", duration_ms: 40 } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const ag = join(home, ".gemini", "antigravity", "brain", "66666666-0000-4000-8000-000000000006", ".system_generated", "logs", "transcript.jsonl");
  mkdirSync(dirname(ag), { recursive: true });
  writeFileSync(ag, [
    { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: at(0), content: "<user_request>go</user_request>" },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: at(100), model: "gemini-4-neon", input_tokens: 900_000, cache_read_tokens: 0, output_tokens: 10, tool_calls: [] },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const rows = collectFleetRows(opts(home));
  const cx = rows.find((r) => r.agent === "codex")!;
  assert.equal(cx.contextWindow, 320_000);
  const gem = rows.find((r) => r.agent === "antigravity")!;
  assert.equal(gem.contextWindow, 0, "no window is assumed for Gemini");
  const report = collectDoctorReport(opts(home));
  assert.equal(report.contextPressureCount, 1, "only the recorded Codex window");
  assert.equal(report.contextPressure[0]!.contextWindow, 320_000);
});

test("B1: Fleet shows the prompt size without a percentage when the window is unknown", () => {
  const row = (partial: Partial<FleetSessionRow>): FleetSessionRow => ({
    id: "/tmp/x.jsonl", kind: "claude", agent: "claude-code", label: "claude · unknownwin", summary: "", mtimeMs: Date.now(),
    turns: 2, truncatedTurns: 0, costUsd: 0, savedUsd: 0, unpricedTurns: 0, inputTokens: 380_000, cachedTokens: 150_000,
    outputTokens: 200, wastedTokens: 0, hitRatio: 0.4, contextFillRatio: 0, bustCount: 0, toolErrors: 0, model: MODEL,
    latestContextTokens: 190_010, contextWindow: 0, ...partial,
  });
  const demo = createDemoStore();
  const screen = (r: FleetSessionRow): string => {
    const ui = createVrelUi({ store: demo, initialTab: "overview", fleet: () => [r], onSelectSession: () => demo });
    const app = createTestApp({ ...ui.options, columns: 120, rows: 30 });
    return app.screen().join("\n");
  };
  const unknown = screen(row({})).split("\n").find((l) => l.includes("unknownwin")) ?? "";
  assert.match(unknown, /190k/);
  assert.doesNotMatch(unknown, /\d+%\s+\d+%/, "one percentage (hit), not two");
  const known = screen(row({ contextWindow: 200_000, contextFillRatio: 0.95 })).split("\n").find((l) => l.includes("unknownwin")) ?? "";
  assert.match(known, /95%/);
});

test("Fleet's turn total is written with a thousands separator, in tokens and in dollars", () => {
  const row: FleetSessionRow = {
    id: "/tmp/y.jsonl", kind: "claude", agent: "claude-code", label: "claude · manyturns", summary: "", mtimeMs: Date.now(),
    turns: 12_345, truncatedTurns: 0, costUsd: 3, savedUsd: 1, unpricedTurns: 0, inputTokens: 380_000, cachedTokens: 150_000,
    outputTokens: 200, wastedTokens: 0, hitRatio: 0.4, contextFillRatio: 0, bustCount: 0, toolErrors: 0, model: MODEL,
    latestContextTokens: 190_010, contextWindow: 0,
  };
  const demo = createDemoStore();
  const ui = createVrelUi({ store: demo, initialTab: "overview", fleet: () => [row], onSelectSession: () => demo });
  const app = createTestApp({ ...ui.options, columns: 140, rows: 30 });
  assert.match(app.screen().join("\n"), /CACHE HIT[\s\S]*12,345 turns/);
  app.press("$");
  assert.match(app.screen().join("\n"), /EST\. API COST[\s\S]*12,345 turns/);
});
