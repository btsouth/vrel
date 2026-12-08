import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { analyzeCacheAutopsy, type AutopsyEvidence } from "../src/cache-diff.ts";
import { exportBundle, loadBundle } from "../src/bundle.ts";
import { BUST_CAUSE_FIX, bustFix, callSignature, detectRetryLoops, fmtCount, isAnswerExit, isCheckCommand, unknownCauseFix } from "../src/insight.ts";
import { buildInspectReport, resolveSession } from "../src/inspect.ts";
import { loadLocalSession, type DiscoveredSession } from "../src/sessions.ts";
import { collectCrossSessionStats, collectDoctorReport, computeSessionAnalytics, failedOfCalls, formatDoctorReport, formatStatsReport } from "../src/stats.ts";
import { formatInspectText } from "../src/inspect.ts";
import { createDemoStore } from "../src/demo-data.ts";
import type { Turn, VrelStore } from "../src/types.ts";

const MINUTE = 60_000;
const BASE_MS = Date.now() - 3_600_000;
const at = (ms: number): string => new Date(BASE_MS + ms).toISOString();

function tempHome(t: TestContext): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "vrel-accuracy-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function put(path: string, rows: unknown[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}

function local(path: string, kind: DiscoveredSession["kind"]): DiscoveredSession {
  const stat = statSync(path);
  return { id: "fixture", kind, label: kind + " · fixture", path, mtimeMs: stat.mtimeMs, sizeBytes: stat.size };
}

/** Two turns of one conversation, 1 minute apart; the second one read `cached` of a 10k prefix from cache. */
function pair(cached: number, gapMs = MINUTE): [Turn, Turn] {
  const previous = structuredClone(createDemoStore().turns[0]!);
  previous.model = "claude-opus-4-6";
  previous.startedAtMs = BASE_MS;
  previous.durationMs = 1_000;
  previous.context.cachedTokens = 8_000;
  previous.context.uncachedInputTokens = 2_000;
  previous.rawRequestJson = "";
  previous.spans = previous.spans.filter((span) => span.kind === "llm");
  const current = structuredClone(previous);
  current.startedAtMs = BASE_MS + 1_000 + gapMs;
  current.context.cachedTokens = cached;
  current.context.uncachedInputTokens = 10_000 - cached;
  return [previous, current];
}

test("a model change whose cache held is not a bust; with a drop it is the cause", () => {
  const [previous, held] = pair(9_000);
  held.model = "claude-sonnet-4-6";
  const kept = analyzeCacheAutopsy(previous, held);
  assert.equal(kept.status, "hit");
  assert.equal(kept.wastedTokens, 0);
  assert.ok(kept.diffs.some((line) => line.section === "model"));

  const [, dropped] = pair(500);
  dropped.model = "claude-sonnet-4-6";
  const bust = analyzeCacheAutopsy(previous, dropped);
  assert.equal(bust.status, "bust");
  assert.equal(bust.cause, "modelSwitch");
  assert.equal(bust.wastedTokens, 9_500);

  // Every structural difference is a cause, never a detector: a changed system prompt with a held cache is no bust.
  const [, system] = pair(8_500);
  system.systemPromptHash = "changed";
  assert.equal(analyzeCacheAutopsy(previous, system).status, "hit");
});

test("a measured lifetime expiry outranks a model change; vrel's idle floor does not", () => {
  const [previous, current] = pair(0, 16 * 24 * 60 * MINUTE);
  current.model = "claude-sonnet-4-6";
  const expired = analyzeCacheAutopsy(previous, current, 0, 0, { cacheTtlMs: 60 * MINUTE });
  assert.equal(expired.cause, "ttl");
  const guessed = analyzeCacheAutopsy(previous, current, 0, 0, { retentionFloorMs: 5 * MINUTE });
  assert.equal(guessed.cause, "modelSwitch");
});

