import assert from "node:assert/strict";
import { test } from "node:test";
import { createDemoStore } from "../src/demo-data.ts";
import { computeSessionAnalytics } from "../src/stats.ts";

// The demo is synthetic, and it is what the README media and `vrel demo` show. These hold it to how Claude Code and
// Anthropic's prompt cache behave, so a number typed by hand cannot drift into something the API could not return.

const store = createDemoStore();
const turns = store.turns;
const BUST = 4; // index of turn 5

function prompt(i: number): number {
  return turns[i]!.context.cachedTokens + turns[i]!.context.uncachedInputTokens;
}
function added(i: number): number {
  return turns[i]!.contextAdded!.reduce((sum, b) => sum + b.tokens, 0);
}
function usage(i: number): { input_tokens: number; cache_creation_input_tokens: number; cache_read_input_tokens: number; output_tokens: number } {
  return (JSON.parse(turns[i]!.rawResponseJson) as { usage: ReturnType<typeof usage> }).usage;
}

test("demo: each request reads the previous prompt from cache and sends only what the turn added", () => {
  assert.equal(turns[0]!.context.cachedTokens, 0, "the first request has nothing to read");
  for (let i = 1; i < turns.length; i++) {
    assert.equal(prompt(i), prompt(i - 1) + added(i), `T${i + 1}: the prompt grows by what the turn added`);
    if (i === BUST) continue;
    assert.equal(turns[i]!.context.cachedTokens, prompt(i - 1), `T${i + 1}: cache read is the previous prompt`);
    assert.equal(turns[i]!.context.uncachedInputTokens, added(i), `T${i + 1}: new input is what the turn added`);
    assert.equal(turns[i]!.autopsy?.status, "hit", `T${i + 1}`);
  }
});

test("demo: the bust turn reads nothing because the 5m cache expired during a 7m 12s pause", () => {
  const prev = turns[BUST - 1]!;
  const bust = turns[BUST]!;
  // Every write used the 5-minute lifetime, the default with an API key.
  for (let i = 0; i < turns.length; i++) {
    const llm = turns[i]!.spans.find((s) => s.kind === "llm")!;
    assert.equal(llm.attributes.find((a) => a.key === "usage.cache_write_5m_tokens")?.value, String(usage(i).cache_creation_input_tokens), `T${i + 1} 5m write`);
    assert.equal(llm.attributes.some((a) => a.key === "usage.cache_write_1h_tokens"), false, `T${i + 1} writes no 1h cache`);
    assert.equal(typeof turns[i]!.startedAtMs, "number", `T${i + 1} has a start time`);
  }
  const gapMs = bust.startedAtMs! - (prev.startedAtMs! + prev.durationMs);
  assert.equal(gapMs, 7 * 60_000 + 12_000, "turn 5 starts 7m 12s after turn 4 ended");
  assert.ok(gapMs > 5 * 60_000, "the pause is longer than the 5m cache lifetime");
  for (let i = 1; i < turns.length; i++) {
    if (i === BUST) continue;
    const gap = turns[i]!.startedAtMs! - (turns[i - 1]!.startedAtMs! + turns[i - 1]!.durationMs);
    assert.ok(gap >= 0 && gap < 5 * 60_000, `T${i + 1} starts within the cache lifetime (${gap}ms)`);
  }

  // Nothing in the prompt changed: the model, system prompt and tools are the same, so the miss is the expiry.
  assert.equal(bust.model, prev.model);
  assert.equal(bust.systemPromptHash, prev.systemPromptHash);
  assert.deepEqual(bust.toolSchemas.map((t) => `${t.name}#${t.hash}`), prev.toolSchemas.map((t) => `${t.name}#${t.hash}`));
  assert.equal(bust.context.cachedTokens, 0, "the expired entry leaves nothing to read");
  assert.equal(usage(BUST).cache_read_input_tokens, 0);
  assert.equal(bust.context.uncachedInputTokens, prompt(BUST));

  const autopsy = bust.autopsy!;
  assert.equal(autopsy.status, "bust");
  assert.equal(autopsy.cause, "ttl5m");
  assert.equal(autopsy.rootCause, "Cache expired after a 7m gap (5m cache)");
  // What the previous request left in the cache: what it read plus what it wrote.
  assert.equal(autopsy.wastedTokens, usage(BUST - 1).cache_read_input_tokens + usage(BUST - 1).cache_creation_input_tokens);
  assert.equal(autopsy.wastedTokens, 117_174);
  const a = computeSessionAnalytics(store);
  assert.equal(a.bustCount, 1);
  assert.deepEqual(a.bustCauses.map((c) => c.cause), ["ttl5m"]);
});

test("demo: the raw usage of every turn agrees with the numbers vrel shows", () => {
  for (let i = 0; i < turns.length; i++) {
    const u = usage(i);
    const c = turns[i]!.context;
    assert.equal(u.cache_read_input_tokens, c.cachedTokens, `T${i + 1} cache read`);
    assert.equal(u.input_tokens + u.cache_creation_input_tokens, c.uncachedInputTokens, `T${i + 1} new input`);
    assert.equal(u.output_tokens, c.outputTokens, `T${i + 1} output`);
    const llm = turns[i]!.spans.find((s) => s.kind === "llm")!;
    assert.equal(llm.status === "error", false, `T${i + 1}: a 200 response is not a failed call`);
    assert.equal(llm.attributes.find((a) => a.key === "usage.cache_write_tokens")?.value, String(u.cache_creation_input_tokens), `T${i + 1} cache write`);
  }
});

