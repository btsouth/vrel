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
  // Glob and Grep are absent by default on macOS and Linux, where the agent searches through Bash.
  assert.deepEqual(names, [
    "Agent", "AskUserQuestion", "Bash", "Edit", "ExitPlanMode", "NotebookEdit", "Read", "Skill", "ToolSearch", "WebFetch",
    "WebSearch", "Write",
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

  // Every span besides the model call is a call the agent made, in the order it made them.
  let toolCalls = 0;
  for (const turn of turns) {
    const calls = turn.messages.filter((m) => m.toolName);
    const spans = turn.spans.filter((s) => s.kind !== "llm");
    toolCalls += calls.length;
    assert.deepEqual(spans.map((s) => s.kind), calls.map(() => "tool"), `T${turn.index}: every non-LLM span is a tool call`);
    assert.deepEqual(spans.map((s) => s.name), calls.map((m) => m.toolName), `T${turn.index}: one span per call, in order`);
    for (const [i, span] of spans.entries()) {
      const path = span.attributes.find((a) => a.key === "path")?.value;
      if (path !== undefined) assert.equal(path, (JSON.parse(calls[i]!.toolArgs!) as { file_path: string }).file_path, `T${turn.index} ${span.name} path`);
    }
  }
  assert.deepEqual(turns.map((t) => t.messages.filter((m) => m.toolName).map((m) => m.toolName)), [
    ["Bash", "Read"], ["Read", "Read", "Read"], ["Bash", "Read", "Read"], [], ["Edit", "Bash", "Bash"], ["Edit", "Bash"],
  ], "calls per turn; turn 4 is a reply only");
  const a = computeSessionAnalytics(store);
  assert.equal(toolCalls, 13, "the agent's own calls");
  assert.equal(a.toolCallCount, toolCalls, "the call count is the agent's own calls, nothing else");
  assert.deepEqual(a.unusedToolTax.tools, [], "built-in tools are not reported as unused schemas");
  assert.deepEqual(a.findings.map((f) => f.id), ["tool-failure.Bash", "cache-bust.ttl5m", "context-item.toolResult.Read"], "no unused-tools finding");
  assert.equal(a.findings[0]!.title, "1 tool error (in Bash)");
  assert.equal(a.errorCount, 1);
  assert.equal(a.checkErrorCount, 1, "the one failure is a check");
  assert.equal(a.errorSamples.length, 1);
  const failedTest = a.errorSamples[0]!;
  assert.equal(failedTest.toolName, "Bash");
  assert.equal(failedTest.arg, "npm test -- checkout.spec.ts");
  assert.equal(failedTest.check, true, "and it is counted as a check");
  assert.equal(failedTest.turnNumber, 5);
});

test("demo: tool results stay within what Claude Code keeps inline, and raw requests count their messages", () => {
  for (const turn of turns) {
    for (const block of turn.contextAdded!) {
      if (block.source !== "toolResult") continue;
      // Claude Code keeps roughly 30,000 characters of Bash output inline, or 10,000 of a command that failed, and
      // Read refuses a file above 25,000 tokens.
      const failed = block.label === "npm test -- checkout.spec.ts" && turn.index === 6;
      if (block.name === "Bash") assert.ok(block.tokens <= (failed ? 2_500 : 7_500), `T${turn.index} Bash ${block.label}: ${block.tokens}`);
      if (block.name === "Read") assert.ok(block.tokens <= 25_000, `T${turn.index} Read ${block.label}: ${block.tokens}`);
    }
  }
  const results = turns.flatMap((t) => t.contextAdded!.filter((b) => b.source === "toolResult").map((b) => `${b.name} ${b.label ?? ""} ${b.tokens}`.trim()));
  assert.ok(results.includes("Read src/billing/rollup.ts 24600"), "the heaviest Read is just under the limit");
  assert.ok(results.some((r) => r.startsWith("Bash curl ")), "the curl output is in the prompt");
  assert.ok(results.includes("Bash npm test -- checkout.spec.ts 2400"), "the failed test's output is the one held to the failure limit");

  // Turn n's request carries the first prompt and two messages for every earlier turn: 1, 3, 5, 7, 9, 11.
  const counts = turns.map((t) => {
    const comment = /\/\* (\d+) messages?, ([\d,]+) input tokens \*\//.exec(t.rawRequestJson);
    if (comment) {
      assert.equal(Number(comment[2]!.replace(/,/g, "")), prompt(t.index - 1), `T${t.index}: the comment's input tokens are the prompt total`);
      return Number(comment[1]);
    }
    // The first request lists its messages (its tools are a comment, so it is not JSON as a whole).
    const messages = t.rawRequestJson.slice(t.rawRequestJson.indexOf('"messages"'));
    return messages.match(/"role":/g)?.length ?? 0;
  });
  assert.deepEqual(counts, [1, 3, 5, 7, 9, 11]);
  assert.equal(turns[0]!.messages[0]!.content, "PR #482 made `/api/v2/checkout` slow. The handler is in `src/checkout.ts`. Find out why.");
});

test("demo: the window is Opus 5.5's 1M, found the way it is for a real session", () => {
  assert.equal(turns[0]!.model, "claude-opus-5-5");
  assert.equal(store.contextWindow, undefined, "nothing is typed in");
  const a = computeSessionAnalytics(store);
  assert.equal(a.contextWindow, 1_000_000);
  assert.equal(a.contextWindowSource, "model");
});