test("the API's cache diagnostics explain a detected drop and never detect one", () => {
  const [previous, current] = pair(500);
  const reported: AutopsyEvidence = { reportedMiss: { type: "messages_changed", missedTokens: 9_100 } };
  const bust = analyzeCacheAutopsy(previous, current, 0, 0, reported);
  assert.equal(bust.cause, "messageEdit");
  assert.match(bust.rootCause, /reported by the API's cache diagnostics, about 9,100 input tokens after the change/);
  assert.equal(bust.wastedTokens, 9_500, "re-sent tokens stay the measured ones, not the API's estimate");
  assert.deepEqual(bust.reportedMiss, { type: "messages_changed", missedTokens: 9_100 });

  // The API outranks a change vrel inferred itself for the same turn.
  current.model = "claude-sonnet-4-6";
  assert.equal(analyzeCacheAutopsy(previous, current, 0, 0, { reportedMiss: { type: "system_changed" } }).cause, "systemPrompt");
  current.model = previous.model;

  // previous_message_not_found and unavailable compared nothing: vrel's own lifetime logic decides.
  const [, late] = pair(500, 70 * MINUTE);
  const notFound = analyzeCacheAutopsy(previous, late, 0, 0, { cacheTtlMs: 60 * MINUTE, reportedMiss: { type: "previous_message_not_found" } });
  assert.equal(notFound.cause, "ttl");
  assert.equal(analyzeCacheAutopsy(previous, current, 0, 0, { reportedMiss: { type: "unavailable" } }).cause, "other");

  // A reported change whose cache still held (an earlier breakpoint hit) is recorded but is no bust.
  const [, held] = pair(9_000);
  const kept = analyzeCacheAutopsy(previous, held, 0, 0, { reportedMiss: { type: "tools_changed", missedTokens: 300 } });
  assert.equal(kept.status, "hit");
  assert.equal(kept.reportedMiss?.type, "tools_changed");
});

test("bundles keep the API-reported reason and reject a malformed one", (t) => {
  const store = createDemoStore();
  const turn = store.turns.find((entry) => entry.autopsy)!;
  turn.autopsy!.reportedMiss = { type: "system_changed", missedTokens: 1_200 };
  const path = join(tempHome(t), "reported.vrel.json");
  exportBundle(store, path);
  const loaded = loadBundle(path);
  assert.deepEqual(loaded.turns.find((entry) => entry.id === turn.id)?.autopsy?.reportedMiss, { type: "system_changed", missedTokens: 1_200 });
  const broken = JSON.parse(JSON.stringify(loaded)) as VrelStore;
  (broken.turns.find((entry) => entry.id === turn.id)!.autopsy as unknown as Record<string, unknown>).reportedMiss = { type: 7 };
  const brokenPath = join(dirname(path), "broken.vrel.json");
  writeFileSync(brokenPath, JSON.stringify({ version: 1, exportedAt: at(0), ...broken }));
  assert.throws(() => loadBundle(brokenPath));
});

const claudeUsage = (read: number, write: number) => ({
  input_tokens: 10, cache_read_input_tokens: read, cache_creation_input_tokens: write,
  cache_creation: { ephemeral_1h_input_tokens: write, ephemeral_5m_input_tokens: 0 }, output_tokens: 5,
});

test("the Claude loader reads cache_miss_reason and names its cause on a bust", (t) => {
  const path = join(tempHome(t), "diag.jsonl");
  const assistant = (id: string, ms: number, usage: unknown, diagnostics?: unknown) => ({
    type: "assistant", timestamp: at(ms), message: { id, model: "claude-opus-4-6", usage, diagnostics, content: [{ type: "text", text: id }] },
  });
  const user = (ms: number, content: unknown) => ({ type: "user", timestamp: at(ms), message: { role: "user", content } });
  put(path, [
    user(0, "start"),
    assistant("m1", 1_000, claudeUsage(0, 40_000), null),
    user(2_000, "next"),
    assistant("m2", 3_000, claudeUsage(40_000, 1_000), null),
    user(4_000, "edit"),
    assistant("m3", 5_000, claudeUsage(2_000, 39_500), { cache_miss_reason: { type: "messages_changed", cache_missed_input_tokens: 38_000 } }),
  ]);
  const turns = loadLocalSession(local(path, "claude"), { maxTurns: 0, statsOnly: true }).turns;
  assert.equal(turns[2]!.autopsy?.status, "bust");
  assert.equal(turns[2]!.autopsy?.cause, "messageEdit");
  assert.deepEqual(turns[2]!.autopsy?.reportedMiss, { type: "messages_changed", missedTokens: 38_000 });
  assert.equal(turns[1]!.autopsy?.reportedMiss, undefined);
});

function antigravity(home: string, rows: unknown[]): DiscoveredSession {
  const path = join(home, ".gemini", "antigravity", "brain", "conv-x", ".system_generated", "logs", "transcript.jsonl");
  put(path, rows);
  return local(path, "gemini");
}

const step = (index: number, ms: number, model: string, cached: number, uncached: number, extra: Record<string, unknown> = {}) => ({
  step_index: index, type: "PLANNER_RESPONSE", created_at: at(ms), model, input_tokens: uncached, cache_read_tokens: cached, output_tokens: 10, ...extra,
});

test("models that take turns are each compared with their own last call", (t) => {
  const home = tempHome(t);
  const session = antigravity(home, [
    { step_index: 0, type: "USER_INPUT", created_at: at(0), content: "<USER_REQUEST>go</USER_REQUEST>" },
    step(1, 1_000, "lead", 0, 100_000),
    step(2, 2_000, "lead", 100_000, 2_000),
    step(3, 3_000, "worker", 0, 30_000),
    step(4, 4_000, "worker", 30_000, 2_000),
    // The lead runs again and its own cache held: not a bust, though the previous request was the worker's.
    step(5, 5_000, "lead", 102_000, 2_000),
    step(6, 6_000, "worker", 32_000, 2_000),
    // The lead comes back within the floor and its cache is gone: observed, worded as such.
    step(7, 7_000, "lead", 0, 106_000),
    step(8, 7_500, "lead", 106_000, 2_000),
    step(9, 8_000, "worker", 34_000, 2_000),
    // The lead comes back 10 minutes after its own last call: past the 5m floor.
    { step_index: 10, type: "GENERIC", created_at: at(8_500), content: "done" },
    step(11, 8_000 + 10 * MINUTE, "lead", 0, 110_000),
  ]);
  const turns = loadLocalSession(session).turns;
  const byStep = (n: number) => turns.find((turn) => turn.id === `step-${n}`)!;
  assert.equal(byStep(5).autopsy?.status, "hit");
  assert.equal(byStep(5).autopsy?.baselineTurnId, "step-2");
  // A worker's first call is smaller than the lead's prompt: a new conversation, cold, as the context breakdown says.
  assert.equal(byStep(3).autopsy?.status, "cold");
  assert.equal(byStep(3).autopsy?.wastedTokens, 0);
  assert.match(byStep(3).autopsy!.rootCause, /^First call of worker: a new conversation/);
  assert.equal(byStep(3).contextChainStart, true);
  // The lead's cache was gone when it ran again: observed, not blamed on the worker.
  assert.equal(byStep(7).autopsy?.cause, "modelHandoff");
  assert.equal(byStep(7).autopsy?.baselineTurnId, "step-5");
  assert.match(byStep(7).autopsy!.rootCause, /^This model's cache was gone when it ran again: worker ran in between, and its own last call was \d+s before; the transcript does not show why the cache lapsed$/);
  assert.equal(computeSessionAnalytics({ ...loadLocalSession(session), turns }).bustCauses.find((c) => c.cause === "modelHandoff")?.title,
    "This model's cache was gone when it ran again");
  assert.equal(byStep(11).autopsy?.baselineTurnId, "step-8");
  assert.equal(byStep(11).autopsy?.cause, "idle");
  assert.match(byStep(11).autopsy!.rootCause, /counted from this model's own last call, worker ran in between/);
  assert.match(byStep(11).autopsy!.rootCause, /the agent was waiting/);
});

test("a model's first call continues the conversation unless its prompt is under half the previous one", (t) => {
  const home = tempHome(t);
  const session = antigravity(home, [
    step(1, 1_000, "lead", 0, 100_000),
    step(2, 2_000, "lead", 100_000, 2_000),
    // A mid-thread switch re-sends the whole history, counted by the new model's tokenizer (here 7% fewer tokens).
    step(3, 3_000, "other", 0, 95_000),
    // Under half the previous request: a new conversation, not a bust.
    step(4, 4_000, "third", 0, 47_000),
  ]);
  const turns = loadLocalSession(session).turns;
  assert.equal(turns[2]!.autopsy?.status, "bust");
  assert.equal(turns[2]!.autopsy?.cause, "modelSwitch");
  assert.equal(turns[2]!.autopsy?.rootCause, "Model changed (lead -> other)");
  assert.equal(turns[2]!.contextChainStart, undefined);
  assert.equal(turns[3]!.autopsy?.status, "cold");
  assert.equal(turns[3]!.autopsy?.wastedTokens, 0);
  assert.equal(turns[3]!.contextChainStart, true);
});

test("with three models taking turns, the models that ran in between are all named", (t) => {
  const home = tempHome(t);
  const session = antigravity(home, [
    step(1, 1_000, "lead", 0, 100_000),
    step(2, 2_000, "lead", 100_000, 2_000),
    step(3, 3_000, "worker", 0, 30_000),
    step(4, 4_000, "helper", 0, 20_000),
    step(5, 5_000, "worker", 30_000, 1_000),
    step(6, 6_000, "lead", 0, 104_000),
  ]);
  const lead = loadLocalSession(session).turns.find((turn) => turn.id === "step-6")!;
  assert.equal(lead.autopsy?.cause, "modelHandoff");
  assert.match(lead.autopsy!.rootCause, /: worker, helper ran in between/);
});

test("a load cut to the latest turns keeps each model's own baseline from before the cut", (t) => {
  const home = tempHome(t);
  const session = antigravity(home, [
    step(1, 1_000, "lead", 0, 100_000),
    step(2, 2_000, "lead", 100_000, 2_000),
    step(3, 3_000, "worker", 0, 30_000),
    step(4, 4_000, "worker", 30_000, 2_000),
    step(5, 5_000, "lead", 0, 104_000),
  ]);
  const whole = loadLocalSession(session).turns.at(-1)!;
  const cut = loadLocalSession(session, { maxTurns: 1 }).turns;
  assert.equal(cut.length, 1);
  assert.equal(cut[0]!.autopsy?.baselineTurnId, "step-2");
  assert.equal(cut[0]!.autopsy?.cause, "modelHandoff");
  assert.deepEqual(cut[0]!.autopsy, whole.autopsy);
});

test("a Claude turn that read nothing but wrote the cache is the next turn's baseline", (t) => {
  const path = join(tempHome(t), "writes.jsonl");
  const assistant = (id: string, ms: number, model: string, usage: unknown) => ({
    type: "assistant", timestamp: at(ms), message: { id, model, usage, content: [{ type: "text", text: id }] },
  });
  const user = (ms: number) => ({ type: "user", timestamp: at(ms), message: { role: "user", content: "go" } });
  put(path, [
    user(0),
    assistant("m1", 1_000, "claude-opus-4-6", claudeUsage(0, 50_000)),
    user(2_000),
    // Read 0 again 2 seconds later: the 50k written on m1 was lost.
    assistant("m2", 3_000, "claude-opus-4-6", claudeUsage(0, 51_000)),
  ]);
  const turns = loadLocalSession(local(path, "claude"), { maxTurns: 0, statsOnly: true }).turns;
  assert.equal(turns[1]!.autopsy?.status, "bust");
  assert.equal(turns[1]!.autopsy?.wastedTokens, 50_000);
  assert.equal(turns[1]!.autopsy?.cause, "other");

  // A provider that records no cache writes (Antigravity here) is held to what was measurably read.
  const session = antigravity(tempHome(t), [step(1, 1_000, "m", 0, 50_000), step(2, 2_000, "m", 0, 51_000)]);
  assert.equal(loadLocalSession(session).turns[1]!.autopsy?.status, "warm");
});

test("a compaction while the other model ran resets the returning model's baseline", (t) => {
  const home = tempHome(t);
  const session = antigravity(home, [
    step(1, 1_000, "lead", 0, 100_000),
    step(2, 2_000, "lead", 100_000, 2_000),
    step(3, 3_000, "worker", 0, 30_000),
    { step_index: 4, type: "CHECKPOINT", created_at: at(4_000), input_tokens: 30_000, cache_read_tokens: 0, output_tokens: 100, content: "Summary" },
    step(5, 5_000, "worker", 0, 5_000),
    step(6, 6_000, "lead", 0, 8_000),
  ]);
  const lead = loadLocalSession(session).turns.find((turn) => turn.id === "step-6")!;
  assert.equal(lead.autopsy?.status, "cold");
  assert.equal(lead.autopsy?.wastedTokens, 0);
});

test("pause fix text fits a waiting agent, and only a subagent's 5m cache gets the subagent setting", () => {
  for (const cause of ["ttl", "idle"] as const) {
    assert.match(BUST_CAUSE_FIX[cause], /re-sent once/);
    assert.match(BUST_CAUSE_FIX[cause], /compacting or continuing from a handoff/);
    assert.doesNotMatch(BUST_CAUSE_FIX[cause], /new thread for unrelated work|subagentPromptCacheTtl/);
  }
  // A known 5m cache gets the one setting that keeps it through a pause, and nothing else.
  const main5m = 'For Claude Code, set promptCacheTtl to "1h" to keep the cache through pauses up to an hour (1h cache writes count as 2x input).';
  const sub5m = 'For Claude Code subagents, set subagentPromptCacheTtl to "1h" to keep the cache through pauses up to an hour (1h cache writes count as 2x input).';
  assert.equal(BUST_CAUSE_FIX.ttl5m, main5m);
  assert.doesNotMatch(BUST_CAUSE_FIX.ttl5m, /new thread for unrelated work|subagentPromptCacheTtl|re-sent once/);
  const [previous, current] = pair(0, 7 * MINUTE);
  const main = analyzeCacheAutopsy(previous, current, 0, 0, { cacheTtlMs: 5 * MINUTE, resumedBy: "agent" });
  assert.match(main.rootCause, /the agent was waiting/);
  assert.equal(bustFix(main), main5m);
  const sub = analyzeCacheAutopsy(previous, current, 0, 0, { cacheTtlMs: 5 * MINUTE, subagent: true, resumedBy: "user" });
  assert.match(sub.rootCause, /a user prompt started this turn/);
  assert.equal(bustFix(sub), sub5m);
});

test("expected exits: SIGPIPE behind a pipe, and exit 1 from a probe with no error text", () => {
  assert.equal(isAnswerExit("grep -rn needle src", 1, "Exit code 1"), true);
  assert.equal(isAnswerExit("cd repo && rg -n 'a|b' lib", 1, ""), true);
  assert.equal(isAnswerExit("which nc socat 2>/dev/null", 1, "Exit code 1\n"), true);
  assert.equal(isAnswerExit("ssh host 'ls /srv | head; which sqlite3 2>/dev/null'", 1, "Exit code 1\napp.db"), true);
  assert.equal(isAnswerExit("ssh host 'bash -lc \"command -v go\"'", 1, "Exit code 1"), true);
  assert.equal(isAnswerExit("[ -f build/out ]", 1, ""), true);
  assert.equal(isAnswerExit("set -euo pipefail\nfind . -name '*.ts' | head -3", 141, "Command exited with code 141."), true);

  assert.equal(isAnswerExit("cat big.log", 141, ""), false, "no pipe, no excuse");
  assert.equal(isAnswerExit("grep needle missing.txt", 1, "grep: missing.txt: No such file or directory"), false);
  assert.equal(isAnswerExit("grep needle src", 2, ""), false);
  assert.equal(isAnswerExit("npm test", 1, ""), false);
  assert.equal(isAnswerExit("grep needle src && npm test", 1, ""), false);
  assert.equal(isAnswerExit("! grep needle src", 1, ""), false);
  assert.equal(isAnswerExit("python3 - <<'PY'\nprint(1)\nPY\ngrep x y", 1, ""), false);
  assert.equal(isAnswerExit("echo 'unterminated", 1, ""), false);
  // A wrapper that failed before the probe ran says so on a line of its own.
  assert.equal(isAnswerExit("sudo -n grep needle /etc/app.conf", 1, "sudo: a password is required"), false);
  assert.equal(isAnswerExit("sudo grep needle /etc/app.conf", 1, "sudo: a password is required"), false);
  assert.equal(isAnswerExit("sudo grep needle /etc/app.conf", 1, "Exit code 1"), true, "sudo itself ran fine");
  assert.equal(isAnswerExit("ssh host 'grep x y'", 1, "ssh: host: Name or service unknown"), false);
  assert.equal(isAnswerExit("bash -c 'grep x y'", 1, "bash: line 1: y: Permission problem"), false);
  assert.equal(isAnswerExit("sh -c 'grep x y'", 1, "sh: 1: syntax trouble"), false);
  assert.equal(isAnswerExit("env FOO=1 grep x y", 1, "env: 'grep': Operation not permitted"), false);
  assert.equal(isAnswerExit("timeout 5 grep x y", 1, "timeout: sending signal TERM"), false);
  assert.equal(isAnswerExit("grep -c sudo: auth.log", 1, "0"), true, "a match count is not a wrapper's error line");
});

test("a probe after && is excused only when every command before it is a probe or a cd", () => {
  assert.equal(isAnswerExit("./check.sh && rg TODO", 1, "Mismatch in 3 files"), false, "check.sh may have failed and ended the line");
  assert.equal(isAnswerExit("make && grep -q ok build.log", 1, ""), false);
  assert.equal(isAnswerExit("make &&\n  grep -q ok build.log", 1, ""), false, "a line break after && keeps the &&");
  assert.equal(isAnswerExit("make || grep -q ok build.log", 1, ""), false);
  assert.equal(isAnswerExit("make && cat build.log | grep -q ok", 1, ""), false);
  assert.equal(isAnswerExit("make; grep -q ok build.log", 1, ""), true, "after ; the probe decides the status");
  assert.equal(isAnswerExit("make\ngrep -q ok build.log", 1, ""), true);
  assert.equal(isAnswerExit("make | grep -q ok", 1, ""), true);
  assert.equal(isAnswerExit("make; cd out && rg -q ok", 1, ""), true);
  assert.equal(isAnswerExit("rg -q a src && rg -q b src", 1, ""), true);
  assert.equal(isAnswerExit("test -f a && grep -q x a", 1, ""), true);
  assert.equal(isAnswerExit("make && seq 1000 | head -1", 141, ""), false);
});

test("checks are decided from the command name, and anything vrel cannot read is not one", () => {
  for (const command of [
    "npm test", "npm run test:unit", "pnpm build", "yarn lint", "bun run typecheck", "npx vitest run", "npx tsc --noEmit",
    "pytest -q tests", "python3 -m pytest", "cargo test --all", "cargo clippy", "go test ./...", "go vet ./...", "node --test test/*.test.ts",
    "make", "make -j8 check", "ctest --output-on-failure", "npx playwright test", "npx prettier --check src", "eslint .", "ruff check .",
    "cd app && npm test", "npm test 2>&1 | tail -50", "cmake --build build", "env CI=1 npm test", "pnpm exec vitest run", "yarn dlx tsc",
  ]) assert.equal(isCheckCommand(command), true, command);
  for (const command of [
    "npm install", "npm run dev", "npx prettier --write src", "cargo run", "go run .", "node script.js", "bash -c 'npm test'",
    "ssh host 'cargo test'", "./run-tests.sh", "pnpm exec", "pnpm exec node x.js", "rg TODO", "npm test && git push", "git commit -m test", "playwright codegen", "", "echo 'unterminated",
  ]) assert.equal(isCheckCommand(command), false, command);
});

test("doctor counts failures against tool calls, splits checks, and reports one call per retry loop", (t) => {
  const home = tempHome(t);
  let n = 0;
  const session = (name: string, commands: Array<[string, boolean]>): void => {
    const rows: unknown[] = [{ type: "user", timestamp: at(0), message: { role: "user", content: "go" } }];
    commands.forEach(([command, failed], i) => {
      const id = `c${++n}`;
      rows.push({ type: "assistant", timestamp: at(1_000 + i * 2_000), message: { id: `m${n}`, model: "claude-opus-4-6", usage: claudeUsage(i === 0 ? 0 : 1_000, i === 0 ? 1_000 : 10), content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
      rows.push({ type: "user", timestamp: at(2_000 + i * 2_000), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: failed ? "Exit code 1\nError: failed" : "ok", is_error: failed }] } });
    });
    put(join(home, ".claude", "projects", "-p", `${name}.jsonl`), rows);
  };
  // Two different calls failing twice each: no loop, and nothing adds them up.
  session("twice", [["npm test", true], ["npm test", true], ["cargo build", true], ["cargo build", true]]);
  // One call failing three times in a row is a loop; a failed cat is not a check.
  session("loop", [["npm test", true], ["npm test", true], ["npm test", true], ["cat missing.txt", true], ["ls", false]]);
  const report = collectDoctorReport({ home, claudeConfigDir: "", codexHome: "", geminiHome: "", days: 7 });
  assert.equal(report.toolCallCount, 9);
  assert.equal(report.errorCount, 8);
  assert.equal(report.checkErrorCount, 7);
  assert.equal(report.otherErrorCount, 1);
  assert.equal(report.toolErrorRate, 8 / 9);
  assert.deepEqual(report.retryLoops.map((l) => [l.tool, l.call, l.failures, l.maxStreak]), [["Bash", "npm test", 3, 3]]);
  const finding = report.findings.find((f) => f.kind === "retryLoop")!;
  assert.equal(finding.title, "Retry loop: Bash failed 3x in a row");
  assert.match(finding.evidence, /^One call \(npm test\) failed 3 times in a row\. Latest error: /);
  const text = formatDoctorReport(report, false);
  assert.ok(text.replace(/\s+/g, " ").includes("8 failed of 9 tool calls (88.9%): 7 were checks (tests, builds, linters, by command name), 1 other"));
  assert.match(text, /Bash +8 failed {2}in 2 sessions {2}longest loop: 3 in a row/);
  assert.match(text, /↻ Bash 3 in a row {2}npm test/);
  assert.doesNotMatch(text, /tool errors|x in a row|x streak/);
  for (const line of text.split("\n")) assert.ok(line.length <= 86, `line over 86 columns: ${line}`);
  // Section 1 reads so the division can be done: input, share from cache, uncached, then the busts' part of that.
  assert.match(text, /[\d.]+k tokens in · [\d.]+% from cache · [\d.]+k sent uncached/);
  assert.match(formatDoctorReport({ ...report, sessionCount: 1_136, turnCount: 76_969 }, false), /1,136 sessions {2}· {2}76,969 turns/);
});

test("doctor and stats text show busts with their per-agent fix, and inspect text shows the failure base and loops", (t) => {
  const home = tempHome(t);
  const claudeRow = (id: string, ms: number, read: number, write: number, content: unknown[]) =>
    ({ type: "assistant", timestamp: at(ms), message: { id, model: "claude-opus-4-6", usage: claudeUsage(read, write), content } });
  const bash = (id: string, command: string) => ({ type: "tool_use", id, name: "Bash", input: { command } });
  const fail = (ms: number, id: string) => ({ type: "user", timestamp: at(ms), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "Exit code 1\nError: failed", is_error: true }] } });
  put(join(home, ".claude", "projects", "-p", "c.jsonl"), [
    { type: "user", timestamp: at(0), message: { role: "user", content: "go" } },
    claudeRow("m1", 1_000, 0, 40_000, [bash("b1", "npm test")]), fail(1_500, "b1"),
    claudeRow("m2", 2_000, 40_000, 100, [bash("b2", "npm test")]), fail(2_500, "b2"),
    // The cache read drops 1s later with nothing recorded: an unknown cause in a Claude Code session.
    claudeRow("m3", 3_000, 0, 40_200, [bash("b3", "npm test")]), fail(3_500, "b3"),
    claudeRow("m4", 4_000, 40_200, 100, [{ type: "text", text: "done" }]),
  ]);
  antigravity(home, [step(1, 1_000, "m", 0, 50_000), step(2, 2_000, "m", 50_000, 1_000), step(3, 3_000, "m", 0, 51_000)]);
  const report = collectDoctorReport({ home, claudeConfigDir: "", codexHome: "", days: 7 });
  const other = report.bustCauses.find((c) => c.cause === "other")!;
  assert.equal(other.count, 2);
  assert.match(other.fix, /^The transcript doesn't record what changed\. For Claude Code, rerun under vrel claude.* For Antigravity and Gemini CLI, Google's implicit caching/);
  for (const share of [false, true]) {
    const text = formatDoctorReport(report, false, share);
    assert.match(text, /⚡ Cause not in the transcript +2x +\d+k tok/);
    assert.match(text, /\d+k of that \(\d+%\) was context re-sent after 2 cache busts/);
    assert.match(text, /✕ Bash +3 failed {2}in 1 session {2}longest loop: 3 in a row/);
  }
  const stats = formatStatsReport(collectCrossSessionStats({ home, claudeConfigDir: "", codexHome: "", days: 7 }), false);
  assert.match(stats, /\d+k of the new input \(\d+%\) was context re-sent after 2 cache busts/);

  const inspect = formatInspectText(buildInspectReport(resolveSession(join(home, ".claude", "projects", "-p", "c.jsonl")), { turns: 0, full: false }));
  assert.match(inspect, /^Tool calls: 3 failed of 3 tool calls \(100\.0%\): 3 were checks/m);
  assert.match(inspect, /^ {2}Bash npm test: failed 3x in a row \(3 failures in loops\)$/m);
});