test("demo: output includes thinking, is what the next request carries, and arrives at a believable speed", () => {
  for (let i = 0; i < turns.length; i++) {
    const c = turns[i]!.context;
    assert.ok(c.thinkingTokens < c.outputTokens, `T${i + 1}: output tokens include thinking`);
    if (i + 1 < turns.length) {
      const carried = turns[i + 1]!.contextAdded!
        .filter((b) => b.source === "thinking" || b.source === "reply" || b.source === "toolCall")
        .reduce((sum, b) => sum + b.tokens, 0);
      assert.equal(c.outputTokens, carried, `T${i + 1}: its output is the next request's thinking, reply and tool call`);
    }
    const llm = turns[i]!.spans.find((s) => s.kind === "llm")!;
    const perSecond = c.outputTokens / ((llm.durationMs - llm.ttftMs!) / 1000);
    assert.ok(perSecond > 30 && perSecond < 120, `T${i + 1}: ${Math.round(perSecond)} output tokens a second`);
    assert.ok(turns[i]!.durationMs >= llm.startMs + llm.durationMs, `T${i + 1}: the turn is at least as long as its model call`);
  }
});

test("demo: tools are Claude Code's, every call has one row, and the failed test is the failure", () => {
  const names = turns[0]!.toolSchemas.map((t) => t.name);
  assert.deepEqual(names, [
    "Agent", "AskUserQuestion", "Bash", "Edit", "ExitPlanMode", "Glob", "Grep", "NotebookEdit", "Read", "Skill",
    "ToolSearch", "WebFetch", "WebSearch", "Write",
  ]);
  assert.deepEqual(names, [...names].sort(), "built-in tools are sent sorted by name");
  for (const t of turns[0]!.toolSchemas) assert.equal(t.source, "builtin", `${t.name}: MCP tools are deferred, not sent`);
  assert.equal(turns[0]!.toolSchemas.reduce((sum, t) => sum + t.tokens, 0), 13_870);
  const first = turns[0]!.toolSchemas.map((t) => `${t.name}#${t.hash}#${t.tokens}`);
  for (const turn of turns) {
    assert.deepEqual(turn.toolSchemas.map((t) => `${t.name}#${t.hash}#${t.tokens}`), first, `T${turn.index}: the same tool list on every turn`);
    assert.equal(turn.context.toolsTokens, 13_870, `T${turn.index} tool tokens`);
    assert.equal(turn.context.mcpTokens, 0, `T${turn.index} has no MCP tool tokens`);
  }
  let toolCalls = 0;
  for (const turn of turns) {
    const calls = turn.messages.filter((m) => m.toolName);
    toolCalls += calls.length;
    for (const call of calls) {
      const spans = turn.spans.filter((s) => s.name === call.toolName);
      assert.equal(spans.length, calls.filter((m) => m.toolName === call.toolName).length, `T${turn.index} ${call.toolName}: one span per call`);
    }
    assert.equal(turn.spans.filter((s) => s.kind === "tool").length, calls.length, `T${turn.index}: every tool span is a call`);
  }
  assert.equal(turns[3]!.messages.some((m) => m.toolName), false, "turn 4 is a reply only");
  const a = computeSessionAnalytics(store);
  assert.equal(toolCalls, 8, "the agent's own calls");
  const appSpans = turns.reduce((n, t) => n + t.spans.filter((s) => s.kind !== "llm" && s.kind !== "tool").length, 0);
  assert.equal(appSpans, 8, "3 app spans under the T3 curl, 3 under the failing T5 test, 2 under the passing T6 test");
  assert.equal(a.toolCallCount, toolCalls + appSpans);
  assert.equal(a.toolCallCount, 16);
  assert.deepEqual(a.unusedToolTax.tools, [], "built-in tools are not reported as unused schemas");
  assert.deepEqual(a.findings.map((f) => f.id), ["tool-failure.Bash", "cache-bust.ttl5m", "context-item.toolResult.Read"], "no unused-tools finding");
  const failedTest = a.errorSamples.find((e) => e.toolName === "Bash");
  assert.ok(failedTest, "the failed npm test is a failure");
  assert.equal(failedTest.arg, "npm test -- checkout.spec.ts");
  assert.equal(failedTest.check, true, "and it is counted as a check");
  assert.equal(failedTest.turnNumber, 5);
  assert.equal(a.errorCount, 3);
  assert.equal(a.errorSamples.every((e) => e.turnNumber === 5), true, "all three errors are in turn 5");
});

test("demo: the window is Opus 5.5's 1M, found the way it is for a real session", () => {
  assert.equal(turns[0]!.model, "claude-opus-5-5");
  assert.equal(store.contextWindow, undefined, "nothing is typed in");
  const a = computeSessionAnalytics(store);
  assert.equal(a.contextWindow, 1_000_000);
  assert.equal(a.contextWindowSource, "model");
});
