import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { discoverLocalSessions, isGeminiCliPath, loadLocalSession, sessionAgent, watchLocalSession, type DiscoveredSession } from "../src/sessions.ts";
import { UNKNOWN_MODEL } from "../src/cache-diff.ts";
import { estimateCacheSavingsUsd, estimateTurnCost, estimateUncachedCost, claudeWindowFrom } from "../src/pricing.ts";
import { collectCrossSessionStats, collectDoctorReport, collectFleetRows, computeSessionAnalytics, formatDoctorReport, formatStatsReport } from "../src/stats.ts";
import { exportBundle, loadBundle, redactSecrets } from "../src/bundle.ts";
import { buildHandoff, bustFix, detectRetryLoops } from "../src/insight.ts";
import type { VrelStore } from "../src/types.ts";

function tempHome(t: TestContext): string {
  // The temp dir is a symlink on macOS, and discovery reports canonical paths.
  const home = realpathSync(mkdtempSync(join(tmpdir(), "vrel-sessions-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function put(path: string, text: string, mtime?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  if (mtime !== undefined) utimesSync(path, mtime, mtime);
}

function jsonl(...rows: unknown[]): string {
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}

function local(path: string, kind: DiscoveredSession["kind"]): DiscoveredSession {
  const stat = statSync(path);
  return { id: "fixture", kind, label: kind + " · fixture", path, mtimeMs: stat.mtimeMs, sizeBytes: stat.size };
}

const RECENT_BASE_MS = Date.now() - 600_000;
function at(ms: number): string {
  return new Date(RECENT_BASE_MS + ms).toISOString();
}

test("discovers and deduplicates Claude, Codex, and vrel sessions by actual modification time", (t) => {
  const home = tempHome(t);
  const claude = join(home, ".claude2/projects/-tmp-my-project/session.jsonl");
  const codexHome = join(home, "custom-codex");
  const codex = join(codexHome, "sessions/2026/01/01/rollout-test.jsonl");
  const codexDefault = join(home, ".codex/sessions/2026/01/01/rollout-default.jsonl");
  const bundle = join(home, ".vrel/sessions/saved.vrel.json");
  const claudeExtra = join(home, ".claude-other/projects/folder/older.jsonl");
  const claudeConfigDir = join(home, "custom-claude");
  const claudeConfigured = join(claudeConfigDir, "projects/folder/custom.jsonl");
  put(claude, jsonl({ cwd: "/tmp/my-project" }), 100);
  put(claudeExtra, jsonl({ cwd: "/tmp/older-project" }), 90);
  symlinkSync(join(home, ".claude2"), join(home, ".claude-linked"), "dir");
  symlinkSync(claude, join(dirname(claude), "z-session.jsonl"), "file");
  put(codex, jsonl({ type: "session_meta", payload: { cwd: "/tmp/other-project" } }), 200);
  put(codexDefault, jsonl({ type: "session_meta", payload: { cwd: "/tmp/default-project" } }), 175);
  put(claudeConfigured, jsonl({ cwd: "/tmp/configured-project" }), 85);
  put(join(codexHome, "sessions/2026/01/01/irrelevant.jsonl"), "", 400);
  mkdirSync(join(dirname(bundle), "directory.vrel.json"), { recursive: true });
  put(bundle, JSON.stringify({
    version: 1, exportedAt: at(0), sessionName: "Saved wire capture", turns: [], logs: [],
    latencySamplesMs: [12], p95SamplesMs: [30],
  }), 300);

  const sessions = discoverLocalSessions({ home, claudeConfigDir, codexHome });
  assert.deepEqual(sessions.map(({ kind, label, path, mtimeMs }) => [kind, label, path, mtimeMs]), [
    ["vrel", "vrel · saved", bundle, 300_000],
    ["codex", "codex · other-project", codex, 200_000],
    ["codex", "codex · default-project", codexDefault, 175_000],
    ["claude", "claude · my-project", claude, 100_000],
    ["claude", "claude · older-project", claudeExtra, 90_000],
    ["claude", "claude · configured-project", claudeConfigured, 85_000],
  ]);
  assert.equal(sessions[0]!.sizeBytes, statSync(bundle).size);
  assert.equal(loadLocalSession(sessions[0]!).sessionName, "Saved wire capture");
  assert.deepEqual(loadLocalSession(sessions[0]!).p95SamplesMs, [30]);

  for (let i = 0; i < 30; i++) put(join(home, ".claude/projects/project", `extra-${i}.jsonl`), "", 500 + i);
  const capped = discoverLocalSessions({ home, claudeConfigDir: "", codexHome: "" });
  assert.equal(capped.length, 25);
  assert.equal(capped[0]!.id, "extra-29");
  assert.equal(capped[24]!.id, "extra-5");
  assert.deepEqual(discoverLocalSessions({ home: join(home, "missing"), claudeConfigDir: "", codexHome: "" }), []);
});

function assistant(id: string, ms: number, index: number, content: unknown[], usage: unknown, model = "claude-sonnet-4-6"): unknown {
  return { type: "assistant", timestamp: at(ms), apiBlockIndex: index, message: { id, model, usage, content } };
}

function user(ms: number, content: unknown): unknown {
  return { type: "user", timestamp: at(ms), message: { role: "user", content } };
}

test("merges Claude streamed blocks, prices final usage, links tools, and diagnoses cache drops", (t) => {
  const path = join(tempHome(t), "claude.jsonl");
  const key = "sk-ant-abcdefghijklmnopqrstuvwxyz1234567890";
  const hit = {
    input_tokens: 20, cache_read_input_tokens: 1_000, cache_creation_input_tokens: 100,
    cache_creation: { ephemeral_1h_input_tokens: 60, ephemeral_5m_input_tokens: 40 },
    output_tokens: 40, output_tokens_details: { thinking_tokens: 25 },
  };
  const miss = { input_tokens: 1_020, output_tokens: 10 };
  const tool = { type: "tool_use", id: "toolu_one", name: "mcp__local__lookup", input: { query: key } };
  const regular = { type: "tool_use", id: "toolu_two", name: "Read", input: { file_path: "README.md" } };
  put(path, jsonl(
    user(0, "Where is " + key + "?"),
    assistant("msg_one", 70, 0, [{ type: "thinking", thinking: "Plan" }], { ...hit, output_tokens: 2 }),
    assistant("msg_one", 85, 1, [{ type: "text", text: "Working" }], { ...hit, output_tokens: 15 }),
    assistant("msg_one", 90, 1, [{ type: "text", text: "Working now" }], { ...hit, output_tokens: 18 }),
    assistant("msg_one", 100, 2, [tool, regular], hit),
    assistant("msg_one", 100, 2, [tool, regular], hit),
    assistant("synthetic", 105, 0, [{ type: "text", text: "Local status" }], {}, "<synthetic>"),
    user(120, [{ type: "tool_result", tool_use_id: "missing_tool", content: "orphan result" }]),
    user(250, [
      { type: "tool_result", tool_use_id: "toolu_one", content: [{ type: "text", text: "Found " + key }] },
      { type: "tool_result", tool_use_id: "toolu_two", content: "Missing", is_error: true },
    ]),
    assistant("msg_hit", 1_000, 0, [{ type: "text", text: "Cached follow-up" }], hit),
    user(359_000, [{ type: "text", text: "Check again", tool_use_id: "toolu_one" }]),
    assistant("msg_two", 360_000, 0, [{ type: "text", text: "Done" }], miss),
    assistant("msg_three", 360_050, 0, [
      { type: "text", text: "Other model" }, { type: "unsupported_block", text: "Internal" },
    ], miss, "claude-opus-4-6"),
  ) + '{"type":"assistant","message":');
  const store = loadLocalSession(local(path, "claude"));
  assert.deepEqual(store.turns.map((turn) => turn.id), ["msg_one", "msg_hit", "msg_two", "msg_three"]);
  const first = store.turns[0]!;
  assert.equal(first.context.outputTokens, 40);
  assert.equal(first.context.thinkingTokens, 25);
  assert.equal(first.context.cachedTokens, 1_000);
  assert.equal(first.context.uncachedInputTokens, 120);
  assert.equal(first.costUsd, (20 * 3 + 1_000 * 0.3 + 40 * 3.75 + 60 * 6 + 40 * 15) / 1e6);
  assert.deepEqual(first.messages.filter((message) => message.role === "assistant").map((message) => [message.content, message.thinking]), [
    ["", "Plan"], ["Working now", undefined],
  ]);
  assert.deepEqual(first.spans.slice(1).map(({ kind, parentId, startMs, durationMs, status }) =>
    [kind, parentId, startMs, durationMs, status]), [
    ["mcp", first.spans[0]!.id, 100, 150, "ok"],
    ["tool", first.spans[0]!.id, 100, 150, "error"],
  ]);
  assert.ok(!JSON.stringify(store).includes(key));
  assert.equal(first.messages[0]!.content, "Where is [redacted]?");
  assert.equal(first.messages.find((message) => message.toolName === tool.name)?.toolResult, "Found [redacted]");
  assert.equal(store.turns[1]!.autopsy?.status, "hit");
  assert.equal(store.turns[1]!.autopsy?.baselineTurnId, "msg_one");
  assert.equal(store.turns[2]!.autopsy?.status, "bust");
  assert.equal(store.turns[2]!.autopsy?.baselineTurnId, "msg_hit");
  // The last write before the miss mixed 1h and 5m entries; the 5m part expires first, and 5m58s passed.
  assert.equal(store.turns[2]!.autopsy?.cause, "ttl5m");
  assert.equal(store.turns[2]!.autopsy!.rootCause, "Cache expired after a 5m gap (5m cache); a user prompt started this turn");
  // The model changed, but the previous turn had no cache hit to lose: a difference, not a bust.
  assert.notEqual(store.turns[3]!.autopsy?.status, "bust");
  assert.ok(store.turns[3]!.autopsy!.diffs.some((line) => line.section === "model"));
  assert.deepEqual(store.turns[3]!.messages.filter((message) => message.role === "assistant").map((message) => message.content), ["Other model"]);
  assert.deepEqual(store.latencySamplesMs, [70, 750, 1_000]);
  assert.deepEqual(store.p95SamplesMs, [100, 750, 1_000]);
  // Tool messages keep the provider call id so the UI can pair each span with its own output.
  assert.deepEqual(first.messages.filter((m) => m.role === "tool").map((m) => [m.toolName, m.toolCallId]), [
    ["mcp__local__lookup", "toolu_one"], ["Read", "toolu_two"],
  ]);
  // Logs describe real events (tools, failures, busts, replies), redacted, and never "N output tokens".
  const logs = store.logs.map((l) => [l.level, l.message]);
  assert.ok(logs.every(([, m]) => !/output tokens/.test(m!)));
  assert.ok(!JSON.stringify(logs).includes(key));
  assert.deepEqual(logs[0], ["INFO", "T1  lookup [redacted]"]);
  assert.deepEqual(logs[1], ["ERR", "T1  Read failed: Missing  ← README.md"]);
  assert.ok(logs.some(([lvl, m]) => lvl === "WARN" && /^T3  cache bust: Cache expired after a 5m gap/.test(m!)));
  assert.ok(!logs.some(([, m]) => /^T4  cache bust/.test(m!)));
  assert.ok(logs.some(([lvl, m]) => lvl === "INFO" && m === "T3  reply: Done"));
});

function codex(type: string, ms: number, payload: Record<string, unknown>): unknown {
  return { type, timestamp: at(ms), payload };
}

test("prices Codex requests per inference step, preserves explicit item timings and legacy token counts", (t) => {
  const path = join(tempHome(t), "rollout-test.jsonl");
  const started = Date.parse(at(0));
  const a = { input_tokens: 1_000, cached_input_tokens: 900, cache_write_input_tokens: 20, output_tokens: 50, reasoning_output_tokens: 20 };
  const b = { input_tokens: 1_200, cached_input_tokens: 1_100, cache_write_input_tokens: 0, output_tokens: 40, reasoning_output_tokens: 10 };
  const c = { input_tokens: 2_500, cached_input_tokens: 10, output_tokens: 25, reasoning_output_tokens: 15 };
  put(path, jsonl(
    codex("session_meta", 0, { cwd: "/home/dev/.t3/worktrees/my-app/t3-abcdef123456" }),
    codex("event_msg", 0, { type: "task_started", turn_id: "a" }),
    codex("turn_context", 1, { turn_id: "a", model: "gpt-5.4" }),
    codex("response_item", 2, { type: "message", role: "user", content: [{ type: "input_text", text: "Run lookup" }] }),
    codex("response_item", 10, { type: "reasoning", summary: [{ type: "summary_text", text: "Use lookup" }] }),
    codex("response_item", 20, { type: "custom_tool_call", name: "mcp__sample__lookup", call_id: "call_a", id: "item_a", input: "args" }),
    codex("token_usage_record", 21, { turn_id: "a", response_id: "resp_a", usage: a }),
    codex("token_usage_record", 22, { turn_id: "a", response_id: "resp_a", usage: a }),
    codex("event_msg", 23, { type: "token_count", info: { last_token_usage: a, model_context_window: 475000 } }),
    codex("response_item", 30, { type: "function_call", call_id: "call_b", name: "read_file", arguments: '{"path":"README.md"}' }),
    codex("event_msg", 60, { type: "item_completed", started_at_ms: started + 25, completed_at_ms: started + 55, item: { id: "item_a" } }),
    codex("response_item", 62, { type: "custom_tool_call_output", call_id: "call_a", output: "found" }),
    codex("response_item", 70, { type: "function_call_output", call_id: "call_b", output: "contents" }),
    codex("token_usage_record", 80, { turn_id: "a", response_id: "resp_b", usage: b }),
    codex("response_item", 90, { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done" }] }),
    codex("event_msg", 100, { type: "task_complete", duration_ms: 100, time_to_first_token_ms: 9 }),
    codex("turn_context", 120, { turn_id: "b", model: "gpt-5.4" }),
    codex("response_item", 125, { type: "message", role: "assistant", content: [{ type: "output_text", text: "Follow-up" }] }),
    codex("event_msg", 130, { type: "token_count", info: { last_token_usage: c, total_token_usage: c, last_usage_includes_reasoning: false } }),
    codex("event_msg", 140, { type: "token_count", info: { last_token_usage: c, total_token_usage: c, last_usage_includes_reasoning: false } }),
    codex("event_msg", 150, { type: "task_complete" }),
  ));
  const store = loadLocalSession(local(path, "codex"));
  assert.equal(store.provenance, "transcript");
  assert.equal(store.contextWindow, 475_000);
  // Recorded response ids where there are any; otherwise the byte offset of the step's first record.
  assert.deepEqual(store.turns.slice(0, 2).map((turn) => turn.id), ["resp_a", "resp_b"]);
  const positional = /^codex@(\d+)$/.exec(store.turns[2]!.id);
  assert.ok(positional, store.turns[2]!.id);
  assert.equal(readFileSync(path).subarray(Number(positional[1]) - 1, Number(positional[1])).toString(), "\n");
  const first = store.turns[0]!;
  const second = store.turns[1]!;
  const third = store.turns[2]!;
  assert.deepEqual(first.context, {
    cachedTokens: 900, uncachedInputTokens: 100, outputTokens: 50, thinkingTokens: 20,
    mcpTokens: 0, systemTokens: 0, toolsTokens: 0,
  });
  assert.deepEqual(second.context, {
    cachedTokens: 1_100, uncachedInputTokens: 100, outputTokens: 40, thinkingTokens: 10,
    mcpTokens: 0, systemTokens: 0, toolsTokens: 0,
  });
  const totalCost = first.costUsd + second.costUsd;
  assert.ok(Math.abs(totalCost - (200 * 2.5 + 2_000 * 0.25 + 90 * 15) / 1e6) < 1e-12);
  assert.deepEqual(first.spans.slice(1).map(({ kind, startMs, durationMs, detail }) => [kind, startMs, durationMs, detail]), [
    ["mcp", 23, 30, "found"],
  ]);
  assert.deepEqual(second.spans.slice(1).map(({ kind, durationMs, detail }) => [kind, durationMs, detail]), [
    ["tool", 40, "contents"],
  ]);
  assert.equal(first.messages.find((message) => message.thinking)?.thinking, "Use lookup");
  assert.equal(second.messages.find((message) => message.role === "assistant")?.content, "Done");
  assert.equal(third.context.outputTokens, 40);
  assert.equal(third.autopsy?.baselineTurnId, "resp_b");
  assert.equal(third.autopsy?.status, "bust");

  const analytics = computeSessionAnalytics(store);
  assert.equal(analytics.contextWindow, 475_000);
  assert.equal(analytics.bustCount, 1);
  assert.ok(analytics.cacheSavedUsd > 0);
  assert.deepEqual(analytics.contextSeries, [1_000, 1_200, 2_500]);
  assert.deepEqual(analytics.cachedSeries, [900, 1_100, 10]);
  assert.equal(analytics.toolHotspots.length, 2);

  // Net savings subtracts 1h/5m cache write premiums so actual + netSaved === uncached
  const writeTokens = { uncachedInputTokens: 10_000, cachedTokens: 100_000, cacheWriteTokens: 10_000, cacheWrite1hTokens: 10_000, outputTokens: 1_000 };
  const actualWriteCost = estimateTurnCost("claude-opus-5-5", writeTokens);
  const uncachedWriteCost = estimateUncachedCost("claude-opus-5-5", writeTokens);
  const netSaved = estimateCacheSavingsUsd("claude-opus-5-5", writeTokens, actualWriteCost);
  assert.ok(Math.abs(actualWriteCost + netSaved - uncachedWriteCost) < 1e-12);
  assert.ok(netSaved < (100_000 * (4 - 0.2)) / 1e6);

  assert.equal(estimateCacheSavingsUsd("unknown-model-xyz", writeTokens, 0), 0);
  assert.equal(estimateCacheSavingsUsd("claude-opus-5-5", { uncachedInputTokens: 0, cachedTokens: 0, outputTokens: 0 }, 0), 0);
  assert.equal(claudeWindowFrom(undefined), 0, "no evidence, no window");
  assert.equal(claudeWindowFrom({ peakTokens: 190_000, autoCompactAt: 0 }), 0, "190k fits either window");
  assert.equal(claudeWindowFrom({ peakTokens: 200_001, autoCompactAt: 0 }), 1_000_000);
  assert.equal(claudeWindowFrom({ peakTokens: 150_000, autoCompactAt: 167_000 }), 200_000);
  assert.equal(claudeWindowFrom({ peakTokens: 150_000, autoCompactAt: 950_000 }), 0);
});

test("keeps the last 120 turns with a baseline and bounded redacted text", (t) => {
  const path = join(tempHome(t), "long.jsonl");
  const text = "x ".repeat(992) + "sk-proj-" + "a".repeat(40) + " trailing";
  const records = Array.from({ length: 501 }, (_, i) =>
    assistant(`msg-${i}`, i, 0, [{ type: "text", text }], { cache_read_input_tokens: 100, input_tokens: 1 }));
  put(path, jsonl(...records));
  const store = loadLocalSession(local(path, "claude"));
  assert.equal(store.turns.length, 120);
  assert.equal(store.truncatedTurns, 381);
  const fullStore = loadLocalSession(local(path, "claude"), { maxTurns: 0, statsOnly: true });
  assert.equal(fullStore.turns.length, 501);
  assert.equal(fullStore.truncatedTurns, undefined);
  assert.equal(store.turns[0]!.id, "msg-381");
  assert.equal(store.turns[0]!.autopsy?.baselineTurnId, "msg-380");
  assert.equal(store.turns.at(-1)!.index, 501);
  const content = store.turns.at(-1)!.messages[0]!.content;
  assert.ok(content.length <= 2_000);
  assert.ok(!content.includes("sk-proj-"));
  assert.match(content, /\[redacted\]/);
});

test("skips a partial leading record when reading a large transcript tail and closes the file", (t) => {
  const path = join(tempHome(t), "large.jsonl");
  put(path, jsonl(assistant("outside-window", 0, 0, [{ type: "text", text: "Old" }], { output_tokens: 1 })));
  truncateSync(path, 25 * 1024 * 1024);
  appendFileSync(path, "\n" + jsonl(assistant("inside-window", 1, 0, [{ type: "text", text: "Recent" }], { output_tokens: 2 })));
  const before = process.platform === "linux" ? readdirSync("/proc/self/fd").length : undefined;
  const store = loadLocalSession(local(path, "claude"));
  assert.deepEqual(store.turns.map((turn) => turn.id), ["inside-window"]);
  assert.equal(store.turns[0]!.context.outputTokens, 2);
  const fullStatsStore = loadLocalSession(local(path, "claude"), { maxTurns: 0, statsOnly: true });
  assert.deepEqual(fullStatsStore.turns.map((turn) => turn.id), ["outside-window", "inside-window"]);
  if (before !== undefined) assert.equal(readdirSync("/proc/self/fd").length, before);
});

test("polls for appended turns and stops checking the file when closed", async (t) => {
  const path = join(tempHome(t), "watched.jsonl");
  const response = (id: string) => jsonl(assistant(id, 0, 0, [{ type: "text", text: id }], { output_tokens: 1 }));
  put(path, response("one"));
  const updates: string[][] = [];
  let notify: () => void = () => {};
  const nextUpdate = new Promise<void>((resolve) => { notify = resolve; });
  const watcher = watchLocalSession(local(path, "claude"), (store: VrelStore) => {
    updates.push(store.turns.map((turn) => turn.id));
    notify();
  });
  t.after(() => watcher.close());
  await delay(1_050);
  assert.deepEqual(updates, []);
  appendFileSync(path, response("two"));
  const timeout = new AbortController();
  try {
    await Promise.race([
      nextUpdate,
      delay(2_500, undefined, { signal: timeout.signal }).then(() => assert.fail("Watcher never reported the append")),
    ]);
  } finally {
    timeout.abort();
  }
  assert.deepEqual(updates, [["one", "two"]]);
  watcher.close();
  appendFileSync(path, response("three"));
  await delay(1_050);
  assert.deepEqual(updates, [["one", "two"]]);
});

test("cli sessions subcommand outputs discovered sessions as JSON", (t) => {
  const home = tempHome(t);
  put(
    join(home, ".claude", "projects", "-home-dev-demo-repo", "sess-cli.jsonl"),
    jsonl(assistant("m1", 0, 0, [{ type: "text", text: "ok" }], { output_tokens: 4 })),
    200,
  );
  const raw = execFileSync(process.execPath, [join(process.cwd(), "src", "cli.ts"), "sessions"], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: "", CODEX_HOME: "" },
  });
  const listed = JSON.parse(raw) as { schemaVersion: number; sessions: Array<{ id: string; kind: string; label: string }> };
  assert.equal(listed.schemaVersion, 1);
  const list = listed.sessions;
  assert.equal(list.length, 1);
  assert.equal(list[0]!.id, "sess-cli");
  assert.equal(list[0]!.kind, "claude");
  assert.match(list[0]!.label, /demo-repo/);
});

test("shared redactSecrets masks Bearer, JWT, GitHub PAT, Slack, and raw/JSON-escaped PEM keys", () => {
  const sample = JSON.stringify({
    auth: "Bearer abcdefghijklmnopqrstuvwxyz012345",
    jwt: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    pat: "github_pat_11ABCDEF0123456789_abcdefghijklmnop",
    slack: "xoxb-1234567890-1234567890123-secret",
    pem: "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQE\n-----END PRIVATE KEY-----",
    pemCrlf: "-----BEGIN RSA PRIVATE KEY-----\r\nMIIEvQIBADANBgkqhkiG9w0BAQE\r\n-----END RSA PRIVATE KEY-----",
    ok: "keep-me",
  });
  const cleaned = redactSecrets(sample);
  const parsed = JSON.parse(cleaned) as Record<string, string>;
  assert.equal(parsed.auth, "[redacted]");
  assert.equal(parsed.jwt, "[redacted]");
  assert.equal(parsed.pat, "[redacted]");
  assert.equal(parsed.slack, "[redacted]");
  assert.equal(parsed.pem, "[redacted]");
  assert.equal(parsed.pemCrlf, "[redacted]");
  assert.equal(parsed.ok, "keep-me");
});

test("worktree paths unwrap to repo name and vrel stats aggregates across sessions", (t) => {
  const home = tempHome(t);
  const nowSec = Math.floor(Date.now() / 1000);
  put(
    join(home, ".claude", "projects", "-home-dev--t3-worktrees-rocket-t3-1234abcd", "s1.jsonl"),
    jsonl(
      { type: "user", cwd: "/home/dev/.t3/worktrees/rocket/t3-1234abcd", timestamp: at(0), message: { content: "hi" } },
      assistant("m1", 50, 0, [{ type: "text", text: "ok" }], { input_tokens: 1_000, cache_read_input_tokens: 9_000, output_tokens: 200 }),
    ),
    nowSec,
  );
  put(
    join(home, ".claude", "projects", "-home-dev-claude-wt", "s2.jsonl"),
    jsonl(
      { type: "user", cwd: "/home/dev/billing-core/.claude/worktrees/feat-auth", timestamp: at(0), message: { content: "hi" } },
      assistant("m2", 50, 0, [{ type: "text", text: "ok" }], { input_tokens: 1_000, cache_read_input_tokens: 9_000, output_tokens: 200 }),
    ),
    nowSec - 10,
  );
  const found = discoverLocalSessions({ home, claudeConfigDir: "", codexHome: "" });
  assert.equal(found[0]!.label, "claude · rocket");
  assert.equal(found[1]!.label, "claude · billing-core");

  const stats = collectCrossSessionStats({ home, claudeConfigDir: "", codexHome: "", days: 7 });
  assert.equal(stats.sessionCount, 2);
  assert.equal(stats.turnCount, 2);
  assert.ok(stats.projects.some((p) => p.name === "rocket"));
  assert.ok(stats.projects.some((p) => p.name === "billing-core"));
  assert.ok(stats.cacheSavedUsd > 0);
  assert.ok(Math.abs(stats.totalCostUsd + stats.cacheSavedUsd - stats.uncachedEquivalentUsd) < 1e-12);
  const report = formatStatsReport(stats, false);
  assert.match(report, /AGENT STATS/);
  assert.match(report, /RE-SENT BY BUSTS/);
  assert.match(report, /20k in \(18k cached, 2\.0k new\)/);
  assert.doesNotMatch(report, /\$\d/, "stats reports tokens by default, never dollars");
  assert.match(report, /rocket/);
  const usdReport = formatStatsReport(stats, false, false, true);
  assert.match(usdReport, /Est\. API-equivalent \$\d/, "--usd adds the estimated API-equivalent line");

  const cliOut = execFileSync(process.execPath, [join(process.cwd(), "src", "cli.ts"), "stats", "--days", "7", "--json"], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: "", CODEX_HOME: "" },
  });
  const parsed = JSON.parse(cliOut) as { sessionCount: number; projects: Array<{ name: string }> };
  assert.equal(parsed.sessionCount, 2);
  assert.ok(parsed.projects.some((p) => p.name === "rocket"));

  assert.throws(
    () => execFileSync(process.execPath, [join(process.cwd(), "src", "cli.ts"), "stats", "--days", "-5"], {
      stdio: "pipe",
      env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", GEMINI_HOME: "", GEMINI_CLI_HOME: "" },
    }),
  );
});

test("discovers and parses Antigravity/Neon and Gemini CLI sessions with effort-suffix pricing", (t) => {
  const home = tempHome(t);
  const nowSec = Math.floor(Date.now() / 1000);
  const agyDir = join(home, ".t3", "userdata", "providers", "antigravity", "acct1", "antigravity-acp", "brain", "conv-neon-1234", ".system_generated", "logs");
  put(
    join(agyDir, "transcript.jsonl"),
    jsonl(
      { step_index: 0, type: "USER_INPUT", created_at: at(0), content: "<USER_REQUEST><t3_code_instructions>ignore</t3_code_instructions><user_request>Build vrel</user_request></USER_REQUEST>" },
      {
        step_index: 1, type: "PLANNER_RESPONSE", created_at: at(1_000), model: "gemini-4-neon-high",
        input_tokens: 10_000, cache_read_tokens: 0, output_tokens: 500, thinking: "Check files",
        content: "Checking repo",
        tool_calls: [
          { name: "read_file", args: { Path: "/home/dev/Projects/vrel/package.json" } },
          { name: "mcp_t3-code_delegate_task", args: { task: "review" } },
        ],
      },
      { step_index: 2, type: "GENERIC", created_at: at(3_000), status: "DONE", content: `Created At: ${at(3_000)}\nCompleted At: ${at(4_200)}\n{}` },
      { step_index: 3, type: "GENERIC", created_at: at(3_500), status: "ERROR", error: "boom", content: `Created At: ${at(3_500)}\nCompleted At: ${at(5_000)}\nfailed` },
      {
        step_index: 4, type: "PLANNER_RESPONSE", created_at: at(6_000), model: "gemini-4-neon-high",
        input_tokens: 1_000, cache_read_tokens: 10_000, output_tokens: 400, content: "All set",
      },
      { step_index: 5, type: "CHECKPOINT", created_at: at(7_000), input_tokens: 500, cache_read_tokens: 10_500, output_tokens: 200, content: "Compacted" },
    ),
    nowSec,
  );
  // transcript_full.jsonl should be ignored so sessions aren't duplicated
  put(join(agyDir, "transcript_full.jsonl"), "{}", nowSec);

  const cliPath = join(home, ".gemini", "tmp", "projhash", "chats", "session-2026-12-06.json");
  put(
    cliPath,
    JSON.stringify({
      sessionId: "gem-cli-1",
      messages: [
        { id: "u1", timestamp: at(0), type: "user", content: "Inspect tests" },
        {
          id: "g1", timestamp: at(2_000), type: "gemini", model: "gemini-2.5-pro",
          content: "Running checks",
          thoughts: [{ description: "Verify test suite" }],
          toolCalls: [{ id: "tc1", name: "run_shell", args: { cmd: "npm test" }, timestamp: at(2_100), completedAt: at(2_600), status: "success", result: "ok" }],
          tokens: { input: 20_000, cached: 15_000, output: 300, thoughts: 100 },
        },
      ],
    }),
    nowSec - 20,
  );

  const found = discoverLocalSessions({ home, claudeConfigDir: "", codexHome: "", geminiHome: "" });
  assert.equal(found.length, 2);
  assert.equal(found[0]!.kind, "gemini");
  assert.equal(found[0]!.id, "conv-neon-1234");
  assert.equal(found[0]!.label, "antigravity · vrel");
  assert.equal(found[1]!.kind, "gemini");
  // The legacy file's project folder names the project; its header names the session.
  assert.equal(found[1]!.label, "gemini · projhash");
  assert.equal(found[1]!.id, "gem-cli-1");

  const neonStore = loadLocalSession(found[0]!);
  assert.equal(neonStore.turns.length, 3);
  const t1 = neonStore.turns[0]!;
  assert.equal(t1.provider, "gemini");
  assert.equal(t1.model, "gemini-4-neon-high");
  assert.equal(t1.context.uncachedInputTokens, 10_000);
  assert.equal(t1.context.cachedTokens, 0);
  // gemini-4-neon-high normalizes to gemini-4-neon ($3 in / $0.15 cached / $15 out)
  assert.ok(Math.abs(t1.costUsd - (10_000 * 3 + 500 * 15) / 1e6) < 1e-12);
  assert.equal(t1.durationMs, 4_000);
  assert.equal(t1.ttftMs, 2_000);
  assert.deepEqual(t1.spans.slice(1).map((s) => [s.kind, s.name, s.startMs, s.durationMs, s.status]), [
    ["tool", "read_file", 2_000, 1_200, "ok"],
    ["mcp", "mcp_t3-code_delegate_task", 2_500, 1_500, "error"],
  ]);
  assert.equal(t1.messages[0]!.content, "Build vrel");
  assert.equal(neonStore.turns[1]!.autopsy?.status, "hit");
  assert.equal(neonStore.turns[2]!.id, "checkpoint-5");

  const gemStore = loadLocalSession(found[1]!);
  assert.equal(gemStore.turns.length, 1);
  assert.equal(gemStore.turns[0]!.context.cachedTokens, 15_000);
  assert.equal(gemStore.turns[0]!.context.uncachedInputTokens, 5_000);
  assert.equal(gemStore.turns[0]!.context.thinkingTokens, 100);
  assert.equal(gemStore.turns[0]!.spans.length, 2);

  const stats = collectCrossSessionStats({ home, claudeConfigDir: "", codexHome: "", geminiHome: "", days: 7 });
  assert.equal(stats.sessionCount, 2);
  assert.equal(stats.turnCount, 4);
  assert.ok(stats.totalCostUsd > 0);
  assert.ok(stats.cacheSavedUsd > 0);

  // Orchestrator Neon pricing & exact lookup before effort-suffix stripping
  assert.equal(
    estimateTurnCost("gemini-pro-orchestrator-neon", { uncachedInputTokens: 1_000_000, cachedTokens: 0, outputTokens: 0 }),
    3,
  );
  assert.equal(
    estimateTurnCost("gpt-5.1-codex-max", { uncachedInputTokens: 1_000_000, cachedTokens: 0, outputTokens: 0 }),
    1.25,
  );

  // Partial/truncated Gemini CLI JSON throws so watchLocalSession retries instead of blanking
  const partialPath = join(home, ".gemini", "tmp", "projhash", "chats", "session-partial.json");
  put(partialPath, '{"messages":[{"id":"u1"', nowSec - 30);
  assert.throws(() => loadLocalSession({ id: "session-partial", kind: "gemini", label: "gemini · partial", path: partialPath, mtimeMs: nowSec * 1000, sizeBytes: 24 }));
});

test("vrel doctor reports spend, bust culprits with fixes, retry loops, and redacts commands", (t) => {
  const home = tempHome(t);
  const nowSec = Math.floor(Date.now() / 1000);
  const key = "sk-ant-abcdefghijklmnopqrstuvwxyz1234567890";
  const warm = { input_tokens: 50, cache_read_input_tokens: 20_000, output_tokens: 30 };
  const cold = { input_tokens: 20_050, output_tokens: 30 };
  const bash = (id: string) => ({ type: "tool_use", id, name: "Bash", input: { command: `API_KEY=${key} npm test` } });
  const fail = (id: string, ms: number) => user(ms, [{ type: "tool_result", tool_use_id: id, content: "exit 1: FAIL test/a.test.ts", is_error: true }]);
  put(
    join(home, ".claude", "projects", "-home-dev-rocket", "s1.jsonl"),
    jsonl(
      { type: "user", cwd: "/home/dev/rocket", timestamp: at(0), message: { content: "fix the tests" } },
      assistant("m1", 100, 0, [bash("b1")], warm),
      fail("b1", 200),
      assistant("m2", 300, 0, [bash("b2")], warm),
      fail("b2", 400),
      assistant("m3", 500, 0, [bash("b3")], warm),
      fail("b3", 600),
      assistant("m4", 700, 0, [{ type: "text", text: "switching" }], cold, "claude-opus-4-6"),
    ),
    nowSec,
  );
  const report = collectDoctorReport({ home, claudeConfigDir: "", codexHome: "", days: 7 });
  assert.equal(report.sessionCount, 1);
  assert.equal(report.turnCount, 4);
  assert.equal(report.errorCount, 3);
  assert.ok(report.bustCount >= 1);
  assert.equal(report.bustCauses[0]!.cause, "modelSwitch");
  assert.match(report.bustCauses[0]!.fix, /model/i);
  assert.equal(report.failures[0]!.tool, "Bash");
  assert.equal(report.failures[0]!.errors, 3);
  assert.equal(report.retryLoops[0]!.failures, 3);
  assert.ok(report.retryLoops[0]!.maxStreak >= 3);
  assert.ok(!JSON.stringify(report).includes(key), "doctor output must never leak a secret");

  const text = formatDoctorReport(report, false);
  for (const heading of ["DOCTOR", "1  TOKENS & CACHE", "2  WHY THE CACHE BROKE", "3  FAILING COMMANDS & RETRY LOOPS", "4  WHERE THE CONTEXT WENT", "Near the window"]) {
    assert.ok(text.includes(heading), `missing ${heading}`);
  }
  assert.match(text, /fix:/);
  assert.match(text, /npm test/);
  assert.ok(!text.includes(key));
  assert.doesNotMatch(text, /\x1b\[/);
  assert.doesNotMatch(text, /\$\d/, "doctor reports tokens by default, never dollars");
  assert.match(formatDoctorReport(report, false, false, true), /Est\. API-equivalent \$\d/);

  // findings[] is the agent-facing view: unique ids, a fix on each, and a session id to inspect next
  const ids = report.findings.map((f) => f.id);
  assert.equal(new Set(ids).size, ids.length, "finding ids must be unique");
  const loopFinding = report.findings.find((f) => f.kind === "retryLoop");
  assert.ok(loopFinding, "the retry loop must surface as a finding");
  assert.match(loopFinding.id, /^retry-loop\.Bash\./);
  assert.equal(loopFinding.impact.count, 3);
  assert.equal(loopFinding.severity, "error", "3 failures in a row is an error-severity loop");
  assert.equal(loopFinding.sessions[0]?.id, report.retryLoops[0]!.sessionId);
  for (const f of report.findings) {
    assert.ok(f.fix.length > 0 && f.evidence.length > 0, `${f.id} needs a fix and evidence`);
  }

  // --share produces an anonymous receipt with no project names or command excerpts
  const shareText = formatDoctorReport(report, false, true);
  assert.match(shareText, /DOCTOR RECEIPT/);
  assert.ok(!shareText.includes("rocket"), "doctor --share must omit project names");
  assert.ok(!shareText.includes("npm test"), "doctor --share must omit command excerpts");

  const env = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", GEMINI_HOME: "", NO_COLOR: "1", FORCE_COLOR: undefined };
  const cli = join(process.cwd(), "src", "cli.ts");
  const cliText = execFileSync(process.execPath, [cli, "doctor", "--days", "7"], { encoding: "utf8", env });
  assert.match(cliText, /WHY THE CACHE BROKE/);
  assert.ok(!cliText.includes(key));
  const parsed = JSON.parse(execFileSync(process.execPath, [cli, "doctor", "--days", "7", "--json"], { encoding: "utf8", env })) as {
    sessionCount: number; retryLoops: Array<{ tool: string }>;
  };
  assert.equal(parsed.sessionCount, 1);
  assert.equal(parsed.retryLoops[0]!.tool, "Bash");
  assert.throws(() => execFileSync(process.execPath, [cli, "doctor", "--days", "-1"], { stdio: "pipe", env }));
});

test("context handoff prompts extract the real user message and doctor sorts context pressure highest-first", (t) => {
  const home = tempHome(t);
  const nowSec = Math.floor(Date.now() / 1000);
  const handoffPrompt = [
    "<user_request>",
    "Context handoff (full_thread_summary):",
    "Provider context handoff. Thread: abc.",
    "[Historical user] old question",
    "",
    "User message:",
    "Make the fleet screen super crisp and clean",
    "</user_request>",
  ].join("\n");
  put(
    join(home, ".claude", "projects", "-home-dev-app", "low.jsonl"),
    jsonl(
      { type: "user", cwd: "/home/dev/app", timestamp: at(0), message: { content: handoffPrompt } },
      { type: "system", subtype: "compact_boundary", timestamp: at(50), compactMetadata: { trigger: "auto", preTokens: 180_000 } },
      assistant("m1", 100, 0, [{ type: "text", text: "ok" }], { input_tokens: 155_000, output_tokens: 20 }),
    ),
    nowSec,
  );
  put(
    join(home, ".claude", "projects", "-home-dev-app", "high.jsonl"),
    jsonl(
      { type: "user", cwd: "/home/dev/app", timestamp: at(0), message: { content: "urgent high context thread" } },
      // Claude Code compacted on its own at 180k: that shows this session's 200k window.
      { type: "system", subtype: "compact_boundary", timestamp: at(50), compactMetadata: { trigger: "auto", preTokens: 180_000 } },
      assistant("m2", 100, 0, [{ type: "text", text: "ok" }], { input_tokens: 192_000, output_tokens: 20 }),
    ),
    nowSec - 120,
  );
  const found = discoverLocalSessions({ home, claudeConfigDir: "", codexHome: "", geminiHome: "" });
  const handedOff = found.find((s) => s.path.endsWith("low.jsonl"));
  assert.ok(handedOff);
  assert.equal(handedOff.summary, "Make the fleet screen super crisp and clean");

  const report = collectDoctorReport({ home, claudeConfigDir: "", codexHome: "", geminiHome: "", days: 7 });
  assert.equal(report.contextPressure.length, 2);
  assert.ok(
    report.contextPressure[0]!.contextFillRatio > report.contextPressure[1]!.contextFillRatio,
    "highest context fill ratio must sort first even when older",
  );
});

test("review regressions: credential redaction, Codex nonzero exit preservation, long error tail, non-consecutive errors, and 1s transcript cache drop", (t) => {
  const home = tempHome(t);
  const nowSec = Math.floor(Date.now() / 1000);
  const apiKey = "sk-ant-pathsecretvalue1234567890";
  const dbPass = "superSecretDbPass99";
  const redisPass = "redisOnlyPass77";
  const envPass = "envSecretPass88";
  const pathTok = "plainTokenInPath55";

  // 1. Redact DB URLs, password-only Redis URLs, quoted PASSWORD=, TOKEN= in paths, and keep valid JSON on exportBundle
  const safePath = join(home, ".claude", "projects", `-home-dev-${apiKey}-TOKEN=${pathTok}`, "s-redact.jsonl");
  const longErr = `${"warning line\n".repeat(250)}FATAL_FINAL_LINE: compilation aborted`;
  const longPrefix = "echo " + "a".repeat(90);
  put(
    safePath,
    jsonl(
      { type: "user", cwd: "/home/dev/app", timestamp: at(0), message: { content: `connect postgres://admin:${dbPass}@db.internal:5432/prod and redis://:${redisPass}@cache.internal:6379/0` } },
      assistant("m1", 1_000, 0, [
        { type: "tool_use", id: "b1", name: "Bash", input: { command: `PASSWORD="${envPass}" ${longPrefix}_one` } },
      ], { input_tokens: 50, cache_read_input_tokens: 160_000, output_tokens: 20 }),
      user(1_500, [{ type: "tool_result", tool_use_id: "b1", content: longErr, is_error: true }]),
      // Different Bash command sharing the first 80+ chars must NOT trigger a 2x retry streak,
      // and a 1s idle gap with a 6m slow TTFT must NOT be blamed on 5m cache TTL
      user(2_500, [{ type: "text", text: "next step" }]),
      assistant("m2", 362_500, 0, [
        { type: "tool_use", id: "b2", name: "Bash", input: { command: `PASSWORD="${envPass}" ${longPrefix}_two` } },
      ], { input_tokens: 160_050, cache_read_input_tokens: 0, output_tokens: 20 }),
      user(363_000, [{ type: "tool_result", tool_use_id: "b2", content: "fatal: different command failed", is_error: true }]),
    ),
    nowSec,
  );
  const claudeLoaded = loadLocalSession(local(safePath, "claude"));
  // Long error keeps its final line beyond the 2,000-char cap
  const b1Span = claudeLoaded.turns[0]!.spans.find((s) => s.id === "b1");
  assert.ok(b1Span && b1Span.detail.includes("FATAL_FINAL_LINE"), "long failed tool output must preserve final error line");
  // Exported bundle with quoted PASSWORD= stays valid JSON and redacts the secret
  const exportedPath = join(home, "out.vrel.json");
  exportBundle(claudeLoaded, exportedPath);
  const reloaded = loadBundle(exportedPath);
  assert.equal(reloaded.turns.length, 2);
  const rawExported = readFileSync(exportedPath, "utf8");
  assert.ok(!rawExported.includes(envPass), "exported bundle must redact quoted PASSWORD=");
  assert.ok(!rawExported.includes(redisPass), "exported bundle must redact password-only redis URL");

  // Same-model 1s idle gap with slow TTFT is NOT falsely labeled as TTL expiry
  assert.equal(claudeLoaded.turns[1]!.autopsy?.status, "bust");
  assert.doesNotMatch(claudeLoaded.turns[1]!.autopsy!.rootCause, /TTL expired/i);

  const doc = collectDoctorReport({ home, claudeConfigDir: "", codexHome: "", geminiHome: "", days: 7 });
  const docJson = JSON.stringify(doc);
  assert.ok(!docJson.includes(apiKey), "doctor JSON must redact API key in contextPressure.path");
  assert.ok(!docJson.includes(pathTok), "doctor JSON must redact TOKEN= in contextPressure.path");
  assert.ok(!docJson.includes(dbPass), "doctor JSON must redact DB URL password");
  assert.ok(!docJson.includes(redisPass), "doctor JSON must redact password-only Redis URL");
  assert.ok(!docJson.includes(envPass), "doctor JSON must redact PASSWORD= assignment");
  assert.equal(doc.retryLoops.length, 0, "two different Bash commands sharing first 80 chars must not trigger a retry loop");
  assert.ok(!doc.bustCauses.some((c) => ["ttl", "ttl5m", "idle"].includes(c.cause)), "1s gap with slow TTFT must not blame the cache TTL");

  // 2. Codex: preserve item_completed stderr, detect negative exit_code -1, ignore stdout "Exit code: 7" after Output:
  const codexPath = join(home, ".codex", "sessions", "2026", "12", "06", "rollout-fail.jsonl");
  put(
    codexPath,
    jsonl(
      codex("task_started", 0, { turn_id: "t1", model: "gpt-6.2-sol" }),
      { type: "response_item", timestamp: at(50), payload: { type: "function_call", call_id: "call_a", name: "shell", arguments: '{"cmd":"false"}' } },
      codex("item_completed", 100, {
        turn_id: "t1",
        item: { type: "CommandExecution", call_id: "call_a", id: "item_a", command: "false", status: "failed", aggregated_output: "original_stderr_boom" },
      }),
      { type: "response_item", timestamp: at(150), payload: { type: "function_call_output", call_id: "call_a", output: "ok neutral wrapper" } },
      { type: "response_item", timestamp: at(200), payload: { type: "function_call", call_id: "call_b", name: "shell", arguments: '{"cmd":"kill -9 $$"}' } },
      { type: "response_item", timestamp: at(250), payload: { type: "function_call_output", call_id: "call_b", output: '{"exit_code":-1,"output":"killed"}' } },
      { type: "response_item", timestamp: at(300), payload: { type: "function_call", call_id: "call_c", name: "shell", arguments: '{"cmd":"echo Exit code: 7"}' } },
      { type: "response_item", timestamp: at(350), payload: { type: "function_call_output", call_id: "call_c", output: "Process exited with code 0\nOutput:\nExit code: 7\n" } },
      codex("token_count", 400, {
        turn_id: "t1",
        info: { last_token_usage: { input_tokens: 1_000, cached_input_tokens: 800, output_tokens: 50 } },
      }),
    ),
    nowSec,
  );
  const codexStore = loadLocalSession(local(codexPath, "codex"));
  const spans = codexStore.turns[0]!.spans;
  const spanA = spans.find((s) => s.id === "call_a");
  const spanB = spans.find((s) => s.id === "call_b");
  const spanC = spans.find((s) => s.id === "call_c");
  assert.equal(spanA?.status, "error", "function_call_output must not clear earlier item_completed failure");
  assert.ok(spanA?.detail.includes("original_stderr_boom"), "neutral function_call_output must not overwrite earlier stderr");
  assert.equal(spanB?.status, "error", "stringified JSON with negative exit_code -1 must register as failed");
  assert.equal(spanC?.status, "ok", "successful command printing Exit code: 7 in stdout must stay ok");

  // 3. Round-3 & round-4 structural edge cases: backslash/escaped-quote in unquoted PASSWORD=,
  //    lossless embedded JSON preserving 64-bit ints & __proto__, Codex result:null fallback to aggregated_output,
  //    >350-char commands differing vs identical with changed timeout, and truly missing Claude request timestamp.
  const bsPass = "leftSide\\rightSuffix99";
  const bsQuotePass = 'leftQuote\\"quoteSuffix77';
  const bsStore: VrelStore = {
    ...codexStore,
    turns: [{
      ...codexStore.turns[0]!,
      rawRequestJson: `{"__proto__":{"keep":"\\u0061\\/b"},"bigId":9007199254740993,"auth":{"password":"escPrefix\\"escSuffix88"},"cmd":"PASSWORD=leftSide\\\\rightSuffix99 run","cmd2":"PASSWORD=leftQuote\\\\\\"quoteSuffix77 run"}`,
      rawResponseJson: "{PASSWORD=malformedBracketSecret55}",
    }],
  };
  const bsPath = join(home, "bs.vrel.json");
  exportBundle(bsStore, bsPath);
  const bsRaw = readFileSync(bsPath, "utf8");
  assert.ok(!bsRaw.includes("rightSuffix99"), "backslash in unquoted PASSWORD= must not leak suffix");
  assert.ok(!bsRaw.includes("quoteSuffix77"), "escaped quote in unquoted PASSWORD= must not leak suffix");
  assert.ok(!bsRaw.includes("escSuffix88"), "escaped quote in rawRequestJson password must not leak suffix");
  assert.ok(!bsRaw.includes("malformedBracketSecret55"), "malformed bracketed payload must still redact PASSWORD=");
  const bsReloaded = loadBundle(bsPath);
  assert.ok(bsReloaded.turns[0]!.rawRequestJson.includes("9007199254740993"), "embedded JSON must preserve >53-bit integer precision");
  assert.ok(bsReloaded.turns[0]!.rawRequestJson.includes('"__proto__":{"keep":"\\u0061\\/b"}'), "unchanged JSON strings must survive byte-for-byte");
  assert.doesNotThrow(() => JSON.parse(bsReloaded.turns[0]!.rawRequestJson), "embedded rawRequestJson must remain valid JSON");

  const codexEdgePath = join(home, ".codex", "sessions", "2026", "12", "06", "rollout-edge.jsonl");
  put(
    codexEdgePath,
    jsonl(
      codex("task_started", 0, { turn_id: "te", model: "gpt-6.2-sol" }),
      { type: "response_item", timestamp: at(10), payload: { type: "function_call", call_id: "c_fail7", name: "shell", arguments: '{"cmd":"bad"}' } },
      { type: "response_item", timestamp: at(20), payload: { type: "function_call_output", call_id: "c_fail7", output: "Exit code: 7\nFinal output:\nExit code: 0\n" } },
      { type: "response_item", timestamp: at(30), payload: { type: "function_call", call_id: "c_ok0", name: "shell", arguments: '{"cmd":"good"}' } },
      { type: "response_item", timestamp: at(40), payload: { type: "function_call_output", call_id: "c_ok0", output: "Script completed\nOutput:\nExit code: 7\n" } },
      { type: "response_item", timestamp: at(50), payload: { type: "function_call", call_id: "c_stderr", name: "shell", arguments: '{"cmd":"failstderr"}' } },
      codex("item_completed", 60, {
        turn_id: "te",
        item: { type: "CommandExecution", call_id: "c_stderr", id: "item_stderr", command: "failstderr", status: "failed", result: null, aggregated_output: "agg_stderr_diag" },
      }),
      { type: "response_item", timestamp: at(70), payload: { type: "function_call_output", call_id: "c_stderr", output: "neutral wrapper" } },
      codex("token_count", 80, { turn_id: "te", info: { last_token_usage: { input_tokens: 1_000, cached_input_tokens: 800, output_tokens: 20 } } }),
    ),
    nowSec,
  );
  const edgeSpans = loadLocalSession(local(codexEdgePath, "codex")).turns[0]!.spans;
  assert.equal(edgeSpans.find((s) => s.id === "c_fail7")?.status, "error");
  assert.equal(edgeSpans.find((s) => s.id === "c_ok0")?.status, "ok");
  assert.ok(edgeSpans.find((s) => s.id === "c_stderr")?.detail.includes("agg_stderr_diag"), "result:null must fall back to aggregated_output");

  const home2 = tempHome(t);
  const longShared = "echo " + "x".repeat(360);
  put(
    join(home2, ".claude", "projects", "-home-dev-long", "long.jsonl"),
    jsonl(
      { type: "user", cwd: "/home/dev/long", timestamp: at(0), message: { content: "run" } },
      assistant("lm1", 1_000, 0, [{ type: "tool_use", id: "lb1", name: "Bash", input: { command: `${longShared}_ONE`, timeout: 5000 } }], { input_tokens: 50, cache_read_input_tokens: 20_000, output_tokens: 10 }),
      // Omit timestamp on tool_result so lm2 truly has no request timestamp
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "lb1", content: "fail 1", is_error: true }] } },
      assistant("lm1b", 2_000, 0, [{ type: "tool_use", id: "lb1b", name: "Bash", input: { command: `${longShared}_ONE`, timeout: 5000 } }], { input_tokens: 50, cache_read_input_tokens: 20_000, output_tokens: 10 }),
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "lb1b", content: "fail 1b", is_error: true }] } },
      assistant("lm2", 400_000, 0, [{ type: "tool_use", id: "lb2", name: "Bash", input: { command: `${longShared}_TWO`, timeout: 5000 } }], { input_tokens: 20_050, cache_read_input_tokens: 0, output_tokens: 10 }),
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "lb2", content: "fail 2", is_error: true }] } },
    ),
    nowSec,
  );
  const doc2 = collectDoctorReport({ home: home2, claudeConfigDir: "", codexHome: "", geminiHome: "", days: 7 });
  assert.equal(doc2.retryLoops.length, 0, "commands differing after char 350 must not extend a run of 2 into a loop of 3");
  assert.ok(!doc2.bustCauses.some((c) => ["ttl", "ttl5m", "idle"].includes(c.cause)), "truly missing request timestamp with late reply must not blame the cache TTL");

  // Same >350-char command retried with only timeout changed MUST still register as a 2x retry streak
  const home3 = tempHome(t);
  put(
    join(home3, ".claude", "projects", "-home-dev-retry", "retry.jsonl"),
    jsonl(
      { type: "user", cwd: "/home/dev/retry", timestamp: at(0), message: { content: "run" } },
      assistant("rm1", 1_000, 0, [{ type: "tool_use", id: "rb1", name: "Bash", input: { timeout: 5000, command: `${longShared}_SAME` } }], { input_tokens: 50, cache_read_input_tokens: 20_000, output_tokens: 10 }),
      user(1_100, [{ type: "tool_result", tool_use_id: "rb1", content: "fail 1", is_error: true }]),
      assistant("rm2", 2_000, 0, [{ type: "tool_use", id: "rb2", name: "Bash", input: { timeout: 10000, command: `${longShared}_SAME` } }], { input_tokens: 50, cache_read_input_tokens: 20_000, output_tokens: 10 }),
      user(2_100, [{ type: "tool_result", tool_use_id: "rb2", content: "fail 2", is_error: true }]),
      assistant("rm3", 3_000, 0, [{ type: "tool_use", id: "rb3", name: "Bash", input: { timeout: 20000, command: `${longShared}_SAME` } }], { input_tokens: 50, cache_read_input_tokens: 20_000, output_tokens: 10 }),
      user(3_100, [{ type: "tool_result", tool_use_id: "rb3", content: "fail 3", is_error: true }]),
    ),
    nowSec,
  );
  const doc3 = collectDoctorReport({ home: home3, claudeConfigDir: "", codexHome: "", geminiHome: "", days: 7 });
  assert.equal(doc3.retryLoops.length, 1, "identical >350-char command retried with different timeouts must form a loop of 3");
  assert.equal(doc3.retryLoops[0]!.maxStreak, 3);
  assert.equal(doc3.retryLoops[0]!.failures, 3);
  assert.ok(bsQuotePass.length > 0);
});