test("count formatting and the failure base line", () => {
  assert.deepEqual([fmtCount(0), fmtCount(999), fmtCount(1_000), fmtCount(76_969), fmtCount(1_234_567), fmtCount(-1_500)], ["0", "999", "1,000", "76,969", "1,234,567", "-1,500"]);
  assert.equal(failedOfCalls(2_733, 102_000, 650), "2,733 failed of 102k tool calls (2.7%): 650 were checks (tests, builds, linters, by command name), 2,083 other");
  assert.equal(failedOfCalls(0, 40, 0), "0 failed of 40 tool calls (0.0%)");
  assert.equal(failedOfCalls(1, 5_000, 1), "1 failed of 5,000 tool calls (<0.1%): 1 was a check (tests, builds, linters, by command name), 0 other");
});

test("an unknown cause's fix depends on the agent the bust came from", () => {
  const [previous, current] = pair(0, 1_000);
  const bust = analyzeCacheAutopsy(previous, current);
  assert.equal(bust.cause, "other");
  assert.match(bustFix(bust, "anthropic"), /rerun under vrel claude/);
  assert.match(bustFix(bust, "openai"), /^The transcript doesn't record what changed\. For Codex, a wire capture \(vrel codex\) needs API-key auth/);
  assert.doesNotMatch(bustFix(bust, "openai"), /vrel claude/);
  assert.match(bustFix(bust, "gemini"), /implicit caching is opportunistic/);
  assert.doesNotMatch(bustFix(bust, "gemini"), /vrel claude/);
  const both = unknownCauseFix(new Set(["gemini", "openai"] as const));
  assert.ok(both.indexOf("For Codex") < both.indexOf("For Antigravity"), "a fixed order");
  assert.doesNotMatch(both, /Claude Code/);
});

test("an exit that answers the question is not counted as a failure anywhere", (t) => {
  const path = join(tempHome(t), "exits.jsonl");
  const bash = (id: string, command: string) => ({ type: "tool_use", id, name: "Bash", input: { command } });
  put(path, [
    { type: "user", timestamp: at(0), message: { role: "user", content: "look" } },
    { type: "assistant", timestamp: at(1_000), message: { id: "m1", model: "claude-opus-4-6", usage: claudeUsage(0, 1_000), content: [bash("t1", "grep -rn needle src"), bash("t2", "npm test")] } },
    { type: "user", timestamp: at(2_000), message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "t1", content: "Exit code 1", is_error: true },
      { type: "tool_result", tool_use_id: "t2", content: "Exit code 1\nError: 2 tests failed", is_error: true },
    ] } },
    { type: "assistant", timestamp: at(3_000), message: { id: "m2", model: "claude-opus-4-6", usage: claudeUsage(1_000, 100), content: [{ type: "text", text: "ok" }] } },
  ]);
  const store = loadLocalSession(local(path, "claude"), { maxTurns: 0, statsOnly: true });
  const spans = store.turns[0]!.spans.filter((span) => span.kind !== "llm");
  assert.deepEqual(spans.map((span) => span.status), ["ok", "error"]);
  assert.equal(computeSessionAnalytics(store).errorCount, 1);
});

