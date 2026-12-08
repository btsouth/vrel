import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeCacheAutopsy, attachAutopsies, formatIdle, measuredCacheTtlMs, providerRetentionFloorMs, type AutopsyEvidence } from "../src/cache-diff.ts";
import { exportBundle, loadBundle } from "../src/bundle.ts";
import { BUST_CAUSE_TITLE, bustFix, bustLabel, classifyBustCause, turnNumberOffset } from "../src/insight.ts";
import { createDemoStore } from "../src/demo-data.ts";
import { estimateTurnCost, getModelPrice } from "../src/pricing.ts";
import type { BustCause, Turn } from "../src/types.ts";

function fixture(): [Turn, Turn] {
  const previous = structuredClone(createDemoStore().turns[0]!);
  // Pin the model so the expected prices below do not follow demo data changes.
  previous.model = "claude-opus-4-6";
  previous.context.cachedTokens = 8000;
  previous.context.uncachedInputTokens = 2000;
  previous.rawRequestJson = JSON.stringify({ messages: [{ role: "user", content: "Question" }] });
  // The demo turn records what it wrote to the cache; these cases are about transcripts that record no writes.
  for (const span of previous.spans) span.attributes = span.attributes.filter((a) => a.key !== "usage.cache_write_tokens");
  const current = structuredClone(previous);
  current.context.cachedTokens = 9000;
  current.context.uncachedInputTokens = 1000;
  return [previous, current];
}

test("first turn anchors the prefix, and a growing conversation preserves a measured hit", () => {
  const [previous, current] = fixture();
  current.rawRequestJson = JSON.stringify({ messages: [
    { role: "user", content: "Question" },
    { role: "assistant", content: "Answer" },
    { role: "user", content: "Follow-up" },
  ] });
  assert.equal(analyzeCacheAutopsy(undefined, previous).status, "cold");
  const result = analyzeCacheAutopsy(previous, current);
  assert.equal(result.status, "hit");
  assert.equal(result.cacheHitRatio, 0.9);
  assert.equal(result.baselineTurnId, previous.id);
  assert.equal(result.baselineTurnIndex, previous.index);
  assert.equal(result.wastedUsd, 0);
  assert.ok(result.matchedSections.includes("first 1 request messages matched"));
});

const mutations: { name: string; apply(turn: Turn): void; cause: RegExp; section: string }[] = [
  { name: "model switch", apply: (turn) => { turn.model = "claude-sonnet-4-6"; }, cause: /Model changed/, section: "model" },
  { name: "system prompt mutation", apply: (turn) => { turn.systemPromptHash = "a new system hash"; }, cause: /System prompt/, section: "system" },
  { name: "MCP tool reorder", apply: (turn) => { turn.toolSchemas.reverse(); }, cause: /schema order/, section: "tools[0]" },
  { name: "tool hash mutation", apply: (turn) => { turn.toolSchemas[0]!.hash = "changed"; }, cause: /changed hash/, section: "tools[0]" },
  { name: "tool count change", apply: (turn) => { turn.toolSchemas.pop(); }, cause: /Tool count changed/, section: "tools[11]" },
  { name: "eviction with an unchanged wire prefix", apply: () => {}, cause: /^Model, system prompt, tools, messages, reasoning settings and tool choice identical on the wire; provider served it uncached$/, section: "cache-drop" },
  { name: "thinking settings change on the wire", apply: (turn) => {
    turn.rawRequestJson = '{"thinking":{"type":"enabled","budget_tokens":4000},"messages":[{"role":"user","content":"Question"}]}';
  }, cause: /^Reasoning settings changed on the wire \(thinking\)$/, section: "thinking" },
  { name: "tool choice change on the wire", apply: (turn) => {
    turn.rawRequestJson = '{"tool_choice":{"type":"any"},"messages":[{"role":"user","content":"Question"}]}';
  }, cause: /^Tool choice changed on the wire \(tool_choice\)$/, section: "tool_choice" },
  { name: "edited request message", apply: (turn) => {
    turn.rawRequestJson = '{"messages":[{"role":"user","content":"Edited question"}]}';
  }, cause: /message prefix changed at index 0/, section: "messages[0]" },
];