test("S+++ accuracy: true turn-time cutoff, honest transcript cache-diff, errorSnippet ignores passing tests, and 3 unrelated failures are not a retry loop", (t) => {
  const home = tempHome(t);
  const nowSec = Math.floor(Date.now() / 1000);
  const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
  const path = join(home, ".claude", "projects", "-home-dev-cutoff", "mixed.jsonl");
  const testOut = [
    "✔ reports model switch when otherwise reusable tokens are missing (0.5ms)",
    "✖ failing tests:",
    "AssertionError: expected 1 to equal 2",
  ].join("\n");
  put(
    path,
    jsonl(
      { type: "user", cwd: "/home/dev/cutoff", timestamp: tenDaysAgo, message: { content: "old 10d task" } },
      { type: "assistant", timestamp: tenDaysAgo, message: { id: "old1", model: "claude-sonnet-4-6", content: [{ type: "text", text: "old reply" }], usage: { input_tokens: 1000, output_tokens: 50 } } },
      { type: "user", cwd: "/home/dev/cutoff", timestamp: at(0), message: { content: "new task" } },
      assistant("n1", 100, 0, [{ type: "tool_use", id: "tb1", name: "Bash", input: { command: "npm test" } }], { input_tokens: 50, cache_read_input_tokens: 20_000, output_tokens: 20 }),
      user(200, [{ type: "tool_result", tool_use_id: "tb1", content: testOut, is_error: true }]),
      assistant("n2", 300, 0, [{ type: "tool_use", id: "tb2", name: "Bash", input: { command: "git status" } }], { input_tokens: 20_050, cache_read_input_tokens: 0, output_tokens: 20 }),
      user(400, [{ type: "tool_result", tool_use_id: "tb2", content: "fatal: not a git repo", is_error: true }]),
      assistant("n3", 500, 0, [{ type: "tool_use", id: "tb3", name: "Bash", input: { command: "rg foo src/billing.ts && curl https://example.com/skip.ts" } }], { input_tokens: 50, cache_read_input_tokens: 20_000, output_tokens: 20 }),
      user(600, [{ type: "tool_result", tool_use_id: "tb3", content: "✔ checks missing token\ncommand exited 2", is_error: true }]),
    ),
    nowSec,
  );
  // Transcript cache autopsy must not claim "system prompt (0 tok) matched" or "all 0 tool schemas matched"
  const loaded = loadLocalSession(local(path, "claude"));
  const matched = loaded.turns[2]!.autopsy?.matchedSections.join("\n") ?? "";
  assert.doesNotMatch(matched, /system prompt \(0 tok\)|all 0 tool schemas/);

  // --days 7 excludes the 10-day-old turn even though the file mtime is now; --days 0 keeps all 4
  const doc = collectDoctorReport({ home, claudeConfigDir: "", codexHome: "", geminiHome: "", days: 7 });
  assert.equal(doc.turnCount, 3, "10-day-old turn inside a recent file must be excluded by --days 7");
  assert.equal(doc.retryLoops.length, 0, "3 unrelated failing Bash commands must not be called a retry loop");
  const stats = collectCrossSessionStats({ home, claudeConfigDir: "", codexHome: "", geminiHome: "", days: 7 });
  assert.equal(stats.turnCount, 3);
  const allTimeStats = collectCrossSessionStats({ home, claudeConfigDir: "", codexHome: "", geminiHome: "", days: 0 });
  assert.equal(allTimeStats.turnCount, 4, "days: 0 must include older turns");
  // errorSnippet ignores passing ✔ lines even when only a plain fallback line follows
  const analytics = computeSessionAnalytics(loaded);
  const testSample = analytics.errorSamples.find((s) => s.arg === "npm test");
  assert.ok(testSample);
  assert.doesNotMatch(testSample.snippet, /✔/, "errorSnippet must ignore passing test lines");
  assert.match(testSample.snippet, /AssertionError|failing tests/);
  const fallbackSample = analytics.errorSamples.find((s) => s.arg.includes("src/billing.ts"));
  assert.ok(fallbackSample);
  assert.equal(fallbackSample.snippet, "command exited 2");
  // Handoff extracts file paths from shell commands while skipping URLs
  const handoff = buildHandoff(loaded, analytics);
  const filesSection = handoff.split("## Failing commands")[0] ?? "";
  assert.match(filesSection, /- src\/billing\.ts \(referenced\)/);
  assert.doesNotMatch(filesSection, /skip\.ts|https?:\/\//);
});

test("S+++ review regressions: share JSON/tool sanitization, preserved-mtime recent turns, shell paths, errorSnippet, legacy bundles, and <=86 col CLI", (t) => {
  const home = tempHome(t);
  const tenDaysAgoSec = Math.floor((Date.now() - 10 * 86_400_000) / 1000);
  const twoMinAgoIso = new Date(Date.now() - 120_000).toISOString();
  const path = join(home, ".claude", "projects", "-home-dev-secretcorp", "preserved.jsonl");
  const trickyErr = [
    "ok ./package 0.1s (missing token fixture)",
    "\x1b[32mPASS\x1b[0m suite Error: decoy",
    "✖ failing tests:",
    "AssertionError: expected 42 to equal 7",
  ].join("\n");
  put(
    path,
    jsonl(
      { type: "user", cwd: "/home/dev/secretcorp", timestamp: twoMinAgoIso, message: { content: "inspect private repo" } },
      {
        type: "assistant",
        timestamp: twoMinAgoIso,
        message: {
          id: "p1",
          model: "claude-sonnet-4-6",
          content: [
            { type: "tool_use", id: "pt1", name: "/tmp/private/plugin", input: { command: `cat /home/dev/src/handler.ts package.json "src/has space.ts" && curl "https://example.com/?file=private/report.json"` } },
          ],
          usage: { input_tokens: 1_000, cache_read_input_tokens: 0, output_tokens: 50 },
        },
      },
      { type: "user", timestamp: twoMinAgoIso, message: { content: [{ type: "tool_result", tool_use_id: "pt1", content: trickyErr, is_error: true }] } },
      {
        type: "assistant",
        timestamp: twoMinAgoIso,
        message: {
          id: "p2",
          model: "custom-unpriced-model",
          content: [{ type: "text", text: "done" }],
          usage: { input_tokens: 500, output_tokens: 10 },
        },
      },
    ),
    // Preserve an old 10-day mtime even though turns inside are 2 minutes old!
    tenDaysAgoSec,
  );

  const env = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", GEMINI_HOME: "", NO_COLOR: "1", FORCE_COLOR: undefined };
  const cli = join(process.cwd(), "src", "cli.ts");

  // 1. Preserved old mtime still yields recent turns under --days 7
  const stats = collectCrossSessionStats({ home, claudeConfigDir: "", codexHome: "", geminiHome: "", days: 7 });
  const doc = collectDoctorReport({ home, claudeConfigDir: "", codexHome: "", geminiHome: "", days: 7 });
  assert.equal(stats.turnCount, 2, "recent turns in preserved-mtime file must be included by stats --days 7");
  assert.equal(doc.turnCount, 2, "recent turns in preserved-mtime file must be included by doctor --days 7");

  // 2. --share (text and --json) hides project names, commands, error excerpts, and path-like tool names
  for (const args of [
    ["stats", "--days", "7", "--share"],
    ["stats", "--days", "7", "--share", "--json"],
    ["doctor", "--days", "7", "--share"],
    ["doctor", "--days", "7", "--share", "--json"],
  ]) {
    const out = execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", env });
    assert.ok(!out.includes("secretcorp"), `${args.join(" ")} must not leak project name`);
    assert.ok(!out.includes("/tmp/private/plugin"), `${args.join(" ")} must sanitize path-like tool name`);
    assert.ok(!out.includes("handler.ts"), `${args.join(" ")} must not leak command arguments`);
    assert.ok(!out.includes("expected 42"), `${args.join(" ")} must not leak error excerpts`);
  }

  // 3. Shell paths & handoff unpriced disclosure & errorSnippet ranking
  const loaded = loadLocalSession(local(path, "claude"));
  const analytics = computeSessionAnalytics(loaded);
  assert.equal(analytics.errorSamples[0]?.snippet, "AssertionError: expected 42 to equal 7");
  const handoff = buildHandoff(loaded, analytics);
  const filesSection = handoff.split("## Failing commands")[0] ?? "";
  assert.match(filesSection, /\/home\/dev\/src\/handler\.ts/);
  assert.match(filesSection, /- package\.json \(referenced\)/);
  assert.match(filesSection, /- src\/has space\.ts \(referenced\)/);
  assert.doesNotMatch(filesSection, /private\/report\.json/);
  assert.match(handoff, /turns on .+, [\d.]+[kM]? tokens/, "handoff state line reports tokens, not dollars");
  assert.doesNotMatch(handoff, /\$\d/, "handoff carries no dollar figures");

  // 4. Legacy bundle strips phantom 0-token / 0-schema matchedSections on load
  const legacyPath = join(home, "legacy.vrel.json");
  loaded.turns[0]!.autopsy = {
    status: "bust",
    cacheHitRatio: 0,
    expectedCachedTokens: 5000,
    actualCachedTokens: 0,
    wastedTokens: 5000,
    wastedUsd: 0.02,
    rootCause: "Prompt prefix changed",
    summary: "dropped",
    matchedSections: ["system prompt (0 tok) matched", "all 0 tool schemas (0 tok) matched", "model claude-sonnet-4-6 matched"],
    diffs: [],
  };
  exportBundle(loaded, legacyPath);
  const reloaded = loadBundle(legacyPath);
  assert.deepEqual(reloaded.turns[0]!.autopsy?.matchedSections, ["model claude-sonnet-4-6 matched"]);

  // 5. CLI --help and empty stats/doctor stay <= 86 columns
  const emptyHome = tempHome(t);
  const emptyEnv = { ...env, HOME: emptyHome };
  for (const args of [["--help"], ["stats", "--days", "7"], ["doctor", "--days", "7"]]) {
    const out = execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", env: emptyEnv });
    for (const line of out.split("\n")) {
      assert.ok(line.length <= 86, `${args.join(" ")} line exceeded 86 cols (${line.length}): ${line}`);
    }
  }

  // 6. Round-2 sign-off regressions: strict share allowlist, unique doctor session count on merge, >128KB trailing tool result, quoted filenames, and colon-form truecolor ANSI
  const home2 = tempHome(t);
  const path2 = join(home2, ".claude", "projects", "-home-dev-orchid", "bigtail.jsonl");
  const bigTail = "x".repeat(210_000);
  const colonAnsiErr = "\x1b[38:2::0:255:0mPASS\x1b[0m suite Error: decoy\nAssertionError: real diagnostic";
  put(
    path2,
    jsonl(
      { type: "user", cwd: "/home/dev/orchid", timestamp: twoMinAgoIso, message: { content: "run orchid" } },
      {
        type: "assistant",
        timestamp: twoMinAgoIso,
        message: {
          id: "o1",
          model: "/tmp/private/ProjectOrchidAdapter",
          content: [
            { type: "tool_use", id: "ot1", name: "mcp__private__OrchidPayrollExport", input: { command: `cat "quarterly report.md" "src/quarterly status report for June.ts"` } },
            { type: "tool_use", id: "ot2", name: "/tmp/private/secondPlugin", input: { command: "echo hi" } },
            { type: "tool_use", id: "ot3", name: "/tmp/private/thirdPlugin", input: { command: "echo hi2" } },
          ],
          usage: { input_tokens: 1_000, cache_read_input_tokens: 0, output_tokens: 50 },
        },
      },
      {
        type: "user",
        timestamp: twoMinAgoIso,
        message: {
          content: [
            { type: "tool_result", tool_use_id: "ot1", content: colonAnsiErr, is_error: true },
            { type: "tool_result", tool_use_id: "ot2", content: "boom 1", is_error: true },
            { type: "tool_result", tool_use_id: "ot3", content: `boom 2\n${bigTail}`, is_error: true },
          ],
        },
      },
    ),
    tenDaysAgoSec,
  );
  const env2 = { ...env, HOME: home2 };
  const statsShareJson = JSON.parse(execFileSync(process.execPath, [cli, "stats", "--days", "7", "--share", "--json"], { encoding: "utf8", env: env2 })) as Record<string, unknown>;
  assert.equal(statsShareJson.turnCount, 1, "200KB+ trailing tool result in preserved-mtime file must still be found by --days 7");
  const docShareJson = JSON.parse(execFileSync(process.execPath, [cli, "doctor", "--days", "7", "--share", "--json"], { encoding: "utf8", env: env2 })) as {
    sessionCount: number;
    failures: Array<{ tool: string; errors: number; sessions: number }>;
  };
  assert.equal(docShareJson.sessionCount, 1);
  const customFail = docShareJson.failures.find((f) => f.tool === "custom-tool");
  assert.ok(customFail, "merged private/custom tools must map to custom-tool");
  assert.equal(customFail.errors, 3);
  assert.equal(customFail.sessions, 1, "merged tools in 1 session must report sessions: 1, not 2 or 3");
  for (const args of [
    ["stats", "--days", "7", "--share"],
    ["stats", "--days", "7", "--share", "--json"],
    ["doctor", "--days", "7", "--share"],
    ["doctor", "--days", "7", "--share", "--json"],
  ]) {
    const out = execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", env: env2 });
    assert.ok(!out.includes("Orchid"), `${args.join(" ")} must not expose arbitrary model or MCP names`);
    assert.ok(!out.includes("Payroll"), `${args.join(" ")} must not expose MCP tool names`);
    assert.ok(!out.includes("secondPlugin"), `${args.join(" ")} must not expose custom tool names`);
  }
  const docRawJson = JSON.parse(execFileSync(process.execPath, [cli, "doctor", "--days", "7", "--json"], { encoding: "utf8", env: env2 })) as {
    failures: Array<{ tool: string; latestSnippet: string }>;
  };
  const mcpFail = docRawJson.failures.find((f) => f.tool.includes("OrchidPayrollExport"));
  assert.equal(mcpFail?.latestSnippet, "AssertionError: real diagnostic", "colon-form truecolor PASS must be stripped and skipped");
  const loaded2 = loadLocalSession(local(path2, "claude"));
  const handoff2 = buildHandoff(loaded2, computeSessionAnalytics(loaded2));
  const files2 = handoff2.split("## Failing commands")[0] ?? "";
  assert.match(files2, /- quarterly report\.md \(referenced\)/);
  assert.match(files2, /- src\/quarterly status report for June\.ts \(referenced\)/);
  assert.doesNotMatch(files2, /- report\.md \(referenced\)/);

  // 7. Mythos 5.2 pre-launch regressions: O(n) quoted-path scan (no ReDoS), shell-grammar prose rejection, real quoted filenames, public & private model share filtering, unknown command & no-TTY exit
  const home3 = tempHome(t);
  const path3 = join(home3, ".claude", "projects", "-home-dev-mythos", "mythos.jsonl");
  const deepSlashCmd = [
    `cd "/home/u/${"ab/".repeat(40)}x"`,
    `git commit -m "update README.md"`,
    `git commit -am "bump package.json"`,
    `git commit --message="tweak config.yaml"`,
    `git commit -m "fix bug in parser.ts and move src/a to lib/b.ts"`,
    `grep -rn "TODO in main.ts" src`,
    `gh pr create --title "x" --body "see docs/notes.md"`,
    `echo "Deploying to prod/us-east and restarting api.service"`,
    `cat "notes from meeting.md"`,
    `rm "add user.sql"`,
  ].join(" && ");
  put(
    path3,
    jsonl(
      { type: "user", cwd: "/home/dev/mythos", timestamp: twoMinAgoIso, message: { content: "check mythos" } },
      {
        type: "assistant",
        timestamp: twoMinAgoIso,
        message: {
          id: "my1",
          model: "claude-acme-internal",
          content: [{ type: "tool_use", id: "myt1", name: "Bash", input: { command: deepSlashCmd } }],
          usage: { input_tokens: 1_000, output_tokens: 50 },
        },
      },
      { type: "user", timestamp: twoMinAgoIso, message: { content: [{ type: "tool_result", tool_use_id: "myt1", content: "ok" }] } },
      {
        type: "assistant",
        timestamp: twoMinAgoIso,
        message: { id: "my2", model: "claude-mythos-5-2", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1_000, output_tokens: 20 } },
      },
      {
        type: "assistant",
        timestamp: twoMinAgoIso,
        message: { id: "my3", model: "claude-opus-acme", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1_000, output_tokens: 20 } },
      },
      {
        type: "assistant",
        timestamp: twoMinAgoIso,
        message: { id: "my4", model: "deepseek-reasoner", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1_000, output_tokens: 20 } },
      },
    ),
    Math.floor(Date.now() / 1000),
  );
  const loaded3 = loadLocalSession(local(path3, "claude"));
  // CPU time, not wall-clock: a busy machine makes a test wait, it does not make it compute more.
  const cpu0 = process.cpuUsage();
  const handoff3 = buildHandoff(loaded3, computeSessionAnalytics(loaded3));
  const cpu = process.cpuUsage(cpu0);
  const elapsedMs = (cpu.user + cpu.system) / 1000;
  assert.ok(elapsedMs < 200, `40-slash quoted path must not backtrack exponentially (used ${elapsedMs.toFixed(1)}ms of CPU)`);
  const files3 = handoff3.split("## Last assistant")[0] ?? handoff3;
  assert.doesNotMatch(files3, /- update README\.md/);
  assert.doesNotMatch(files3, /- bump package\.json/);
  assert.doesNotMatch(files3, /- tweak config\.yaml/);
  assert.doesNotMatch(files3, /- TODO in main\.ts/);
  assert.doesNotMatch(files3, /- see docs\/notes\.md/);
  assert.doesNotMatch(files3, /fix bug in parser\.ts and move/);
  assert.doesNotMatch(files3, /Deploying to prod\/us-east/);
  assert.match(files3, /- notes from meeting\.md \(referenced\)/);
  assert.match(files3, /- add user\.sql \(referenced\)/);
  assert.match(files3, /- README\.md \(referenced\)/);
  assert.match(files3, /- package\.json \(referenced\)/);
  assert.match(files3, /- config\.yaml \(referenced\)/);
  assert.match(files3, /- docs\/notes\.md \(referenced\)/);
  assert.match(files3, /- parser\.ts \(referenced\)/);
  assert.match(files3, /- lib\/b\.ts \(referenced\)/);

  const env3 = { ...env, HOME: home3 };
  const mythosShare = execFileSync(process.execPath, [cli, "stats", "--days", "7", "--share", "--json"], { encoding: "utf8", env: env3 });
  assert.ok(!mythosShare.includes("acme"), "private claude-* deployment names must collapse to custom-model in --share");
  assert.ok(mythosShare.includes("claude-mythos-5-2"), "public claude-mythos-5-2 must be preserved in --share");
  assert.ok(mythosShare.includes("deepseek-reasoner"), "public deepseek-reasoner must be preserved in --share");

  // Unknown subcommand, bare mcp, and non-TTY TUI invocation exit promptly instead of hanging
  assert.throws(() => execFileSync(process.execPath, [cli, "bogus", "--json"], { stdio: "pipe", env: env3, timeout: 30_000 }), /Unknown command: bogus/);
  assert.throws(() => execFileSync(process.execPath, [cli, "mcp", "--"], { stdio: "pipe", env: env3, timeout: 30_000 }), /Usage: vrel mcp/);
  assert.throws(() => execFileSync(process.execPath, [cli, "demo"], { stdio: "pipe", env: env3, timeout: 30_000 }), /requires an interactive terminal/);
});