test("a retry loop needs the same call failing back to back", () => {
  const store = createDemoStore();
  const template = store.turns[0]!;
  let n = 0;
  const turn = (calls: Array<{ name: string; args: string; failed: boolean }>): Turn => {
    const next = structuredClone(template);
    next.id = `t${++n}`;
    next.index = n;
    next.messages = [];
    next.spans = [next.spans.find((span) => span.kind === "llm")!];
    for (const call of calls) {
      const id = `${next.id}:${next.spans.length}`;
      next.spans.push({ id, parentId: next.spans[0]!.id, name: call.name, service: "tool", kind: "tool", status: call.failed ? "error" : "ok", startMs: 0, durationMs: 1, detail: call.failed ? "Error: boom" : "", attributes: [] });
      next.messages.push({ role: "tool", label: call.name, content: "", toolName: call.name, toolArgs: call.args, toolResult: call.failed ? "Error: boom" : "fine", toolCallId: id });
    }
    return next;
  };
  const edit = (content: string) => JSON.stringify({ TargetFile: "/src/app.ts", ReplacementContent: content });
  const run = (command: string, timeout: number) => JSON.stringify({ CommandLine: command, WaitMsBeforeAsync: timeout });
  const loops = detectRetryLoops({ ...store, turns: [
    // Different edits of one file are different calls, not a retry.
    turn([{ name: "edit_file", args: edit("one"), failed: true }]),
    turn([{ name: "edit_file", args: edit("two"), failed: true }]),
    turn([{ name: "edit_file", args: edit("three"), failed: true }]),
    // Many different commands failing once each are failures, not a loop.
    ...["a", "b", "c", "d"].map((cmd) => turn([{ name: "run_command", args: run(`make ${cmd}`, 100), failed: true }])),
    // The same failing command twice apart (a success in between) is not a loop either.
    turn([{ name: "run_command", args: run("make a", 100), failed: false }]),
    // The same command three times in a row with a different timeout is.
    turn([{ name: "run_command", args: run("npm test", 100), failed: true }]),
    turn([{ name: "run_command", args: run("npm test", 5_000), failed: true }]),
    turn([{ name: "run_command", args: run("npm test", 9_000), failed: true }]),
  ] });
  assert.deepEqual(loops.map((loop) => [loop.tool, loop.failures, loop.maxStreak, loop.topArgFailures]), [["run_command", 3, 3, 3]]);
  assert.equal(callSignature(edit("one")) === callSignature(edit("two")), false);
  assert.equal(callSignature(run("npm test", 1)), callSignature(run("npm test", 2)));
});