for (const { name, apply, cause, section } of mutations) {
  test(`reports ${name} when otherwise reusable tokens are missing`, () => {
    const [previous, current] = fixture();
    current.context.cachedTokens = 500;
    current.context.uncachedInputTokens = 9500;
    apply(current);
    const result = analyzeCacheAutopsy(previous, current, 4000);
    assert.equal(result.status, "bust");
    assert.match(result.rootCause, cause);
    assert.equal(result.wastedTokens, 9500);
    assert.ok(result.diffs.some((line) => line.section === section), JSON.stringify(result.diffs));
    const expected = name === "model switch" ? 0.02865 : 0.04775;
    assert.ok(Math.abs(result.wastedUsd - expected) < 1e-10);
  });
}

test("several changed sections: the earliest in the provider's prefix order is the cause, and the rest are named", () => {
  const bust = (provider: Turn["provider"]) => {
    const [previous, current] = fixture();
    previous.provider = provider;
    current.provider = provider;
    current.context.cachedTokens = 500;
    current.context.uncachedInputTokens = 9500;
    current.systemPromptHash = "a new system hash";
    current.toolSchemas.reverse();
    current.rawRequestJson = '{"messages":[{"role":"user","content":"Edited question"}]}';
    return analyzeCacheAutopsy(previous, current, 4000);
  };
  // Anthropic caches tools, then system, then messages.
  const anthropic = bust("anthropic");
  assert.equal(anthropic.cause, "toolSchema");
  assert.match(anthropic.rootCause, /^MCP\/tool schema order mutated.*; also changed: system prompt, messages \(the earliest change/);
  const sections = anthropic.diffs.map((d) => d.section);
  assert.ok(sections.indexOf("tools[0]") < sections.indexOf("system"), "diffs follow the prefix order");
  assert.ok(sections.indexOf("system") < sections.indexOf("messages[0]"));
  // OpenAI and Gemini put instructions first.
  for (const provider of ["openai", "gemini"] as const) {
    const other = bust(provider);
    assert.equal(other.cause, "systemPrompt", provider);
    assert.match(other.rootCause, /^System prompt mutated mid-session; also changed: tools, messages/, provider);
  }
  // A model switch comes before every section.
  const [previous, current] = fixture();
  current.context.cachedTokens = 500;
  current.context.uncachedInputTokens = 9500;
  current.toolSchemas.reverse();
  current.model = "claude-sonnet-4-6";
  const switched = analyzeCacheAutopsy(previous, current, 4000);
  assert.equal(switched.cause, "modelSwitch");
  assert.match(switched.rootCause, /also changed: tools/);
});

test("matching tokens avoid false busts when a large prompt grows or measured cache stays flat", () => {
  const [previous, current] = fixture();
  current.context.cachedTokens = 8000;
  current.context.uncachedInputTokens = 32000;
  assert.equal(analyzeCacheAutopsy(previous, current).status, "warm");
  previous.context.cachedTokens = 0;
  current.context.cachedTokens = 0;
  assert.equal(analyzeCacheAutopsy(previous, current).status, "warm");
});

test("prices dated snapshots, separate cache writes, cached reads and long context", () => {
  assert.deepEqual(getModelPrice("claude-opus-4-5-20251101"), { input: 5, cacheRead: 0.5, cacheWrite5m: 6.25, output: 25 });
  assert.equal(estimateTurnCost("claude-sonnet-4-6", {
    uncachedInputTokens: 300_000, cachedTokens: 100_000, cacheWriteTokens: 200_000,
    cacheWrite1hTokens: 100_000, outputTokens: 1_000,
  }), 1.32);
  assert.equal(estimateTurnCost("gpt-6.2-sol", { uncachedInputTokens: 1_000_000, cachedTokens: 1_000_000, outputTokens: 1_000_000 }), 12.1);
  assert.equal(getModelPrice("models/gemini-3.1-pro-preview", 200_001)?.input, 4);
  assert.deepEqual(getModelPrice("gemini-2.5-pro", 200_001), { input: 2.5, cacheRead: 0.25, cacheWrite5m: 2.5, output: 15 });
  assert.equal(getModelPrice("gemini-2.5-pro", 200_000)?.input, 1.25);
  assert.equal(getModelPrice("claude-haiku-5-5", 100_001)?.input, 0.5);
  assert.equal(getModelPrice("claude-sonnet-4-5", 200_000)?.input, 3);
  assert.deepEqual(getModelPrice("claude-sonnet-4-5-20250929", 200_001),
    { input: 6, cacheRead: 0.6, cacheWrite5m: 7.5, output: 22.5 });
  assert.deepEqual(getModelPrice("claude-mythos-5-2"), { input: 8, cacheRead: 0.2, cacheWrite5m: 10, output: 40 });
  assert.deepEqual(getModelPrice("claude-fable-5-2"), { input: 8, cacheRead: 0.2, cacheWrite5m: 10, output: 40 });
  assert.equal(getModelPrice("claude-opus-4-6-new-variant"), undefined);
});

test("string inputs distinguish a replacement from a missing comparable prefix", () => {
  const [previous, current] = fixture();
  previous.rawRequestJson = '{"input":"first question"}';
  current.rawRequestJson = '{"input":"second question"}';
  // A replaced message whose cache still held is shown as a difference, not called a bust.
  const held = analyzeCacheAutopsy(previous, current);
  assert.equal(held.status, "hit");
  assert.equal(held.diffs[0]?.leftText, "first question");
  current.context.cachedTokens = 500;
  current.context.uncachedInputTokens = 9500;
  const edited = analyzeCacheAutopsy(previous, current);
  assert.equal(edited.status, "bust");
  assert.match(edited.rootCause, /message prefix changed at index 0/);
  assert.equal(edited.diffs[0]?.leftText, "first question");
  current.context.cachedTokens = 9000;
  current.context.uncachedInputTokens = 1000;
  current.rawRequestJson = "{}";
  const missing = analyzeCacheAutopsy(previous, current);
  assert.equal(missing.status, "hit");
  assert.ok(!missing.matchedSections.some((section) => section.includes("request messages")));
  previous.rawRequestJson = "{}";
  assert.ok(!analyzeCacheAutopsy(previous, current).matchedSections.some((section) => section.includes("request messages")));
});

test("moving an ephemeral breakpoint preserves the message prefix on cache expiry", () => {
  const [previous, current] = fixture();
  const breakpoint = { type: "ephemeral" };
  const blocks = [{ type: "text", text: "Question" }, { type: "text", text: "Details" }];
  previous.rawRequestJson = JSON.stringify({ messages: [
    { role: "user", content: [{ ...blocks[0], cache_control: breakpoint }, blocks[1]] },
  ] });
  current.rawRequestJson = JSON.stringify({ messages: [
    { role: "user", content: [blocks[0], { ...blocks[1], cache_control: breakpoint }] },
    { role: "assistant", content: "Answer" },
  ] });
  current.context.cachedTokens = 0;
  current.context.uncachedInputTokens = 10_000;
  const result = analyzeCacheAutopsy(previous, current);
  assert.equal(result.status, "bust");
  assert.equal(result.cause, "evicted");
  assert.deepEqual(result.diffs.map((line) => line.section), ["cache-drop"]);
});

const MIN = 60_000;

/** A transcript-style pair (no captured request bodies) with a measured gap and optional cache writes on `prev`. */
function timedPair(gapMs: number, writes?: { total: number; hour?: number; fiveMinute?: number }, provider: Turn["provider"] = "anthropic", model = "claude-opus-4-6"): [Turn, Turn] {
  const [previous, current] = fixture();
  for (const turn of [previous, current]) {
    turn.provider = provider;
    turn.model = model;
    turn.rawRequestJson = "";
    turn.spans = [{ id: turn.id + ":llm", name: model, service: provider, kind: "llm", status: "ok", startMs: 0, durationMs: 1_000, detail: "", attributes: [] }];
  }
  if (writes) {
    const attributes = previous.spans[0]!.attributes;
    attributes.push({ key: "usage.cache_write_tokens", value: String(writes.total) });
    if (writes.hour) attributes.push({ key: "usage.cache_write_1h_tokens", value: String(writes.hour) });
    if (writes.fiveMinute) attributes.push({ key: "usage.cache_write_5m_tokens", value: String(writes.fiveMinute) });
  }
  previous.startedAtMs = 1_000_000;
  previous.durationMs = 1_000;
  current.startedAtMs = previous.startedAtMs + previous.durationMs + gapMs;
  current.context.cachedTokens = 500;
  current.context.uncachedInputTokens = 9500;
  return [previous, current];
}

function autopsyAfter(gapMs: number, writes: Parameters<typeof timedPair>[1], evidence: AutopsyEvidence = {}, provider?: Turn["provider"], model?: string) {
  const [previous, current] = timedPair(gapMs, writes, provider, model);
  const measured = { cacheTtlMs: measuredCacheTtlMs([previous]), retentionFloorMs: providerRetentionFloorMs(current.provider, current.model) };
  return analyzeCacheAutopsy(previous, current, 0, 0, { ...measured, ...evidence });
}

test("measured TTL comes from the latest turn that wrote cache, and mixed writes expire at 5m", () => {
  const [hour] = timedPair(0, { total: 100, hour: 100 });
  const [five] = timedPair(0, { total: 100, fiveMinute: 100 });
  const [mixed] = timedPair(0, { total: 100, hour: 60, fiveMinute: 40 });
  const [mixedNoFive] = timedPair(0, { total: 100, hour: 60 });
  const [noBreakdown] = timedPair(0, { total: 100 });
  const [readOnly] = timedPair(0);
  assert.equal(measuredCacheTtlMs([hour]), 60 * MIN);
  assert.equal(measuredCacheTtlMs([five]), 5 * MIN);
  assert.equal(measuredCacheTtlMs([mixed]), 5 * MIN);
  assert.equal(measuredCacheTtlMs([mixedNoFive]), 5 * MIN, "a 1h count proves the breakdown, so the remainder was 5m");
  assert.equal(measuredCacheTtlMs([noBreakdown]), undefined);
  assert.equal(measuredCacheTtlMs([hour, readOnly]), 60 * MIN, "a read-only turn says nothing about the TTL");
  assert.equal(measuredCacheTtlMs([five, hour, readOnly]), 60 * MIN);
  assert.equal(measuredCacheTtlMs([readOnly]), undefined);
});

test("a 1h cache is only blamed on TTL once the idle gap reaches an hour", () => {
  const twenty = autopsyAfter(20 * MIN, { total: 100, hour: 100 });
  assert.equal(twenty.status, "bust");
  assert.equal(twenty.cause, "other");
  assert.equal(twenty.rootCause, "Cache dropped after a 20m gap, within the 1h cache TTL; cause not in the transcript");
  const below = autopsyAfter(60 * MIN - 1_000, { total: 100, hour: 100 });
  assert.equal(below.cause, "other");
  const exact = autopsyAfter(60 * MIN, { total: 100, hour: 100 });
  assert.equal(exact.cause, "ttl");
  assert.equal(exact.rootCause, "Cache expired after a 1h gap (1h cache)");
  const above = autopsyAfter(72 * MIN, { total: 100, hour: 100 });
  assert.equal(above.cause, "ttl");
  assert.equal(above.rootCause, "Cache expired after a 1h 12m gap (1h cache)");
  assert.deepEqual(above.diffs.map((line) => line.section), ["cache-ttl"]);
  assert.equal(above.wastedTokens, 7600, "8,000 read plus 100 written before, minus the 500 still read");
});

test("a 5m cache expires at 5 minutes, and subagent sessions say so", () => {
  const five = { total: 100, fiveMinute: 100 };
  assert.equal(autopsyAfter(5 * MIN - 1_000, five).cause, "other");
  const exact = autopsyAfter(5 * MIN, five);
  assert.equal(exact.cause, "ttl5m");
  assert.equal(exact.rootCause, "Cache expired after a 5m gap (5m cache)");
  const subagent = autopsyAfter(7 * MIN, five, { subagent: true });
  assert.equal(subagent.cause, "ttl5m");
  assert.equal(subagent.rootCause, "Cache expired after a 7m gap (5m subagent cache)");
});

test("attachAutopsies classifies an expiry from the 5m writes a transcript recorded, as the live proxy does", () => {
  const attached = (gapMs: number, writes: Parameters<typeof timedPair>[1]) => {
    const [previous, current] = timedPair(gapMs, writes);
    const turns = [previous, current];
    for (const turn of turns) turn.autopsy = undefined;
    attachAutopsies(turns);
    assert.equal(turns[0]!.autopsy?.status, "cold");
    return turns[1]!.autopsy!;
  };
  const five = { total: 100, fiveMinute: 100 };
  const expired = attached(7 * MIN, five);
  assert.equal(expired.status, "bust");
  assert.equal(expired.cause, "ttl5m");
  assert.equal(expired.rootCause, "Cache expired after a 7m gap (5m cache)");
  assert.deepEqual(expired.diffs, [{ kind: "context", section: "cache-ttl", leftText: "8,100 tokens cached", rightText: "500 read from cache" }]);
  assert.equal(expired.wastedTokens, 7600);
  assert.equal(attached(5 * MIN - 1_000, five).cause, "other", "within the 5m lifetime the expiry is not the cause");
  // No breakdown recorded: the provider floor makes it a likely expiry, worded as vrel's estimate.
  const floor = attached(7 * MIN, { total: 100 });
  assert.equal(floor.cause, "idle");
  assert.match(floor.rootCause, /likely expired after a 7m gap/);
  // A recorded 1h write outranks the 5m floor: a 20m pause is within its lifetime.
  const hour = attached(20 * MIN, { total: 100, hour: 100 });
  assert.equal(hour.cause, "other");
  assert.equal(hour.rootCause, "Cache dropped after a 20m gap, within the 1h cache TTL; cause not in the transcript");
  // A drop without a timed expiry keeps the cache-drop row.
  const [previous, current] = timedPair(MIN, five);
  attachAutopsies([previous, current]);
  assert.deepEqual(current.autopsy!.diffs.find((d) => d.kind === "context"), { kind: "context", section: "cache-drop", leftText: "8,100 tokens cached", rightText: "500 read from cache" });
});

test("providers that do not record a TTL get a likely-expired label only past their documented retention", () => {
  // GPT-5.6 and later default to a 30m cache.
  assert.equal(providerRetentionFloorMs("openai", "gpt-6.2-sol"), 30 * MIN);
  assert.equal(providerRetentionFloorMs("openai", "gpt-5.6"), 30 * MIN);
  assert.equal(providerRetentionFloorMs("openai", "gpt-5.5"), 5 * MIN);
  assert.equal(providerRetentionFloorMs("gemini", "gemini-3.1-pro"), 5 * MIN);
  assert.equal(providerRetentionFloorMs("http", "gpt-6.2-sol"), undefined);
  const short = autopsyAfter(10 * MIN, undefined, {}, "openai", "gpt-6.2-sol");
  assert.equal(short.cause, "other");
  assert.equal(short.rootCause, "Cache dropped; cause not recorded in the transcript");
  const long = autopsyAfter(31 * MIN, undefined, {}, "openai", "gpt-6.2-sol");
  assert.equal(long.cause, "idle");
  assert.equal(long.rootCause, "Provider cache likely expired after a 31m gap (vrel heuristic, TTL not recorded)");
  assert.equal(autopsyAfter(6 * MIN, undefined, {}, "openai", "gpt-4.1").cause, "idle");
  assert.equal(autopsyAfter(6 * MIN, undefined, {}, "gemini", "gemini-3.1-pro").cause, "idle");
  assert.equal(autopsyAfter(2 * MIN, undefined, {}, "gemini", "gemini-3.1-pro").cause, "other");
  // Claude transcripts without a per-TTL breakdown fall back to Anthropic's shortest TTL, worded as likely.
  assert.equal(autopsyAfter(6 * MIN, { total: 100 }).cause, "idle");
});

test("recorded evidence names the cause, and a measured TTL expiry outranks it", () => {
  const hour = { total: 100, hour: 100 };
  const cases: [AutopsyEvidence, string, RegExp][] = [
    [{ compactionRequest: true }, "compaction", /^Compaction request re-read the context/],
    [{ clientChanges: ["messagesHistoryChanged", "systemPromptChanged"] }, "systemPrompt", /^System prompt changed \(reported by the client\)/],
    [{ clientChanges: ["messagesHistoryChanged", "toolSchemasChanged"] }, "toolSchema", /^Tool schema changed/],
    [{ clientChanges: ["messagesHistoryChanged"] }, "messageEdit", /^Request message history changed/],
    [{ versionChange: ["2.1.1", "2.1.2"] }, "cliUpgrade", /^CLI version changed \(2\.1\.1 -> 2\.1\.2\)/],
    [{ effortChange: ["medium", "high"] }, "effortChange", /^Reasoning effort changed \(medium -> high\)/],
  ];
  for (const [evidence, cause, text] of cases) {
    const result = autopsyAfter(MIN, hour, evidence);
    assert.equal(result.status, "bust");
    assert.equal(result.cause, cause);
    assert.match(result.rootCause, text);
    assert.equal(classifyBustCause(result.rootCause), cause, "legacy text fallback agrees with the structured cause");
  }
  assert.equal(autopsyAfter(61 * MIN, hour, { versionChange: ["2.1.1", "2.1.2"] }).cause, "ttl");
  // The same effort re-sent, or an unknown side, is not a change: it falls through to idle or other.
  assert.equal(autopsyAfter(MIN, hour, { effortChange: ["high", "high"] }).cause, "other");
  assert.equal(autopsyAfter(MIN, hour, { effortChange: ["", "high"] }).cause, "other");
  assert.equal(autopsyAfter(6 * MIN, undefined, { effortChange: ["high", "high"] }, "openai", "gpt-4.1").cause, "idle");
  // Evidence alone is not a bust: without a cache drop the turn is healthy.
  const [previous, current] = timedPair(MIN, hour);
  current.context.cachedTokens = 9000;
  current.context.uncachedInputTokens = 1000;
  const healthy = analyzeCacheAutopsy(previous, current, 0, 0, { versionChange: ["2.1.1", "2.1.2"] });
  assert.notEqual(healthy.status, "bust");
  assert.equal(healthy.cause, undefined);
});

test("a switch from or to an unknown model is not a model switch", () => {
  for (const [from, to] of [["Unknown model", "gpt-6.2-sol"], ["gpt-6.2-sol", "Unknown model"], ["", "gpt-6.2-sol"]] as const) {
    const [previous, current] = timedPair(MIN, undefined, "openai", "gpt-6.2-sol");
    previous.model = from;
    current.model = to;
    const result = analyzeCacheAutopsy(previous, current);
    assert.equal(result.status, "bust");
    assert.notEqual(result.cause, "modelSwitch");
    assert.doesNotMatch(result.rootCause, /Model changed/);
    assert.ok(!result.diffs.some((line) => line.section === "model"));
  }
  const [previous, current] = timedPair(MIN, undefined, "openai", "gpt-6.2-sol");
  previous.model = "gpt-6.1-sol";
  assert.equal(analyzeCacheAutopsy(previous, current).cause, "modelSwitch");
});

test("the first turn after a compaction is a new prefix, not a bust", () => {
  const result = autopsyAfter(2 * MIN, { total: 100, hour: 100 }, { compactedBefore: "auto" });
  assert.equal(result.status, "cold");
  assert.equal(result.wastedTokens, 0);
  assert.equal(result.wastedUsd, 0);
  assert.equal(result.cause, undefined);
  assert.match(result.rootCause, /^Context auto compacted before this turn/);
});

test("structured causes drive labels; legacy bundles without the field fall back to text", (t) => {
  const [previous, current] = timedPair(72 * MIN, { total: 100, hour: 100 });
  current.autopsy = analyzeCacheAutopsy(previous, current, 0, 0, { cacheTtlMs: measuredCacheTtlMs([previous]) });
  assert.equal(bustLabel(current, previous), "Cache expired after a 1h 12m gap (1h cache)");
  current.autopsy = { ...current.autopsy, rootCause: "Some future wording", cause: "ttl" };
  assert.equal(classifyBustCause(current.autopsy), "ttl", "the structured field wins over text");
  assert.equal(classifyBustCause("Cache TTL expired or provider evicted the prefix"), "idle");
  assert.equal(classifyBustCause("Cache expired after 1h 12m idle (1h cache)"), "ttl");
  assert.equal(classifyBustCause("Cache expired after 7m idle (5m subagent cache)"), "ttl5m");
  assert.equal(classifyBustCause("Prefix unchanged on the wire; provider evicted the cache"), "evicted");
  assert.equal(classifyBustCause("Model, system prompt, tools, messages, reasoning settings and tool choice identical on the wire; provider served it uncached"), "evicted");
  assert.equal(classifyBustCause("Reasoning settings changed on the wire (thinking)"), "effortChange");
  assert.equal(classifyBustCause("Tool choice changed on the wire (tool_choice)"), "toolSchema");
  assert.equal(classifyBustCause("Idle 31m before this turn; provider cache likely expired"), "idle");
  assert.equal(formatIdle(45_000), "45s");
  assert.equal(formatIdle(3 * 86_400_000 + 2 * 3_600_000), "3d 2h");
  const labelled = (rootCause: string, cause?: BustCause) => {
    const turn = structuredClone(current);
    turn.autopsy = { ...current.autopsy!, rootCause, cause };
    return bustLabel(turn, previous);
  };
  assert.equal(labelled("Model changed (claude-opus-4-6 -> claude-sonnet-4-6)", "modelSwitch"), "Model switched claude-opus-4-6 -> claude-sonnet-4-6");
  assert.equal(labelled("Tool choice changed on the wire (tool_choice)", "toolSchema"), "Tool choice changed");
  assert.equal(labelled("MCP/tool schema order mutated at index 0 (mcp: a -> b)", "toolSchema"), "MCP tools reordered");
  assert.equal(labelled("Tool count changed (3 -> 2)", "toolSchema"), "Tool list changed");
  assert.equal(labelled("Tool schema 'a' (mcp) changed hash at index 0", "toolSchema"), "Tool schema changed");
  assert.equal(labelled("Idle 31m before this turn; provider cache likely expired", "idle"), "Idle 31m before this turn; provider cache likely expired");
  assert.equal(classifyBustCause("Prompt prefix changed or cache evicted (transcript only)"), "other");
  const legacy = { ...current.autopsy, rootCause: "Cache TTL expired or provider evicted the prefix" };
  delete legacy.cause;
  current.autopsy = legacy;
  assert.equal(bustLabel(current, previous), "Cache likely expired after a 1h12m gap");

  const dir = mkdtempSync(join(tmpdir(), "vrel-cause-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createDemoStore();
  store.turns[1]!.autopsy = { ...store.turns[1]!.autopsy!, status: "bust", cause: "ttl5m" };
  exportBundle(store, join(dir, "with.vrel.json"));
  assert.equal(loadBundle(join(dir, "with.vrel.json")).turns[1]!.autopsy?.cause, "ttl5m");
  delete store.turns[1]!.autopsy!.cause;
  exportBundle(store, join(dir, "without.vrel.json"));
  assert.equal(loadBundle(join(dir, "without.vrel.json")).turns[1]!.autopsy?.cause, undefined);
});

test("the agent skill's cause table names every bust cause by its exact title", () => {
  const skill = readFileSync(join(import.meta.dirname, "..", "skills", "vrel", "SKILL.md"), "utf8");
  for (const title of Object.values(BUST_CAUSE_TITLE)) assert.ok(skill.includes(`| ${title}`) || skill.includes(`, ${title} |`), `SKILL.md lacks ${title}`);
});

test("turnNumberOffset maps a tail window's turn numbers onto the whole session's", () => {
  const turn = (id: string, index: number) => ({ ...fixture()[0], id, index });
  const all = [turn("a", 1), turn("b", 2), turn("c", 3), turn("d", 4)];
  assert.equal(turnNumberOffset([turn("c", 1), turn("d", 2)], all), 2, "matched by the last turn's id");
  assert.equal(turnNumberOffset([turn("x", 1), turn("y", 3)], all), 1, "falls back to aligning the last turns");
  assert.equal(turnNumberOffset([], all), 0);
  assert.equal(turnNumberOffset([turn("c", 1)], []), 0);
});

test("a healthy turn that adds a lot is a hit, and a tool choice change gets its own fix", () => {
  const [previous, current] = fixture();
  // The previous request left 10,000 tokens in the cache; this one reads all of them and adds 30,000 new.
  current.context.cachedTokens = 10_000;
  current.context.uncachedInputTokens = 30_000;
  const grown = analyzeCacheAutopsy(previous, current);
  assert.equal(grown.status, "hit", "25% of the input came from cache, and nothing reusable was lost");
  current.context.cachedTokens = 6_000;
  assert.equal(analyzeCacheAutopsy(previous, current).status, "warm", "part of what was cached was not read");

  assert.match(bustFix({ ...grown, status: "bust", cause: "toolSchema", rootCause: "Tool choice changed (auto -> any)" }, "anthropic"), /^Keep tool choice the same/);
  assert.match(bustFix({ ...grown, status: "bust", cause: "toolSchema", rootCause: "MCP/tool schema order mutated at index 6" }, "anthropic"), /^Tools come first in the cached prompt/);
});