const MINUTE = 60_000;
const writes1h = (read: number, write: number) => ({
  input_tokens: 10, cache_read_input_tokens: read, cache_creation_input_tokens: write,
  cache_creation: { ephemeral_1h_input_tokens: write, ephemeral_5m_input_tokens: 0 }, output_tokens: 5,
});
const writes5m = (read: number, write: number) => ({
  input_tokens: 10, cache_read_input_tokens: read, cache_creation_input_tokens: write,
  cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: write }, output_tokens: 5,
});

test("Claude main sessions use the measured 1h TTL: 20 idle minutes is not a TTL expiry, 61 is", (t) => {
  const path = join(tempHome(t), "main.jsonl");
  put(path, jsonl(
    user(0, "start"),
    assistant("a1", 1_000, 0, [{ type: "text", text: "one" }], writes1h(0, 50_000)),
    user(2_000, "go on"),
    assistant("a2", 3_000, 0, [{ type: "text", text: "two" }], writes1h(50_000, 1_000)),
    user(3_000 + 20 * MINUTE, "back after twenty minutes"),
    assistant("a3", 4_000 + 20 * MINUTE, 0, [{ type: "text", text: "three" }], writes1h(0, 51_000)),
    user(5_000 + 20 * MINUTE, "quick follow-up"),
    // A read-only turn says nothing about the TTL; the lookback finds a3's 1h write.
    assistant("a3b", 6_000 + 20 * MINUTE, 0, [{ type: "text", text: "three b" }], writes1h(51_000, 0)),
    user(4_000 + 81 * MINUTE, "back after an hour"),
    assistant("a4", 5_000 + 81 * MINUTE, 0, [{ type: "text", text: "four" }], writes1h(0, 52_000)),
  ));
  const turns = loadLocalSession(local(path, "claude")).turns;
  assert.equal(turns[1]!.autopsy?.status, "hit");
  assert.equal(turns[2]!.autopsy?.status, "bust");
  assert.equal(turns[2]!.autopsy?.cause, "other");
  assert.match(turns[2]!.autopsy!.rootCause, /^Cache dropped after a 20m gap, within the 1h cache TTL/);
  assert.equal(turns[3]!.autopsy?.status, "hit");
  assert.equal(turns[4]!.autopsy?.cause, "ttl");
  assert.equal(turns[4]!.autopsy?.rootCause, "Cache expired after a 1h gap (1h cache); a user prompt started this turn");
});