test("a Codex command's recorded exit status reaches inspect even when its output has no exit line", (t) => {
  const home = tempHome(t);
  const path = join(home, ".codex", "sessions", "2026", "12", "06", "rollout-2026-12-06T00-00-00-exit.jsonl");
  const codex = (type: string, ms: number, payload: Record<string, unknown>) => ({ type, timestamp: at(ms), payload });
  put(path, [
    codex("session_meta", 0, { cwd: "/home/dev/app" }),
    codex("event_msg", 0, { type: "task_started", turn_id: "t1" }),
    codex("turn_context", 1, { turn_id: "t1", model: "gpt-6.2-sol" }),
    codex("response_item", 50, { type: "reasoning", summary: [{ type: "summary_text", text: "Check" }] }),
    codex("event_msg", 100, { type: "item_completed", turn_id: "t1", item: {
      type: "CommandExecution", id: "exec-1", command: ["/usr/bin/bash", "-lc", "ssh devbox 'make check'"], status: "failed",
      aggregated_output: "ssh: connect to host devbox port 22: Connection refused", exit_code: 255,
    } }),
    codex("event_msg", 200, { type: "token_count", info: { last_token_usage: { input_tokens: 1_000, cached_input_tokens: 0, output_tokens: 5 } } }),
  ]);
  const store = loadLocalSession(local(path, "codex"));
  const span = store.turns[0]!.spans.find((entry) => entry.status === "error")!;
  assert.equal(span.attributes.find((a) => a.key === "tool.exit_code")?.value, "255");
  const report = buildInspectReport(resolveSession(path, { home, claudeConfigDir: "", codexHome: join(home, ".codex"), geminiHome: "" }), { turns: 5, full: false });
  const failures = report.failures as Array<Record<string, unknown>>;
  assert.equal(failures[0]?.exitCode, 255);
});