test("subagent transcripts link to their parent session and expire on the measured 5m TTL", (t) => {
  const home = tempHome(t);
  const parentId = "0a1b2c3d-parent";
  const project = join(home, ".claude", "projects", "-home-dev-Projects-app");
  put(join(project, parentId + ".jsonl"), jsonl({ type: "user", cwd: "/home/dev/Projects/app", timestamp: at(0), message: { content: "parent" } }));
  const agentPath = join(project, parentId, "subagents", "agent-abc123.jsonl");
  put(agentPath, jsonl(
    { type: "user", cwd: "/home/dev/Projects/app", timestamp: at(0), message: { role: "user", content: "subtask" } },
    assistant("s1", 1_000, 0, [{ type: "text", text: "one" }], writes5m(0, 30_000)),
    user(2_000, "next"),
    assistant("s2", 3_000, 0, [{ type: "text", text: "two" }], writes5m(30_000, 500)),
    user(3_000 + 7 * MINUTE, "after seven minutes"),
    assistant("s3", 4_000 + 7 * MINUTE, 0, [{ type: "text", text: "three" }], writes5m(0, 31_000)),
  ));
  const found = discoverLocalSessions({ home, claudeConfigDir: "", codexHome: "", geminiHome: "" });
  const agent = found.find((session) => session.path.endsWith("agent-abc123.jsonl"))!;
  assert.equal(agent.parentSessionId, parentId);
  assert.equal(found.find((session) => session.id === parentId)?.parentSessionId, undefined);
  const turns = loadLocalSession(agent).turns;
  assert.equal(turns[2]!.autopsy?.cause, "ttl5m");
  assert.equal(turns[2]!.autopsy?.rootCause, "Cache expired after a 7m gap (5m subagent cache); a user prompt started this turn");
  assert.match(bustFix(turns[2]!.autopsy), /subagentPromptCacheTtl/);
  const rows = collectFleetRows({ sessions: found });
  assert.equal(rows.find((row) => row.id === agent.path)?.parentSessionId, parentId);
  assert.equal(rows.find((row) => row.id !== agent.path)?.parentSessionId, undefined);
});

test("Claude compaction starts a new prefix, and client-reported changes and CLI upgrades name the bust", (t) => {
  const path = join(tempHome(t), "evidence.jsonl");
  const versioned = (row: unknown, version: string) => ({ ...(row as Record<string, unknown>), version });
  put(path, jsonl(
    user(0, "start"),
    versioned(assistant("c1", 1_000, 0, [{ type: "text", text: "one" }], writes1h(0, 400_000)), "2.1.1"),
    user(2_000, "continue"),
    versioned(assistant("c2", 3_000, 0, [{ type: "text", text: "two" }], writes1h(400_000, 1_000)), "2.1.1"),
    { type: "system", subtype: "compact_boundary", timestamp: at(90_000), compactMetadata: { trigger: "auto", preTokens: 401_000 } },
    { type: "user", isCompactSummary: true, timestamp: at(90_000), message: { role: "user", content: "Summary of the earlier conversation" } },
    versioned(assistant("c3", 95_000, 0, [{ type: "text", text: "three" }], writes1h(30_000, 40_000)), "2.1.1"),
    user(96_000, "more"),
    versioned(assistant("c4", 97_000, 0, [{ type: "text", text: "four" }], writes1h(70_000, 500)), "2.1.1"),
    { type: "attachment", timestamp: at(98_000), attachment: { type: "thinking_drop", clientChange: { kinds: "messagesHistoryChanged", firstChangedMessageIndex: 0 } } },
    user(98_000, "again"),
    versioned(assistant("c5", 99_000, 0, [{ type: "text", text: "five" }], writes1h(0, 71_000)), "2.1.1"),
    user(100_000, "and again"),
    versioned(assistant("c6", 101_000, 0, [{ type: "text", text: "six" }], writes1h(71_000, 500)), "2.1.1"),
    user(102_000, "after an upgrade"),
    versioned(assistant("c7", 103_000, 0, [{ type: "text", text: "seven" }], writes1h(0, 72_000)), "2.1.2"),
  ));
  const store = loadLocalSession(local(path, "claude"));
  const byId = new Map(store.turns.map((turn) => [turn.id, turn]));
  const compacted = byId.get("c3")!.autopsy!;
  assert.equal(compacted.status, "cold", "the first turn after compaction is expected to read less");
  assert.equal(compacted.wastedTokens, 0);
  assert.match(compacted.rootCause, /^Context auto compacted before this turn/);
  assert.equal(byId.get("c3")!.messages.find((m) => m.role === "user")?.content, "continue", "the compaction summary is not the user's prompt");
  assert.equal(byId.get("c4")!.autopsy?.status, "hit");
  assert.equal(byId.get("c5")!.autopsy?.cause, "messageEdit");
  assert.equal(byId.get("c7")!.autopsy?.cause, "cliUpgrade");
  assert.equal(byId.get("c7")!.autopsy?.rootCause, "CLI version changed (2.1.1 -> 2.1.2)");
  const analytics = computeSessionAnalytics(store);
  assert.equal(analytics.bustCount, 2);
});