test("the first difference seen is the cause, and a tool added at the end counts", () => {
  const [previous, current] = pair(500);
  current.model = "claude-sonnet-4-6";
  current.systemPromptHash = "changed";
  assert.equal(analyzeCacheAutopsy(previous, current).cause, "modelSwitch");
  const [base, grown] = pair(500);
  base.toolSchemas = base.toolSchemas.slice(0, 2);
  grown.toolSchemas = base.toolSchemas.concat([{ ...base.toolSchemas[0]!, name: "extra", hash: "x" }]);
  const result = analyzeCacheAutopsy(base, grown);
  assert.equal(result.cause, "toolSchema");
  assert.match(result.rootCause, /^Tool count changed \(2 -> 3\)$/);
  // Removing the first tool shifts every later one: a mismatch at index 0 that is also a count change.
  const [, shrunk] = pair(500);
  shrunk.toolSchemas = base.toolSchemas.slice(1);
  assert.match(analyzeCacheAutopsy(base, shrunk).rootCause, /^Tool count changed \(2 -> 1\)$/);
});

test("the shell splitter respects escapes, substitutions and comments", () => {
  assert.equal(isAnswerExit("grep foo\\;bar src", 1, ""), true);
  assert.equal(isAnswerExit("rg needle $(ls a; echo b)", 1, ""), true);
  assert.equal(isAnswerExit("grep needle src # npm test", 1, ""), true);
});