test("Codex compaction and re-sent reasoning settings are recorded causes", (t) => {
  const path = join(tempHome(t), "rollout-evidence.jsonl");
  const usage = (input: number, cached: number) => ({ type: "event_msg", timestamp: at(0), payload: {
    type: "token_count", info: { last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: 10 }, total_token_usage: { input_tokens: input + cached } },
  } });
  const step = (ms: number, input: number, cached: number) => [
    codex("response_item", ms, { type: "function_call", call_id: `call-${ms}`, name: "exec", arguments: "{}" }),
    { ...usage(input, cached), timestamp: at(ms + 100) },
  ];
  put(path, jsonl(
    codex("turn_context", 0, { turn_id: "t1", model: "gpt-6.2-sol", effort: "high" }),
    ...step(1_000, 100_000, 0),
    ...step(2_000, 101_000, 100_000),
    codex("compacted", 3_000, { message: "", replacement_history: [] }),
    ...step(4_000, 30_000, 10_000),
    ...step(5_000, 31_000, 39_000),
    codex("response_item", 6_000, { type: "configuration_update", reasoning: { effort: "high" } }),
    ...step(7_000, 70_000, 10_000),
    ...step(8_000, 71_000, 70_000),
    // A step already open (reasoning, no usage yet) when the compaction lands still gets the new prefix.
    codex("response_item", 9_000, { type: "reasoning", summary: [] }),
    codex("compacted", 9_100, { message: "", replacement_history: [] }),
    { ...usage(20_000, 0), timestamp: at(9_200) },
  ));
  const turns = loadLocalSession(local(path, "codex")).turns;
  assert.equal(turns.length, 7);
  assert.equal(turns[6]!.autopsy?.status, "cold");
  assert.equal(turns[2]!.autopsy?.status, "cold");
  assert.equal(turns[2]!.autopsy?.wastedTokens, 0);
  assert.equal(turns[3]!.autopsy?.status, "hit");
  // The configuration item re-sent the same effort: that is not a change, so nothing names it.
  assert.equal(turns[4]!.autopsy?.status, "bust");
  assert.equal(turns[4]!.autopsy?.cause, "other");
});

test("Codex effort change is named only when the effort value differs", (t) => {
  const path = join(tempHome(t), "rollout-effort.jsonl");
  const usage = (ms: number, input: number, cached: number) => ({ type: "event_msg", timestamp: at(ms), payload: {
    type: "token_count", info: { last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: 10 }, total_token_usage: { input_tokens: input + cached } },
  } });
  const step = (ms: number, input: number, cached: number) => [
    codex("response_item", ms, { type: "function_call", call_id: `call-${ms}`, name: "exec", arguments: "{}" }),
    usage(ms + 100, input, cached),
  ];
  put(path, jsonl(
    codex("turn_context", 0, { turn_id: "t1", model: "gpt-6.2-sol", effort: "high" }),
    ...step(1_000, 100_000, 0),
    ...step(2_000, 101_000, 100_000),
    codex("response_item", 3_000, { type: "configuration_update", reasoning: { effort: "low" } }),
    ...step(4_000, 102_000, 0),
    ...step(5_000, 103_000, 102_000),
    // Same effort re-sent after a 31 minute pause: the idle floor explains the drop, not the settings.
    codex("response_item", 5_200 + 31 * MINUTE, { type: "message", role: "user", content: [{ type: "input_text", text: "back" }] }),
    codex("response_item", 5_250 + 31 * MINUTE, { type: "configuration_update", reasoning: { effort: "low" } }),
    ...step(5_300 + 31 * MINUTE, 104_000, 0),
  ));
  const turns = loadLocalSession(local(path, "codex")).turns;
  assert.equal(turns.length, 5);
  assert.equal(turns[2]!.autopsy?.cause, "effortChange");
  assert.equal(turns[2]!.autopsy?.rootCause, "Reasoning effort changed (high -> low)");
  assert.equal(turns[4]!.autopsy?.cause, "idle");
});

test("Codex steps before the model is recorded are not a model switch", (t) => {
  const path = join(tempHome(t), "rollout-unknown-model.jsonl");
  const usage = (ms: number, input: number, cached: number, model?: string) => ({ type: "event_msg", timestamp: at(ms), payload: {
    type: "token_count", ...(model ? { model } : {}),
    info: { last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: 10 }, total_token_usage: { input_tokens: input + cached } },
  } });
  put(path, jsonl(
    codex("response_item", 1_000, { type: "function_call", call_id: "call-1", name: "exec", arguments: "{}" }),
    usage(1_100, 50_000, 0),
    codex("task_complete", 1_200, {}),
    codex("turn_context", 1_500, { model: "gpt-6.2-sol", effort: "high" }),
    codex("response_item", 2_000, { type: "function_call", call_id: "call-2", name: "exec", arguments: "{}" }),
    // Cached reads went up from zero, but by less than the first step's whole prefix.
    usage(2_100, 52_000, 30_000),
    codex("response_item", 3_000, { type: "function_call", call_id: "call-3", name: "exec", arguments: "{}" }),
    usage(3_100, 53_000, 0),
  ));
  const turns = loadLocalSession(local(path, "codex")).turns;
  assert.equal(turns.length, 3);
  assert.equal(turns[0]!.model, "Unknown model");
  assert.equal(turns[1]!.model, "gpt-6.2-sol");
  assert.notEqual(turns[1]!.autopsy?.status, "bust");
  assert.equal(turns[1]!.autopsy?.cause, undefined);
  // A real drop after the unknown-model turn still counts, without a model-switch claim.
  assert.equal(turns[2]!.autopsy?.status, "bust");
  assert.notEqual(turns[2]!.autopsy?.cause, "modelSwitch");
});

test("Antigravity checkpoints: the compaction request is the bust, the next step is a new prefix", (t) => {
  const home = tempHome(t);
  const dir = join(home, ".gemini", "antigravity", "brain", "conv-cp", ".system_generated", "logs");
  put(join(dir, "transcript.jsonl"), jsonl(
    { step_index: 0, type: "USER_INPUT", created_at: at(0), content: "<USER_REQUEST>start</USER_REQUEST>" },
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: at(1_000), model: "gemini-4-neon", input_tokens: 200_000, cache_read_tokens: 0, output_tokens: 10 },
    { step_index: 2, type: "PLANNER_RESPONSE", created_at: at(2_000), model: "gemini-4-neon", input_tokens: 1_000, cache_read_tokens: 200_000, output_tokens: 10 },
    { step_index: 3, type: "CHECKPOINT", created_at: at(3_000), input_tokens: 201_000, cache_read_tokens: 0, output_tokens: 500, content: "Summary" },
    { step_index: 4, type: "PLANNER_RESPONSE", created_at: at(4_000), model: "gemini-4-neon", input_tokens: 20_000, cache_read_tokens: 0, output_tokens: 10 },
  ));
  const session = discoverLocalSessions({ home, claudeConfigDir: "", codexHome: "", geminiHome: "" })[0]!;
  const turns = loadLocalSession(session).turns;
  assert.equal(turns[2]!.id, "checkpoint-3");
  assert.equal(turns[2]!.autopsy?.cause, "compaction");
  assert.equal(turns[3]!.autopsy?.status, "cold");
  assert.equal(turns[3]!.autopsy?.wastedTokens, 0);
});

test("Antigravity RUN_COMMAND, SEARCH_WEB and AGENCY_TOOL_CALL rows are results: they pair in order and carry the exit code", (t) => {
  const home = tempHome(t);
  const dir = join(home, ".gemini", "antigravity", "brain", "conv-run", ".system_generated", "logs");
  const planner = (step: number, ms: number, calls: unknown[]) => ({
    step_index: step, type: "PLANNER_RESPONSE", status: "DONE", created_at: at(ms), model: "gemini-4-neon",
    input_tokens: 500, cache_read_tokens: 20_000, output_tokens: 50, tool_calls: calls,
  });
  const failedBuild = (step: number, ms: number) => ({
    step_index: step, type: "RUN_COMMAND", status: "DONE", exit_code: 2, created_at: at(ms), content: "make: *** [build] Error 2",
  });
  put(join(dir, "transcript.jsonl"), jsonl(
    { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: at(0), content: "<USER_REQUEST>build it</USER_REQUEST>" },
    planner(1, 1_000, [{ name: "run_command", args: { CommandLine: "make build" } }]),
    failedBuild(2, 2_000),
    planner(3, 3_000, [{ name: "run_command", args: { CommandLine: "make build" } }, { name: "read_file", args: { Path: "/work/app/Makefile" } }]),
    failedBuild(4, 4_000),
    { step_index: 5, type: "GENERIC", status: "DONE", created_at: at(5_000), content: "all:\n\tcc main.c" },
    planner(6, 6_000, [{ name: "search_web", args: { query: "make error 2" } }, { name: "view_file", args: { Path: "/work/app/main.c" } }, { name: "run_command", args: { CommandLine: "make test" } }]),
    { step_index: 7, type: "SEARCH_WEB", status: "DONE", created_at: at(7_000), content: "results" },
    { step_index: 8, type: "AGENCY_TOOL_CALL", status: "DONE", created_at: at(8_000), content: "int main() {}" },
    { step_index: 9, type: "RUN_COMMAND", status: "DONE", exit_code: 0, created_at: at(9_000), content: "ok" },
    planner(10, 10_000, []),
  ));
  const session = discoverLocalSessions({ home, claudeConfigDir: "", codexHome: "", geminiHome: "" })[0]!;
  const store = loadLocalSession(session);
  const tools = store.turns.flatMap((turn) => turn.spans.filter((sp) => sp.kind !== "llm"));
  assert.deepEqual(tools.map((sp) => `${sp.name}:${sp.status}`), [
    "run_command:error", "run_command:error", "read_file:ok", "search_web:ok", "view_file:ok", "run_command:ok",
  ]);
  const readFile = store.turns[1]!.messages.find((m) => m.toolName === "read_file")!;
  assert.match(readFile.toolResult ?? "", /cc main\.c/, "the GENERIC row after a RUN_COMMAND row is the read_file output");
  const a = computeSessionAnalytics(store);
  assert.equal(a.errorCount, 2);
  assert.equal(a.toolCallCount, 6);
});

test("project names come from common code directories, and truncated Antigravity prompts keep their tail", (t) => {
  const home = tempHome(t);
  const brain = join(home, ".gemini", "antigravity", "brain");
  const transcript = (conv: string, path: string, content: string) => put(join(brain, conv, ".system_generated", "logs", "transcript.jsonl"), jsonl(
    { step_index: 0, type: "USER_INPUT", created_at: at(0), content },
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: at(1_000), model: "gemini-4-neon", input_tokens: 10, output_tokens: 1,
      tool_calls: [{ name: "read_file", args: { Path: path } }] },
  ));
  const cut = "<USER_REQUEST><t3_code_instructions>" + "x".repeat(50) + "\n<truncated 900 bytes>\nthe end of the real request</user_request></USER_REQUEST>";
  transcript("conv-a", "/home/dev/code/widget/src/main.ts", cut);
  transcript("conv-b", "/opt/tools/repos/gadget/README.md", "<USER_REQUEST>plain prompt</USER_REQUEST>");
  transcript("conv-d", "/srv/Projects/notes.md", "<USER_REQUEST>hello</USER_REQUEST>");
  transcript("conv-c", "/home/dev/workspace/tool/lib.rs", "<USER_REQUEST><t3_code_instructions>never closed");
  const found = discoverLocalSessions({ home, claudeConfigDir: "", codexHome: "", geminiHome: "" });
  const byId = new Map(found.map((session) => [session.id, session]));
  assert.equal(byId.get("conv-a")!.label, "antigravity · widget");
  assert.equal(byId.get("conv-a")!.summary, "…the end of the real request");
  assert.equal(byId.get("conv-b")!.label, "antigravity · gadget");
  assert.equal(byId.get("conv-b")!.summary, "plain prompt");
  assert.equal(byId.get("conv-c")!.label, "antigravity · tool");
  assert.equal(byId.get("conv-d")!.label, "antigravity · hello", "a file directly under a code directory is not a project");
  assert.equal(byId.get("conv-c")!.summary, undefined, "no prompt text means no summary, never a model name");
});

test("each session names the tool that wrote it from where and how it was stored, never from the model", (t) => {
  const home = tempHome(t);
  const nowSec = Math.floor(Date.now() / 1000);
  const planner = (model?: string): unknown => ({
    step_index: 1, type: "PLANNER_RESPONSE", created_at: at(1_000), ...(model ? { model } : {}), input_tokens: 100, cache_read_tokens: 0, output_tokens: 5,
  });
  const brain = (root: string, id: string): string => join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
  put(join(home, ".claude", "projects", "-work-app", "c1.jsonl"), jsonl({ type: "user", cwd: "/work/app", message: { content: "hi" } }), nowSec - 10);
  put(join(home, ".codex", "sessions", "2026", "12", "06", "rollout-main.jsonl"), jsonl(codex("session_meta", 0, { cwd: "/work/app", source: "cli" })), nowSec - 20);
  // A subagent rollout: its session_meta names the thread that spawned it, ahead of long instructions.
  put(join(home, ".codex", "sessions", "2026", "12", "06", "rollout-sub.jsonl"), jsonl(codex("session_meta", 0, {
    id: "child", cwd: "/work/app", source: { subagent: { thread_spawn: { parent_thread_id: "parent-thread", depth: 1 } } }, base_instructions: { text: "x".repeat(40_000) },
  })), nowSec - 30);
  put(brain(join(home, ".gemini", "antigravity"), "ide-conv"), jsonl(planner("gemini-4-neon")), nowSec - 40);
  put(brain(join(home, ".gemini", "antigravity-cli"), "cli-conv"), jsonl(planner("gemini-3.1-pro-preview")), nowSec - 50);
  put(brain(join(home, ".t3", "userdata", "providers", "antigravity-2", "acct", "antigravity-acp"), "t3-conv"), jsonl(planner()), nowSec - 60);
  put(join(home, ".gemini", "tmp", "proj", "chats", "session-1.json"), JSON.stringify({ messages: [{ type: "user", content: "hi" }] }), nowSec - 70);

  let seenBeforeLabels: Array<{ label: string; parent?: string }> = [];
  const found = discoverLocalSessions({
    home, claudeConfigDir: "", codexHome: "", geminiHome: "", limit: 0,
    select: (all) => {
      seenBeforeLabels = all.map((s) => ({ label: s.label, parent: s.parentSessionId }));
      return all;
    },
  });
  assert.deepEqual(found.map((s) => [s.agent, s.label.split(" · ")[0]]), [
    ["claude-code", "claude"],
    ["codex", "codex"],
    ["codex", "codex"],
    ["antigravity", "antigravity"],
    ["antigravity", "antigravity"],
    ["antigravity", "antigravity"],
    ["gemini-cli", "gemini"],
  ]);
  assert.ok(!found.some((s) => /neon/i.test(s.label)), "a model name never labels a session");
  // The Codex subagent is known before any label is read, so Fleet's subagent cap counts it.
  assert.deepEqual(seenBeforeLabels[2], { label: "", parent: "parent-thread" });
  assert.equal(seenBeforeLabels[1]!.parent, undefined);
  // A session built from a path alone gets the same answer.
  assert.equal(sessionAgent("gemini", "/x/transcript.jsonl"), "antigravity");
  assert.equal(sessionAgent("gemini", "/x/session-1.json"), "gemini-cli");
  assert.equal(sessionAgent("vrel", "/x/a.vrel.json"), undefined);
});

test("a turn whose model the transcript has not named is an unknown model: not priced, no context window", (t) => {
  const home = tempHome(t);
  const agy = join(home, "agy", "transcript.jsonl");
  put(agy, jsonl(
    { step_index: 0, type: "USER_INPUT", created_at: at(0), content: "go" },
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: at(1_000), input_tokens: 5_000, cache_read_tokens: 0, output_tokens: 10 },
    { step_index: 2, type: "PLANNER_RESPONSE", created_at: at(2_000), model: "gemini-4-neon", input_tokens: 100, cache_read_tokens: 5_000, output_tokens: 10 },
    { step_index: 3, type: "PLANNER_RESPONSE", created_at: at(3_000), input_tokens: 100, cache_read_tokens: 5_100, output_tokens: 10 },
  ));
  const store = loadLocalSession(local(agy, "gemini"));
  assert.deepEqual(store.turns.map((turn) => turn.model), [UNKNOWN_MODEL, "gemini-4-neon", "gemini-4-neon"]);
  assert.equal(store.turns[0]!.costUsd, 0);
  assert.ok(store.turns[1]!.costUsd > 0);

  const cli = join(home, "gem", "session-1.json");
  put(cli, JSON.stringify({ messages: [
    { type: "user", content: "go", timestamp: at(0) },
    { type: "gemini", id: "g1", content: "ok", timestamp: at(1_000), tokens: { input: 3_000, cached: 0, output: 10 } },
  ] }));
  const cliStore = loadLocalSession(local(cli, "gemini"));
  assert.equal(cliStore.turns[0]!.model, UNKNOWN_MODEL);
  assert.equal(cliStore.turns[0]!.costUsd, 0);
  const a = computeSessionAnalytics(cliStore);
  assert.equal(a.contextWindow, 0, "no window is made up for an unknown model");
  assert.equal(a.contextFillRatio, 0);
});

// Gemini CLI writes JSON Lines since April 2026: a header, then each message again every time it changes, with
// `$set`, `$patch` and `$rewindTo` records. Synthetic records, shaped as the writer writes them.
const GEM_HEADER = { sessionId: "3f2a9c1e-1111-4222-8333-444455556666", projectHash: "a".repeat(64), startTime: at(0), lastUpdated: at(0), kind: "main" };
const GEM_TOKENS_1 = { input: 12_000, output: 40, cached: 8_000, thoughts: 120, tool: 0, total: 12_160 };
const GEM_TOKENS_2 = { input: 12_500, output: 60, cached: 11_000, thoughts: 0, tool: 0, total: 12_560 };
const GEM_THOUGHTS = [{ subject: "Planning", description: "I will run the test command.", timestamp: at(2_000) }];
const GEM_FAILED_RESULT = [{ functionResponse: { id: "call_1", name: "run_shell_command", response: { error: "Command exited with code 1: 2 tests failed" } } }];

/** The two-request sample: a prompt, a model turn with one shell call that fails, its tool result, a reply. */
function geminiSampleJsonl(): string {
  const g1 = { id: "g1", timestamp: at(3_000), type: "gemini", content: "", thoughts: GEM_THOUGHTS, tokens: GEM_TOKENS_1, model: "gemini-3-pro-preview" };
  const scheduled = { id: "call_1", name: "run_shell_command", args: { command: "npm test" }, status: "scheduled", timestamp: at(3_000), displayName: "Shell", description: "Runs a shell command" };
  const done = { ...scheduled, status: "error", timestamp: at(9_000), description: "npm test", result: GEM_FAILED_RESULT, resultDisplay: "Command exited with code 1" };
  return jsonl(
    GEM_HEADER,
    { id: "u1", timestamp: at(1_000), type: "user", content: [{ text: "List the files in the project and run the tests" }] },
    { $set: { lastUpdated: at(1_000) } },
    g1,
    { $set: { lastUpdated: at(3_000) } },
    { ...g1, toolCalls: [scheduled] },
    { ...g1, toolCalls: [done] },
    { id: "u2", timestamp: at(9_000), type: "user", content: GEM_FAILED_RESULT },
    { $set: { lastUpdated: at(9_000) } },
    { id: "g2", timestamp: at(12_000), type: "gemini", content: "Two tests fail in /home/user/project/test.", thoughts: [], tokens: GEM_TOKENS_2, model: "gemini-3-pro-preview" },
  );
}

/** The same session as the legacy single JSON document Gemini CLI wrote before April 2026. */
function geminiSampleLegacy(): string {
  return JSON.stringify({ ...GEM_HEADER, messages: [
    { id: "u1", timestamp: at(1_000), type: "user", content: [{ text: "List the files in the project and run the tests" }] },
    { id: "g1", timestamp: at(3_000), type: "gemini", content: "", thoughts: GEM_THOUGHTS, tokens: GEM_TOKENS_1, model: "gemini-3-pro-preview",
      toolCalls: [{ id: "call_1", name: "run_shell_command", args: { command: "npm test" }, status: "error", timestamp: at(9_000), result: GEM_FAILED_RESULT, resultDisplay: "Command exited with code 1" }] },
    { id: "g2", timestamp: at(12_000), type: "gemini", content: "Two tests fail in /home/user/project/test.", thoughts: [], tokens: GEM_TOKENS_2, model: "gemini-3-pro-preview" },
  ] }, null, 2);
}

function totals(store: VrelStore): { input: number; cached: number; output: number; turns: number; calls: number; failed: number } {
  let input = 0, cached = 0, output = 0, calls = 0, failed = 0;
  for (const turn of store.turns) {
    input += turn.context.cachedTokens + turn.context.uncachedInputTokens;
    cached += turn.context.cachedTokens;
    output += turn.context.outputTokens;
    for (const span of turn.spans.slice(1)) {
      calls += 1;
      if (span.status === "error") failed += 1;
    }
  }
  return { input, cached, output, turns: store.turns.length, calls, failed };
}

const GEM_SAMPLE_TOTALS = { input: 24_500, cached: 19_000, output: 220, turns: 2, calls: 1, failed: 1 };

test("Gemini CLI JSONL: each message id counted once, tool results are not prompts, the sample totals match legacy", (t) => {
  const home = tempHome(t);
  const project = join(home, ".gemini", "tmp", "project");
  const path = join(project, "chats", "session-2026-12-06T20-00-3f2a9c1e.jsonl");
  put(path, geminiSampleJsonl());
  put(join(project, ".project_root"), "/home/user/project\n");
  // The activity log beside the chats is not a chat.
  put(join(project, "logs", "session-3f2a9c1e.jsonl"), jsonl({ sessionId: "x", type: "user", message: "hi" }));
  const legacyHome = tempHome(t);
  const legacyPath = join(legacyHome, ".gemini", "tmp", "b".repeat(64), "chats", "session-2026-03-01T10-00-3f2a9c1e.json");
  put(legacyPath, geminiSampleLegacy());

  const found = discoverLocalSessions({ home, claudeConfigDir: "", codexHome: "", geminiHome: "", geminiCliHome: "" });
  assert.equal(found.length, 1, "the activity log under logs/ is not listed");
  assert.equal(found[0]!.agent, "gemini-cli");
  assert.equal(found[0]!.id, GEM_HEADER.sessionId, "the header's sessionId is the session id");
  assert.equal(found[0]!.label, "gemini · project", "labelled from .project_root");
  assert.equal(found[0]!.summary, "List the files in the project and run the tests");
  const legacy = discoverLocalSessions({ home: legacyHome, claudeConfigDir: "", codexHome: "", geminiHome: "", geminiCliHome: "" });
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0]!.label, "gemini · List the files in the projec", "a 64-hex legacy folder is no label; the first prompt is");

  for (const statsOnly of [false, true]) {
    const options = statsOnly ? { maxTurns: 0, statsOnly } : {};
    const store = loadLocalSession(found[0]!, options);
    assert.deepEqual(totals(store), GEM_SAMPLE_TOTALS, "three copies of g1 are one request");
    assert.deepEqual(totals(loadLocalSession(legacy[0]!, options)), GEM_SAMPLE_TOTALS);
  }
  const store = loadLocalSession(found[0]!);
  const [t1, t2] = store.turns;
  assert.deepEqual(store.turns.map((x) => x.id), ["g1", "g2"], "turn ids are the message ids");
  assert.equal(t1!.context.thinkingTokens, 120);
  assert.equal(t1!.context.outputTokens, 160, "output plus thoughts");
  const shell = t1!.spans[1]!;
  assert.equal(shell.status, "error");
  assert.equal(shell.startMs, 2_000, "started when scheduled: 3 s, the turn began at the prompt at 1 s");
  assert.equal(shell.durationMs, 6_000, "ended at the last copy's timestamp");
  assert.equal(shell.detail, "Command exited with code 1: 2 tests failed", "the functionResponse error, not the parts as JSON");
  assert.deepEqual(t1!.messages.filter((m) => m.role === "user").map((m) => m.content), ["List the files in the project and run the tests"]);
  assert.equal(t2!.messages.filter((m) => m.role === "user").length, 0, "the tool result is not the user's text");
  assert.equal(t2!.startedAtMs, Date.parse(at(12_000)), "a tool result sets no prompt start time");
});