test("Codex exit status comes from JSON, an object output, or a header line before the output", (t) => {
  const home = tempHome(t);
  const path = join(home, ".codex", "sessions", "2026", "12", "06", "rollout-2026-12-06T00-00-00-codes.jsonl");
  const item = (ms: number, payload: Record<string, unknown>) => ({ type: "response_item", timestamp: at(ms), payload });
  const call = (id: string, cmd: string, ms: number) => item(ms, { type: "function_call", call_id: id, name: "exec_command", arguments: JSON.stringify({ cmd }) });
  put(path, [
    { type: "event_msg", timestamp: at(0), payload: { type: "task_started", turn_id: "t1" } },
    call("a", "grep needle src", 10),
    item(20, { type: "function_call_output", call_id: "a", output: '{"exit_code":1,"output":""}' }),
    call("b", "grep needle src", 30),
    item(40, { type: "function_call_output", call_id: "b", output: { exit_code: 1, output: "" } }),
    call("c", "grep needle src", 50),
    item(60, { type: "function_call_output", call_id: "c", output: "Wall time: 0.1s\nProcess exited with code 1\nOutput:\n" }),
    // An exit line after the Output: marker is the command's own stdout, not its status.
    call("d", "grep needle src", 70),
    item(80, { type: "function_call_output", call_id: "d", is_error: true, output: "Output:\nExit code 1" }),
    call("f", "grep needle src", 85),
    item(88, { type: "function_call_output", call_id: "f", is_error: true }),
    call("e", "npm test", 90),
    item(100, { type: "function_call_output", call_id: "e", output: "Process exited with code 1\nOutput:\n" }),
    { type: "event_msg", timestamp: at(200), payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1_000, cached_input_tokens: 0, output_tokens: 5 } } } },
  ]);
  const spans = loadLocalSession(local(path, "codex")).turns.flatMap((turn) => turn.spans.filter((span) => span.kind !== "llm"));
  assert.deepEqual(spans.map((span) => [span.id, span.status]), [["a", "ok"], ["b", "ok"], ["c", "ok"], ["d", "error"], ["f", "error"], ["e", "error"]]);
});