test("Gemini CLI JSONL: $patch removal is a compaction with tokens kept, $rewindTo keeps sent requests, patches apply", (t) => {
  const home = tempHome(t);
  const tokens = (input: number, cached: number) => ({ input, cached, output: 10, thoughts: 0, tool: 0, total: input + 10 });
  const path = join(home, ".gemini", "tmp", "proj", "chats", "session-2026-12-06T21-00-11111111.jsonl");
  put(path, jsonl(
    { ...GEM_HEADER, sessionId: "11111111-aaaa" },
    { id: "u1", timestamp: at(0), type: "user", content: [{ text: "first" }] },
    { id: "g1", timestamp: at(1_000), type: "gemini", content: "one", tokens: tokens(40_000, 0), model: "gemini-3-pro-preview" },
    { id: "u2", timestamp: at(2_000), type: "user", content: [{ text: "second" }] },
    { id: "g2", timestamp: at(3_000), type: "gemini", content: "two", tokens: tokens(41_000, 40_000), model: "gemini-3-pro-preview" },
    // A rollback: the CLI drops g2 from what it shows, but that request was sent.
    { $rewindTo: "u2" },
    { id: "u3", timestamp: at(4_000), type: "user", content: [{ text: "second, again" }] },
    { id: "g3", timestamp: at(5_000), type: "gemini", content: "three", tokens: tokens(41_500, 40_000), model: "gemini-3-pro-preview" },
    // Compression: a summary is recorded, then the history is rewritten.
    { id: "s1", timestamp: at(6_000), type: "user", content: [{ text: "summary of the conversation" }] },
    { $patch: { removeIds: ["u1", "g1", "u3", "g3"], orderIds: ["s1"], updates: [{ id: "g3", content: "patched" }] } },
    { $set: { lastUpdated: at(6_000) } },
    { id: "u4", timestamp: at(7_000), type: "user", content: [{ text: "go on" }] },
    { id: "g4", timestamp: at(8_000), type: "gemini", content: "four", tokens: tokens(3_000, 0), model: "gemini-3-pro-preview" },
    { $patch: { id: "g4", content: "four, patched" } },
    // A placeholder model message the CLI writes itself, with no model and no usage: not a request.
    { id: "p1", timestamp: at(9_000), type: "gemini", content: [{ text: "[interrupted]" }] },
  ));
  const session = discoverLocalSessions({ home, claudeConfigDir: "", codexHome: "", geminiHome: "", geminiCliHome: "" })[0]!;
  const store = loadLocalSession(session);
  assert.deepEqual(store.turns.map((x) => x.id), ["g1", "g2", "g3", "g4"], "every request written counts, the placeholder does not");
  assert.equal(totals(store).input, 40_000 + 41_000 + 41_500 + 3_000, "removed and rewound requests keep their tokens");
  const g4 = store.turns[3]!;
  assert.match(g4.autopsy?.rootCause ?? "", /compact/i, "the request after the removal follows a compaction");
  assert.equal(g4.contextChainStart, true);
  assert.doesNotMatch(store.turns[2]!.autopsy?.rootCause ?? "", /compact/i, "a rewind is not a compaction");
  assert.ok(g4.messages.some((m) => m.content === "four, patched"), "a $patch content update applies");
  assert.ok(store.turns[2]!.messages.some((m) => m.content === "patched"), "patches in updates[] apply to removed messages too");
});

test("Gemini CLI discovery: subagents under chats/<parent>, a .json/.jsonl pair listed once, GEMINI_CLI_HOME", (t) => {
  const home = tempHome(t);
  const cliHome = tempHome(t);
  const chats = join(home, ".gemini", "tmp", "proj", "chats");
  const parentId = "3f2a9c1e-1111-4222-8333-444455556666";
  // Gemini CLI copies a legacy .json session to .jsonl when it resumes it, and keeps the .json.
  put(join(chats, "session-2026-03-01T10-00-3f2a9c1e.json"), geminiSampleLegacy());
  put(join(chats, "session-2026-03-01T10-00-3f2a9c1e.jsonl"), geminiSampleJsonl());
  put(join(chats, parentId, "9d8c7b6a-0000-4000-8000-000000000001.jsonl"), jsonl(
    { sessionId: "9d8c7b6a-0000-4000-8000-000000000001", projectHash: "a".repeat(64), startTime: at(0), lastUpdated: at(0), kind: "subagent", directories: ["/home/user/project"] },
    { id: "su1", timestamp: at(0), type: "user", content: [{ text: "look around" }] },
    { id: "sg1", timestamp: at(1_000), type: "gemini", content: "done", tokens: { input: 900, cached: 0, output: 5, thoughts: 0, tool: 0, total: 905 }, model: "gemini-3-flash-preview" },
  ));
  put(join(cliHome, ".gemini", "tmp", "other", "chats", "session-2026-12-06T22-00-22222222.jsonl"), jsonl(
    { ...GEM_HEADER, sessionId: "22222222-bbbb" },
    { id: "u1", timestamp: at(0), type: "user", content: [{ text: "hello" }] },
    { id: "g1", timestamp: at(1_000), type: "gemini", content: "hi", tokens: { input: 100, cached: 0, output: 5, thoughts: 0, tool: 0, total: 105 }, model: "gemini-3-pro-preview" },
  ));
  const found = discoverLocalSessions({ home, claudeConfigDir: "", codexHome: "", geminiHome: "", geminiCliHome: cliHome });
  const byId = new Map(found.map((s) => [s.id, s]));
  assert.equal(found.length, 3);
  assert.ok(byId.get(parentId)!.path.endsWith(".jsonl"), "the .jsonl copy wins over the .json");
  const sub = byId.get("9d8c7b6a-0000-4000-8000-000000000001")!;
  assert.equal(sub.parentSessionId, parentId);
  assert.equal(sub.agent, "gemini-cli");
  assert.ok(byId.has("22222222-bbbb"), "sessions under $GEMINI_CLI_HOME/.gemini are found");
  const fleet = collectFleetRows({ home, claudeConfigDir: "", codexHome: "", geminiHome: "", geminiCliHome: cliHome, limit: 0 });
  assert.ok(fleet.some((r) => r.parentSessionId === parentId), "a subagent row names its parent");
  assert.equal(sessionAgent("gemini", join(chats, "session-x.jsonl")), "gemini-cli");
  assert.equal(sessionAgent("gemini", join(home, ".gemini", "antigravity", "brain", "c", ".system_generated", "logs", "transcript.jsonl")), "antigravity");
});

test("Gemini CLI: a cancelled call is not a failure; a shell exit code in the output is", (t) => {
  const home = tempHome(t);
  const path = join(home, ".gemini", "tmp", "proj", "chats", "session-2026-12-06T23-00-33333333.jsonl");
  const call = (id: string, command: string, status: string, response: Record<string, unknown>, display?: string) => ({
    id, name: "run_shell_command", args: { command }, status, timestamp: at(2_000),
    result: [{ functionResponse: { id, name: "run_shell_command", response } }], ...(display ? { resultDisplay: display } : {}),
  });
  put(path, jsonl(
    { ...GEM_HEADER, sessionId: "33333333-cccc" },
    { id: "u1", timestamp: at(0), type: "user", content: [{ text: "check" }] },
    { id: "g1", timestamp: at(1_000), type: "gemini", content: "", model: "gemini-3-pro-preview", tokens: { input: 1_000, cached: 0, output: 5, thoughts: 0, tool: 0, total: 1_005 },
      toolCalls: [
        call("c1", "sleep 100", "cancelled", { error: "Command cancelled by user." }),
        call("c2", "npm run build", "success", { output: "Output: tsc failed\nExit Code: 2" }),
        call("c3", "grep -r missing src", "success", { output: "Output: (empty)\nExit Code: 1" }),
        call("c4", "ls", "success", { output: "Output: a b" }),
      ] },
  ));
  const store = loadLocalSession(discoverLocalSessions({ home, claudeConfigDir: "", codexHome: "", geminiHome: "", geminiCliHome: "" })[0]!);
  const spans = store.turns[0]!.spans.slice(1);
  assert.deepEqual(spans.map((s) => s.status), ["ok", "error", "ok", "ok"], "grep's exit 1 answers the question; build's exit 2 is a failure");
  assert.equal(spans[0]!.detail, "Cancelled: Command cancelled by user.");
  assert.equal(spans[1]!.attributes.find((a) => a.key === "tool.exit_code")?.value, "2");
  assert.equal(spans[3]!.detail, "Output: a b");
});

test("Gemini CLI tool-use prompt tokens are input on top of the prompt count", (t) => {
  const home = tempHome(t);
  const path = join(home, "session-tool.jsonl");
  put(path, jsonl(
    { ...GEM_HEADER, sessionId: "44444444-dddd" },
    { id: "u1", timestamp: at(0), type: "user", content: [{ text: "search" }] },
    { id: "g1", timestamp: at(1_000), type: "gemini", content: "x", model: "gemini-3-pro-preview", tokens: { input: 1_000, cached: 400, output: 5, thoughts: 0, tool: 250, total: 1_255 } },
  ));
  const turn = loadLocalSession(local(path, "gemini")).turns[0]!;
  assert.equal(turn.context.cachedTokens, 400);
  assert.equal(turn.context.uncachedInputTokens, 850);
});

test("vrel inspect <path> reads a Gemini CLI JSONL file as Gemini CLI", (t) => {
  const home = tempHome(t);
  const path = join(home, ".gemini", "tmp", "project", "chats", "session-2026-12-06T20-00-3f2a9c1e.jsonl");
  put(path, geminiSampleJsonl());
  const out = execFileSync(process.execPath, [join(process.cwd(), "src", "cli.ts"), "inspect", path, "--json"], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", GEMINI_HOME: "", GEMINI_CLI_HOME: "" },
  });
  const report = JSON.parse(out) as { session: { id: string; kind: string; agent: string; turnCount: number }; tokens: { input: number; cached: number; output: number }; toolCalls: { calls: number; failed: number } };
  assert.equal(report.session.kind, "gemini");
  assert.equal(report.session.agent, "gemini-cli");
  assert.equal(report.session.id, GEM_HEADER.sessionId);
  assert.equal(report.session.turnCount, 2);
  assert.deepEqual([report.tokens.input, report.tokens.cached, report.tokens.output], [24_500, 19_000, 220]);
  assert.deepEqual([report.toolCalls.calls, report.toolCalls.failed], [1, 1]);
});

test("Gemini CLI paths are told from Antigravity and other files by where they are", () => {
  assert.equal(isGeminiCliPath("/h/.gemini/tmp/proj/chats/session-2026-12-06T20-00-3f2a9c1e.jsonl"), true);
  assert.equal(isGeminiCliPath("/h/.gemini/tmp/proj/chats/3f2a9c1e-1111.jsonl"), true, "a chats file without the session- prefix");
  assert.equal(isGeminiCliPath("/h/.gemini/tmp/proj/chats/parent-id/9d8c7b6a.jsonl"), true, "a subagent in chats/<parent>/");
  assert.equal(isGeminiCliPath("C:\\Users\\u\\.gemini\\tmp\\proj\\chats\\abc.json"), true, "Windows separators");
  assert.equal(isGeminiCliPath("/h/elsewhere/session-1.json"), true, "a session-* file given by path");
  assert.equal(isGeminiCliPath("/h/.gemini/tmp/proj/logs/session-1.jsonl"), false, "the activity log");
  assert.equal(isGeminiCliPath("/h/.gemini/tmp/proj/chats/notes.txt"), false);
  assert.equal(isGeminiCliPath("/h/.gemini/tmp/proj/chats/session-1.jsonl.tmp-42"), false);
  assert.equal(isGeminiCliPath("/h/.gemini/tmp/proj/chats/transcript.jsonl"), false, "an Antigravity transcript");
  assert.equal(isGeminiCliPath("/h/.claude/projects/-h-p/abc.jsonl"), false);
  assert.equal(isGeminiCliPath("/h/x/chats/abc.jsonl"), false, "a chats folder outside a tmp/<project> tree");
  assert.equal(sessionAgent("gemini", "/h/.gemini/tmp/proj/chats/parent-id/9d8c7b6a.jsonl"), "gemini-cli");
  assert.equal(sessionAgent("gemini", "/h/other/conversation.jsonl"), "antigravity");
});

test("Gemini CLI discovery skips what is not a chat and lists each file once", (t) => {
  const home = tempHome(t);
  const gem = join(home, ".gemini");
  const chats = join(gem, "tmp", "proj", "chats");
  const chat = (id: string) => jsonl(
    { ...GEM_HEADER, sessionId: id },
    // A tool result first (a resumed session can start with one): the summary is the first real prompt.
    { id: "r0", timestamp: at(0), type: "user", content: [{ functionResponse: { id: "c0", name: "read_file", response: { output: "x" } } }] },
    { id: "u1", timestamp: at(100), type: "user", content: [{ text: "the real prompt" }] },
    { id: "u0", timestamp: at(500), type: "user", content: [] },
    { id: "g1", timestamp: at(1_000), type: "gemini", content: "ok", model: "gemini-3-pro-preview", tokens: { input: 100, cached: 0, output: 5, thoughts: 0, tool: 0, total: 105 } },
  );
  put(join(chats, "session-2026-12-06T20-00-aaaaaaaa.jsonl"), chat("aaaaaaaa-1"));
  put(join(chats, "checkpoint-mytag.json"), chat("not-a-session"));
  put(join(chats, "session-2026-12-06T20-00-aaaaaaaa.jsonl.tmp-42"), chat("partial-write"));
  mkdirSync(join(chats, "session-dir.json", "x"), { recursive: true });
  // No .project_root: the short name is looked up in projects.json.
  put(join(gem, "tmp", "proj2", "chats", "session-2026-12-06T21-00-bbbbbbbb.jsonl"), chat("bbbbbbbb-2"));
  put(join(gem, "tmp", "proj2", ".project_root"), "\n");
  put(join(gem, "projects.json"), JSON.stringify({ projects: { "/home/user/registered-app": "proj2" } }));
  // .project_root names the project even when the folder's short name differs.
  put(join(gem, "tmp", "proj-1", "chats", "session-2026-12-06T21-30-eeeeeeee.jsonl"), chat("eeeeeeee-5"));
  put(join(gem, "tmp", "proj-1", ".project_root"), "/home/user/real-name\n");
  // GEMINI_HOME (vrel's override) naming the same folder, and a symlinked copy, are read once.
  if (process.platform !== "win32") symlinkSync(join(chats, "session-2026-12-06T20-00-aaaaaaaa.jsonl"), join(gem, "tmp", "proj2", "chats", "session-2026-12-06T22-00-cccccccc.jsonl"));
  const found = discoverLocalSessions({ home, claudeConfigDir: "", codexHome: "", geminiHome: gem, geminiCliHome: home });
  assert.deepEqual(found.map((x) => x.id).sort(), ["aaaaaaaa-1", "bbbbbbbb-2", "eeeeeeee-5"]);
  assert.equal(found.find((x) => x.id === "eeeeeeee-5")!.label, "gemini · real-name");
  const a = found.find((x) => x.id === "aaaaaaaa-1")!;
  assert.equal(a.summary, "the real prompt");
  assert.equal(a.label, "gemini · proj", "the folder name when nothing else names the project");
  assert.equal(found.find((x) => x.id === "bbbbbbbb-2")!.label, "gemini · registered-app");
  const store = loadLocalSession(a);
  assert.equal(store.turns[0]!.startedAtMs, Date.parse(at(500)), "an empty user message is a prompt, not a tool result");

  // GEMINI_HOME pointing at a .gemini folder outside the home.
  const other = tempHome(t);
  put(join(other, "tmp", "p", "chats", "session-2026-12-06T23-00-dddddddd.jsonl"), chat("dddddddd-4"));
  const extra = discoverLocalSessions({ home: tempHome(t), claudeConfigDir: "", codexHome: "", geminiHome: other, geminiCliHome: "" });
  assert.deepEqual(extra.map((x) => x.id), ["dddddddd-4"]);
});