test("a returning model's measured cache lifetime comes from its own writes", (t) => {
  const path = join(tempHome(t), "two-models.jsonl");
  const assistant = (id: string, ms: number, model: string, usage: unknown) => ({
    type: "assistant", timestamp: at(ms), message: { id, model, usage, content: [{ type: "text", text: id }] },
  });
  const user = (ms: number) => ({ type: "user", timestamp: at(ms), message: { role: "user", content: "go" } });
  const fiveMinute = { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5 };
  put(path, [
    user(0), assistant("a1", 1_000, "claude-opus-4-6", claudeUsage(0, 50_000)),
    user(2_000), assistant("a2", 3_000, "claude-opus-4-6", claudeUsage(50_000, 0)),
    // The side model never wrote cache, so the 1h lifetime is only in the main model's own history.
    user(4_000), assistant("b1", 5_000, "claude-haiku-4-5", fiveMinute),
    user(70 * MINUTE), assistant("a3", 70 * MINUTE + 1_000, "claude-opus-4-6", claudeUsage(0, 51_000)),
  ]);
  const a3 = loadLocalSession(local(path, "claude"), { maxTurns: 0, statsOnly: true }).turns.find((turn) => turn.id === "a3")!;
  assert.equal(a3.autopsy?.baselineTurnId, "a2");
  assert.equal(a3.autopsy?.cause, "ttl");
});
