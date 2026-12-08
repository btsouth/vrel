import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  buildContextReport,
  charsPerToken,
  computeContextSteps,
  continuesAfterModelChange,
  EARLIER,
  imageTokens,
  mergeContextHistory,
  mergeShares,
  type ContextStep,
  type SizeEntry,
} from "../src/context.ts";
import { exportBundle, loadBundle } from "../src/bundle.ts";
import { createDemoStore } from "../src/demo-data.ts";
import { buildInspectReport, demoSession } from "../src/inspect.ts";
import { createVrelUi } from "../src/ui/app.ts";
import { contextFix } from "../src/insight.ts";
import { requestMessageTokens } from "../src/proxy.ts";
import { loadContextHistory, loadLocalSession, type DiscoveredSession } from "../src/sessions.ts";
import { collectDoctorReport, computeSessionAnalytics, formatDoctorReport, toShareDoctorReport } from "../src/stats.ts";
import type { ContextBlock, Turn } from "../src/types.ts";

function tempHome(t: TestContext): string {
  // The temp dir is a symlink on macOS, and discovery reports canonical paths.
  const home = realpathSync(mkdtempSync(join(tmpdir(), "vrel-context-")));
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

function local(path: string, kind: DiscoveredSession["kind"], extra: Partial<DiscoveredSession> = {}): DiscoveredSession {
  const stat = statSync(path);
  return { id: "fixture", kind, label: kind + " · fixture", path, mtimeMs: stat.mtimeMs, sizeBytes: stat.size, ...extra };
}

const BASE_MS = Date.now() - 600_000;
const at = (ms: number): string => new Date(BASE_MS + ms).toISOString();

/** Characters that size to exactly `tokens` for Claude's ratio of `source`. */
function chars(tokens: number, source: SizeEntry["source"] = "toolResult"): number {
  return tokens * charsPerToken("anthropic", source);
}

function step(total: number, input: SizeEntry[] = [], extra: Partial<ContextStep> = {}): ContextStep {
  return { total, outputTokens: 0, thinkingTokens: 0, input, output: [], ...extra };
}

function sum(blocks: ContextBlock[]): number {
  return blocks.reduce((a, b) => a + b.tokens, 0);
}

function find(blocks: ContextBlock[], source: string, name?: string): ContextBlock | undefined {
  return blocks.find((b) => b.source === source && (name === undefined || b.name === name));
}

test("session start: start-up is the total minus the prompt; one block without recorded parts, scaled parts with them", () => {
  const prompt: SizeEntry = { source: "prompt", chars: chars(1_000, "prompt") };
  const [plain] = computeContextSteps([step(50_000, [prompt])], "anthropic", { sessionStart: true });
  assert.equal(plain!.chainStart, true);
  assert.equal(plain!.growth, 50_000);
  assert.equal(find(plain!.added, "startup")!.tokens, 49_000);
  assert.equal(find(plain!.added, "startup")!.measured, true, "a block that is at least 90% of its step is measured");
  assert.equal(find(plain!.added, "prompt")!.tokens, 1_000);
  assert.equal(find(plain!.added, "prompt")!.measured, false);

  // Recorded parts (Claude): system prompt and tool definitions from the shape, memory and listings from attachments.
  const startup: SizeEntry[] = [
    { source: "system", chars: chars(10_000, "system") },
    { source: "toolDefs", name: "built-in", chars: chars(20_000, "toolDefs") },
  ];
  const input: SizeEntry[] = [
    { source: "memory", name: "CLAUDE.md", chars: chars(5_000, "memory") },
    { source: "injected", name: "skill_listing", chars: chars(5_000, "injected") },
    prompt,
  ];
  // Text says 40k of start-up; usage says 44k, so every part is scaled by 1.1 and they sum to the measured number.
  const [split] = computeContextSteps([step(45_000, input, { startup })], "anthropic", { sessionStart: true });
  assert.equal(sum(split!.added), 45_000);
  assert.equal(find(split!.added, "system")!.tokens, 11_000);
  assert.equal(find(split!.added, "toolDefs", "built-in")!.tokens, 22_000);
  assert.equal(find(split!.added, "memory", "CLAUDE.md")!.tokens, 5_500);
  assert.equal(find(split!.added, "injected", "skill_listing")!.tokens, 5_500);
  assert.equal(find(split!.added, "prompt")!.tokens, 1_000);
  assert.equal(find(split!.added, "startup"), undefined);
});

test("ratio table: tool output, tool calls and prose have their own Claude ratios", () => {
  assert.equal(charsPerToken("anthropic", "toolResult"), 2.4);
  assert.equal(charsPerToken("anthropic", "toolCall"), 2.48);
  assert.equal(charsPerToken("anthropic", "reply"), 3.08);
  assert.equal(charsPerToken("anthropic", "injected"), 2.66);
});

test("fixes name what to change for each kind of item", () => {
  assert.match(contextFix("toolResult", "Read"), /offset and a limit/);
  assert.match(contextFix("toolResult", "mcp__srv__read_file"), /offset and a limit/);
  assert.match(contextFix("toolResult", "Bash"), /head or tail/);
  assert.match(contextFix("toolCall", "Bash"), /long scripts in a file/);
  assert.match(contextFix("toolCall", "Write"), /write large content to a file once/);
  assert.match(contextFix("memory", "CLAUDE.md"), /trim them/);
  assert.match(contextFix("toolDefs", "github"), /Disable MCP servers/);
});

test("growth step: the previous response is sized from its output tokens, the rest by each branch of the scaling rule", () => {
  const first = step(10_000, [], {
    outputTokens: 300, thinkingTokens: 100,
    output: [{ source: "reply", chars: 50 }, { source: "toolCall", name: "Bash", chars: 150, args: '{"command":"npm test"}' }],
  });
  const one: SizeEntry = { source: "toolResult", name: "Bash", chars: chars(1_000), args: '{"command":"npm test"}' };
  const two: SizeEntry = { source: "prompt", chars: chars(1_000, "prompt") };
  const run = (total: number, input: SizeEntry[]) => computeContextSteps([first, step(total, input)], "anthropic", { sessionStart: true })[1]!;

  // In range (f = 1.1): the single block is at least 90% of what text explains, so it is measured.
  const clean = run(10_000 + 300 + 1_100, [one]);
  assert.equal(clean.growth, 1_400);
  assert.equal(sum(clean.added), 1_400);
  assert.equal(find(clean.added, "thinking")!.tokens, 100);
  assert.equal(find(clean.added, "thinking")!.measured, true);
  assert.equal(find(clean.added, "reply")!.tokens, 50, "visible output split by characters: 50 of 200");
  assert.equal(find(clean.added, "toolCall", "Bash")!.tokens, 150);
  assert.equal(find(clean.added, "toolResult", "Bash")!.tokens, 1_100);
  assert.equal(find(clean.added, "toolResult", "Bash")!.measured, true);

  // Mixed step (f = 0.75): both scaled, neither measured.
  const mixed = run(10_000 + 300 + 1_500, [one, two]);
  assert.equal(find(mixed.added, "toolResult")!.tokens, 750);
  assert.equal(find(mixed.added, "prompt")!.tokens, 750);
  assert.equal(find(mixed.added, "toolResult")!.measured, false);

  // f > 2: scaled by 2, the rest is unattributed.
  const short = run(10_000 + 300 + 5_000, [one]);
  assert.equal(find(short.added, "toolResult")!.tokens, 2_000);
  assert.equal(find(short.added, "other")!.tokens, 3_000);
  assert.equal(find(short.added, "toolResult")!.measured, false);

  // f < 0.5: more text than growth, scaled down to fit, not measured.
  const long = run(10_000 + 300 + 200, [one]);
  assert.equal(find(long.added, "toolResult")!.tokens, 200);
  assert.equal(find(long.added, "toolResult")!.measured, false);
  assert.equal(find(long.added, "other"), undefined);

  // R = 0: nothing appended as text, the growth beyond the output is unattributed.
  const empty = run(10_000 + 300 + 700, []);
  assert.equal(find(empty.added, "other")!.tokens, 700);

  // Zero growth: nothing added.
  const flat = computeContextSteps([step(10_000), step(10_000, [one])], "anthropic", { sessionStart: true })[1]!;
  assert.equal(flat.growth, 0);
  assert.deepEqual(flat.added, []);

  // Output larger than the growth is capped at it.
  const capped = run(10_000 + 150, [one]);
  assert.equal(sum(capped.added), 150);
  assert.equal(find(capped.added, "toolResult"), undefined);
});

test("chain starts: compaction re-sends start-up plus the summary, a shrinking prompt is unattributed, a tail window is earlier", () => {
  const prompt: SizeEntry = { source: "prompt", chars: chars(500, "prompt") };
  const steps = [
    step(30_500, [prompt]),
    step(90_000, [{ source: "toolResult", name: "Read", chars: chars(59_500) }]),
    step(40_000, [{ source: "prompt", chars: chars(300, "prompt") }], { compactedBefore: true }),
    step(41_000, [{ source: "toolResult", name: "Bash", chars: chars(1_000) }]),
    step(35_000, []),
  ];
  const results = computeContextSteps(steps, "anthropic", { sessionStart: true });
  const compacted = results[2]!;
  assert.equal(compacted.chainStart, true);
  assert.equal(sum(compacted.added), 40_000);
  assert.equal(find(compacted.added, "startup")!.tokens, 30_000, "start-up re-sent at its session-start size");
  assert.equal(find(compacted.added, "prompt")!.tokens, 300);
  assert.equal(find(compacted.added, "compaction")!.tokens, 9_700);
  const shrunk = results[4]!;
  assert.equal(shrunk.chainStart, true);
  assert.equal(find(shrunk.added, "startup")!.tokens, 30_000);
  assert.equal(find(shrunk.added, "other")!.tokens, 5_000, "vrel cannot tell what was dropped, so the rest is unattributed");
  assert.equal(find(shrunk.added, "compaction"), undefined);

  const tail = computeContextSteps([step(80_000, [{ source: "toolResult", name: "Bash", chars: chars(2_000) }])], "anthropic", { sessionStart: false })[0]!;
  assert.equal(find(tail.added, "other", EARLIER)!.tokens, 78_000);
  assert.equal(find(tail.added, "startup"), undefined, "the first request of a tail window is not a session start");
});

test("images, unpriced responses and model switches", () => {
  const image = computeContextSteps([step(10_000), step(11_550, [{ source: "image", chars: 0, images: 1 }])], "anthropic", { sessionStart: true })[1]!;
  assert.equal(find(image.added, "image")!.tokens, 1_550);

  // A response without usage passes its inputs and visible output on to the next priced request.
  const carried = computeContextSteps([
    step(10_000),
    step(0, [{ source: "toolResult", name: "Grep", chars: chars(400) }], { output: [{ source: "reply", chars: 3.08 * 100 }] }),
    step(10_500, []),
  ], "anthropic", { sessionStart: true });
  assert.equal(carried[1], undefined);
  assert.equal(find(carried[2]!.added, "toolResult", "Grep")!.tokens, 400);
  assert.equal(find(carried[2]!.added, "reply")!.tokens, 100);

  // Another model counts the same history with another tokenizer: everything carried is rescaled, nothing is "other".
  const switched = computeContextSteps([
    step(100_000, [], { model: "a" }),
    step(88_000, [{ source: "toolResult", name: "Bash", chars: 2.6 * 1_000 }], { model: "b" }),
  ], "gemini", { sessionStart: true })[1]!;
  assert.equal(switched.chainStart, false);
  assert.equal(switched.growth, 1_000);
  assert.equal(find(switched.added, "toolResult")!.tokens, 1_000);
  assert.ok(Math.abs(switched.rescale! - 0.87) < 1e-9);
  // Under half the previous prompt on another model is a new conversation (a worker's first call), as the cache
  // autopsy decides too.
  const worker = computeContextSteps([
    step(100_000, [], { model: "a" }),
    step(49_000, [{ source: "toolResult", name: "Bash", chars: 2.6 * 1_000 }], { model: "b" }),
  ], "gemini", { sessionStart: true })[1]!;
  assert.equal(worker.chainStart, true);
  assert.equal(worker.rescale, undefined);
  assert.equal(continuesAfterModelChange(100_000, 49_999), false);
  assert.equal(continuesAfterModelChange(100_000, 50_000), true);
});

function turn(index: number, total: number, blocks: ContextBlock[], extra: Partial<Turn> = {}): Turn {
  return {
    id: `t${index}`, index, timestamp: new Date(BASE_MS + index * 1000).toISOString(), startedAtMs: BASE_MS + index * 1000,
    provider: "anthropic", model: "m", method: "POST", path: "/", statusCode: 200, durationMs: 0, ttftMs: 0, costUsd: 0,
    context: { systemTokens: 0, toolsTokens: 0, mcpTokens: 0, cachedTokens: total, uncachedInputTokens: 0, thinkingTokens: 0, outputTokens: 0 },
    systemPromptHash: "", systemPromptPreview: "", toolSchemas: [], messages: [], spans: [], requestHeaders: [], responseHeaders: [],
    rawRequestJson: "", rawResponseJson: "", contextAdded: blocks, growthTokens: sum(blocks), ...extra,
  };
}

test("models with conversations of their own: the lead's return grows against its own last request", () => {
  // A lead at 300k, its worker's first call at 20k (a new conversation), then the lead again at 302k.
  const steps = [
    step(300_000, [{ source: "prompt", chars: 3.8 * 1_000 }], { model: "lead" }),
    step(20_000, [{ source: "prompt", chars: 3.8 * 500 }], { model: "worker" }),
    step(302_000, [{ source: "toolResult", name: "Agent", chars: 2.6 * 2_000 }], { model: "lead" }),
  ];
  const results = computeContextSteps(steps, "anthropic", { sessionStart: true });
  assert.equal(results[1]!.chainStart, true);
  assert.equal(results[1]!.thread, 1);
  assert.equal(results[2]!.chainStart, false);
  assert.equal(results[2]!.thread, 0);
  assert.equal(results[2]!.growth, 2_000, "measured against the lead's 300k, not the worker's 20k");
  assert.equal(find(results[2]!.added, "toolResult", "Agent")!.tokens, 2_000);

  const turns = results.map((r, i) => turn(i + 1, steps[i]!.total, r!.added, {
    contextChainStart: r!.chainStart ? true : undefined, contextThread: r!.thread || undefined, model: steps[i]!.model!,
  }));
  const report = buildContextReport(turns)!;
  assert.equal(report.inputTokens, 300_000 + 20_000 + 302_000, "the totals still sum to the measured input");
  assert.equal(report.input.reduce((a, s) => a + s.tokens, 0), report.inputTokens);
  assert.equal(report.windowTokens, 302_000);
  assert.equal(report.composition.reduce((a, s) => a + s.tokens, 0), 302_000, "composition carries on in the lead's conversation");
  assert.equal(report.input.find((s) => s.source === "toolResult" && s.name === "Agent")!.tokens, 2_000);
  // A compaction recorded while the worker ran replaces the lead's conversation.
  const compacted = computeContextSteps([
    steps[0]!, { ...steps[1]!, compactedBefore: true }, steps[2]!,
  ], "anthropic", { sessionStart: true });
  assert.equal(compacted[2]!.chainStart, true);
});

test("report: input sums to the request totals, carry counts requests, heaviest skips start-up and unattributed", () => {
  const turns = [
    turn(1, 30_000, [{ source: "system", tokens: 10_000, measured: false }, { source: "toolDefs", name: "built-in", tokens: 19_000, measured: false }, { source: "prompt", tokens: 1_000, measured: false }], { contextChainStart: true }),
    turn(2, 50_000, [{ source: "toolResult", name: "Read", tokens: 20_000, measured: true, label: "src/big.ts" }]),
    turn(3, 58_000, [{ source: "toolResult", name: "Bash", tokens: 5_000, measured: true }, { source: "other", tokens: 3_000, measured: false }]),
    turn(4, 60_000, [{ source: "thinking", tokens: 2_000, measured: true }]),
  ];
  const report = buildContextReport(turns)!;
  assert.equal(report.inputTokens, 30_000 + 50_000 + 58_000 + 60_000);
  assert.equal(report.input.reduce((a, s) => a + s.tokens, 0), report.inputTokens);
  assert.equal(report.windowTokens, 60_000);
  assert.equal(report.composition.reduce((a, s) => a + s.tokens, 0), 60_000);
  const read = report.input.find((s) => s.source === "toolResult" && s.name === "Read")!;
  assert.equal(read.tokens, 20_000 * 3);
  assert.equal(report.heaviest[0]!.name, "Read");
  assert.equal(report.heaviest[0]!.requests, 3);
  assert.equal(report.heaviest[0]!.carryTokens, 60_000);
  assert.equal(report.heaviest[0]!.label, "src/big.ts");
  assert.equal(report.heaviest[0]!.inWindow, true);
  assert.ok(report.heaviest.every((item) => item.source !== "system" && item.source !== "toolDefs" && item.source !== "other"));
  assert.equal(report.unattributedTokens, 3_000 * 2);
  assert.equal(report.startup!.tokens, 29_000);
  assert.equal(report.startup!.split, true);
  assert.equal(report.startup!.freshStart, true);
  assert.equal(report.startup!.carryTokens, 29_000 * 4);

  // Only counted requests count, but blocks that entered before the window are still carried into it.
  const windowed = buildContextReport(turns, { counted: (t) => t.index >= 3 })!;
  assert.equal(windowed.inputTokens, 58_000 + 60_000);
  assert.equal(windowed.input.find((s) => s.name === "Read")!.tokens, 20_000 * 2);

  // A chain start closes everything before it; a rescale shrinks what is carried.
  const rescaled = buildContextReport([
    ...turns.slice(0, 2),
    turn(3, 45_000, [{ source: "toolResult", name: "Bash", tokens: 5_000, measured: true }], { contextRescale: 0.8 }),
  ])!;
  assert.equal(rescaled.windowTokens, 45_000);
  assert.equal(rescaled.composition.reduce((a, s) => a + s.tokens, 0), 45_000);
  assert.equal(rescaled.input.reduce((a, s) => a + s.tokens, 0), 30_000 + 50_000 + 45_000);
  assert.equal(rescaled.heaviest[0]!.carryTokens, 20_000 + 16_000);

  // A tail window: the turns before it come from a whole-file pass.
  const window = [turn(3, 58_000, [{ source: "other", name: EARLIER, tokens: 58_000, measured: false }], { contextChainStart: true }), turns[3]!];
  const tailOnly = buildContextReport(window)!;
  assert.equal(tailOnly.earlierTokens, 58_000);
  assert.equal(tailOnly.startup, undefined);
  const merged = mergeContextHistory(window, turns);
  assert.deepEqual(merged.map((t) => t.index), [1, 2, 3, 4]);
  const full = buildContextReport(merged)!;
  assert.equal(full.earlierTokens, undefined);
  assert.equal(full.heaviest[0]!.name, "Read");
});

function claudeRow(type: string, ms: number, extra: Record<string, unknown>): unknown {
  return { type, timestamp: at(ms), ...extra };
}

function claudeAssistant(id: string, ms: number, content: unknown[], usage: Record<string, unknown>): unknown {
  return { type: "assistant", timestamp: at(ms), apiBlockIndex: 0, message: { id, model: "claude-opus-5-5", usage, content } };
}

const SECRET = "sk-ant-abcdefghijklmnopqrstuvwxyz1234567890";

function claudeFixture(withShape: boolean): string {
  const tool = (name: string, description: string, extra: Record<string, unknown> = {}) => ({ name, description, input_schema: { type: "object" }, ...extra });
  const rows: unknown[] = [];
  if (withShape) {
    rows.push(claudeRow("api-request-shape", 0, {
      shapeHash: "h1",
      shape: {
        system: [{ type: "text", text: "s".repeat(26_600) }],
        tools: [
          tool("Bash", "b".repeat(20_000)),
          tool("mcp__tracker__get_issue", "m".repeat(5_000)),
          tool("WebFetch", "w".repeat(50_000), { defer_loading: true }),
        ],
      },
    }));
    rows.push(claudeRow("api-request", 0, { id: "r1", shapeHash: "h1", tail: [] }));
  }
  rows.push(
    claudeRow("attachment", 1, {
      attachment: { type: "instructions", files: [{ path: "/repo/CLAUDE.md", content: "x".repeat(6_000) }, { path: "/home/dev/.claude/CLAUDE.md", content: "y".repeat(2_000) }] },
      rendered: [{ content: "z".repeat(10_640) }], renderedRole: "user",
    }),
    claudeRow("attachment", 2, { attachment: { type: "skill_listing", content: "list" }, rendered: [{ content: "k".repeat(5_320) }], renderedRole: "system" }),
    // Attachments without a rendered form are not sent.
    claudeRow("attachment", 3, { attachment: { type: "hook_success", stdout: "q".repeat(100_000) } }),
    { type: "user", timestamp: at(4), message: { role: "user", content: "p".repeat(2_510) } },
    claudeAssistant("m1", 10, [
      { type: "thinking", thinking: "summarized" },
      { type: "tool_use", id: "c1", name: "Bash", input: { command: `API_KEY=${SECRET} ${"long-deploy-step ".repeat(8)}` } },
    ], { input_tokens: 40_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 600, output_tokens_details: { thinking_tokens: 400 } }),
    { type: "user", timestamp: at(20), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "o".repeat(24_000) }] } },
    claudeAssistant("m2", 30, [{ type: "text", text: "done" }], { input_tokens: 10, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 10_590, output_tokens: 20 }),
  );
  return jsonl(...rows);
}

test("Claude loader: start-up split from shape and attachments, deferred tools left out, output from tokens, labels redacted", (t) => {
  const path = join(tempHome(t), "claude.jsonl");
  put(path, claudeFixture(true));
  const store = loadLocalSession(local(path, "claude"), { maxTurns: 0, statsOnly: true });
  const [first, second] = store.turns;
  const a = first!.contextAdded!;
  assert.equal(first!.contextChainStart, true);
  assert.equal(sum(a), 40_000);
  // Raw: system 10k, built-in tools ~7.5k, tracker ~1.9k, memory 4k, skills 2k = 25.5k, scaled to 39k (40k minus the 1k prompt).
  assert.equal(find(a, "prompt")!.tokens, 1_000);
  const system = find(a, "system")!.tokens;
  const builtIn = find(a, "toolDefs", "built-in")!.tokens;
  const tracker = find(a, "toolDefs", "tracker")!.tokens;
  assert.ok(builtIn > 2.5 * tracker && builtIn < 5 * tracker, "tool definitions are grouped into built-in and per MCP server");
  assert.ok(builtIn < system, "the deferred tool (50k chars) is not counted as a definition");
  assert.equal(find(a, "memory", "CLAUDE.md")!.tokens + 0 > 0, true);
  const memory = a.filter((b) => b.source === "memory").reduce((n, b) => n + b.tokens, 0);
  assert.ok(Math.abs(memory / system - 0.4) < 0.01, "memory files sized from the rendered block, split by each file's length");
  assert.ok(Math.abs(find(a, "injected", "skill_listing")!.tokens / system - 0.2) < 0.01);
  assert.equal(a.some((b) => b.name === "hook_success"), false, "an attachment without a rendered form is not in the prompt");
  assert.equal(a.reduce((n, b) => n + b.tokens, 0) - find(a, "prompt")!.tokens, 39_000);

  const b = second!.contextAdded!;
  assert.equal(second!.growthTokens, 10_600);
  assert.equal(find(b, "thinking")!.tokens, 400, "thinking is sized from thinking_tokens, not the summary text");
  assert.equal(find(b, "toolCall", "Bash")!.tokens, 200);
  const result = find(b, "toolResult", "Bash")!;
  assert.equal(result.tokens, 10_000);
  assert.equal(result.measured, true);
  assert.ok(result.label && result.label.length <= 80, "labels are clipped");
  assert.ok(!result.label!.includes("sk-ant"), "labels are redacted before clipping");

  const report = computeSessionAnalytics(store).context!;
  assert.equal(report.startup!.split, true);
  assert.equal(report.heaviest[0]!.source, "toolResult");

  // Older transcripts without shape records: one combined start-up number.
  const old = join(dirname(path), "old.jsonl");
  put(old, claudeFixture(false));
  const oldFirst = loadLocalSession(local(old, "claude"), { maxTurns: 0, statsOnly: true }).turns[0]!.contextAdded!;
  assert.deepEqual(oldFirst.map((x) => x.source).sort(), ["prompt", "startup"]);
  assert.equal(find(oldFirst, "startup")!.tokens, 39_000);

  // The detailed load computes the same blocks as the stats-only load.
  const detailed = loadLocalSession(local(path, "claude"));
  assert.deepEqual(detailed.turns.map((x) => x.contextAdded), store.turns.map((x) => x.contextAdded));
});

function codexRow(type: string, ms: number, payload: Record<string, unknown>): unknown {
  return { type, timestamp: at(ms), payload };
}

test("Codex loader: one start-up number; earlier reasoning stays across a new user turn; tool output and images sized", (t) => {
  const path = join(tempHome(t), "rollout-ctx.jsonl");
  const usage = (input: number, output: number, reasoning: number) => ({ input_tokens: input, cached_input_tokens: 0, output_tokens: output, reasoning_output_tokens: reasoning });
  // The shape real rollouts show at a user boundary: a turn whose earlier responses reasoned a lot (3,000 tokens) and
  // whose last response reasoned little (50). Measured on 238 real boundaries, the next request's growth is the last
  // response's whole output plus the new text, and none of the earlier reasoning leaves (see outputDrafts).
  put(path, jsonl(
    codexRow("event_msg", 0, { type: "task_started", turn_id: "a" }),
    codexRow("turn_context", 0, { turn_id: "a", model: "gpt-6.2" }),
    codexRow("response_item", 1, { type: "message", role: "developer", content: [{ type: "input_text", text: "d".repeat(38_000) }] }),
    codexRow("response_item", 1, { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions\n" + "a".repeat(3_800) }] }),
    codexRow("response_item", 2, { type: "message", role: "user", content: [{ type: "input_text", text: "u".repeat(380) }] }),
    codexRow("response_item", 3, { type: "reasoning", summary: [] }),
    codexRow("response_item", 4, { type: "function_call", call_id: "c1", name: "exec", arguments: "e".repeat(380) }),
    codexRow("response_item", 4, { type: "function_call", call_id: "c2", name: "apply_patch", arguments: "p".repeat(380) }),
    codexRow("token_usage_record", 5, { turn_id: "a", response_id: "r1", usage: usage(20_000, 3_700, 3_000) }),
    codexRow("response_item", 6, { type: "function_call_output", call_id: "c1", output: [{ type: "input_text", text: "r".repeat(7_600) }, { type: "input_image", image_url: "data:" }] }),
    // An output that is a JSON object is sized as its JSON text: 3,800 characters, 1,000 tokens.
    codexRow("response_item", 7, { type: "function_call_output", call_id: "c2", output: { stdout: "o".repeat(3_787) } }),
    // The legacy token_count for r1 comes after the tool output that belongs to the next request.
    codexRow("event_msg", 7, { type: "token_count", info: { last_token_usage: usage(20_000, 3_700, 3_000), total_token_usage: usage(20_000, 3_700, 3_000) } }),
    // Growth 7,588: r1's output 3,700 (reasoning 3,000) + 2,000 + one image 888 + 1,000.
    codexRow("token_usage_record", 8, { turn_id: "a", response_id: "r2", usage: usage(27_588, 300, 50) }),
    codexRow("event_msg", 9, { type: "task_complete" }),
    codexRow("event_msg", 10, { type: "task_started", turn_id: "b" }),
    codexRow("response_item", 11, { type: "message", role: "user", content: [{ type: "input_text", text: "n".repeat(3_800) }] }),
    codexRow("response_item", 12, { type: "message", role: "assistant", content: [{ type: "output_text", text: "fine" }] }),
    // Growth 1,300: r2's output 300 (reasoning 50) + the new prompt 1,000.
    codexRow("token_usage_record", 13, { turn_id: "b", response_id: "r3", usage: usage(28_888, 10, 0) }),
    codexRow("event_msg", 14, { type: "task_complete" }),
  ));
  const store = loadLocalSession(local(path, "codex"), { maxTurns: 0, statsOnly: true });
  assert.equal(store.turns.length, 3);
  const [first, second, third] = store.turns;
  assert.deepEqual(first!.contextAdded!.map((b) => b.source).sort(), ["prompt", "startup"]);
  assert.equal(find(first!.contextAdded!, "prompt")!.tokens, 100);
  assert.equal(find(first!.contextAdded!, "startup")!.tokens, 19_900, "developer and AGENTS.md messages are inside the one start-up number");
  const s = second!.contextAdded!;
  assert.equal(second!.growthTokens, 7_588);
  assert.equal(find(s, "thinking")!.tokens, 3_000);
  assert.equal(find(s, "thinking")!.measured, true, "reasoning is sized from the reported reasoning tokens");
  assert.equal(find(s, "toolCall", "exec")!.tokens, 350, "the 700 visible output tokens split by characters between two calls");
  assert.equal(find(s, "toolCall", "exec")!.measured, false, "a character split of the output is an estimate");
  assert.equal(find(s, "toolResult", "exec")!.tokens, 2_000);
  assert.equal(find(s, "image", "exec")!.tokens, 888);
  assert.equal(find(s, "toolResult", "apply_patch")!.tokens, 1_000);
  const n = third!.contextAdded!;
  assert.equal(third!.contextChainStart, undefined, "the prompt kept growing across the user boundary");
  assert.equal(third!.growthTokens, 1_300);
  assert.equal(find(n, "thinking")!.tokens, 50);
  assert.equal(find(n, "reply")!.tokens, 250);
  assert.equal(find(n, "prompt")!.tokens, 1_000);
  const report = buildContextReport(store.turns)!;
  const thinking = report.composition.filter((c) => c.source === "thinking").reduce((a, c) => a + c.tokens, 0);
  assert.equal(thinking, 3_050, "the earlier turn's reasoning is still in the latest prompt");
  assert.equal(report.composition.reduce((a, c) => a + c.tokens, 0), 28_888);
});

test("Antigravity loader adds truncated bytes back; Gemini CLI tool results are sized", (t) => {
  const home = tempHome(t);
  const agy = join(home, "transcript.jsonl");
  put(agy, jsonl(
    { step_index: 0, type: "USER_INPUT", created_at: at(0), content: "hello" },
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: at(1), model: "gemini-4-neon", input_tokens: 15_000, cache_read_tokens: 0, output_tokens: 100, content: "c".repeat(260), tool_calls: [{ name: "read_file", args: { Path: "/x" } }] },
    { step_index: 2, type: "GENERIC", created_at: at(2), content: `head<truncated 25974 bytes>tail` },
    { step_index: 3, type: "PLANNER_RESPONSE", created_at: at(3), model: "gemini-4-neon", input_tokens: 100, cache_read_tokens: 25_000, output_tokens: 10, content: "done" },
  ));
  const [firstAgy, second] = loadLocalSession(local(agy, "gemini"), { maxTurns: 0, statsOnly: true }).turns;
  assert.equal(sum(firstAgy!.contextAdded!), 15_000);
  assert.ok(find(firstAgy!.contextAdded!, "prompt")!.tokens > 0, "text without a truncation marker is sized at its length");
  const read = find(second!.contextAdded!, "toolResult", "read_file")!;
  assert.equal(second!.growthTokens, 10_100);
  assert.ok(read.tokens >= 9_900 && read.measured, "the cut 26k bytes count: 10k tokens of tool output, not 4");

  const gem = join(home, "session-1.json");
  put(gem, JSON.stringify({ messages: [
    { id: "u1", type: "user", timestamp: at(0), content: "go" },
    { id: "g1", type: "gemini", timestamp: at(1), model: "gemini-2.5-pro", content: "x", tokens: { input: 5_000, cached: 0, output: 50, thoughts: 0 },
      toolCalls: [{ id: "t1", name: "run_shell_command", args: { command: "ls" }, result: "r".repeat(2_600) }] },
    { id: "g2", type: "gemini", timestamp: at(2), model: "gemini-2.5-pro", content: "y", tokens: { input: 6_050, cached: 0, output: 5, thoughts: 0 } },
  ] }));
  const [, g2] = loadLocalSession(local(gem, "gemini"), { maxTurns: 0, statsOnly: true }).turns;
  assert.ok(Math.abs(find(g2!.contextAdded!, "toolResult", "run_shell_command")!.tokens - 1_000) <= 1, "rounding lands on the largest block");
});

test("doctor: a session that began before the window is counted from the window on, without a start-up sample", (t) => {
  const home = tempHome(t);
  const nowSec = Math.floor(Date.now() / 1000);
  const old = Date.now() - 3 * 86_400_000;
  const ts = (ms: number) => new Date(ms).toISOString();
  const usage = (read: number, write: number) => ({ input_tokens: 0, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 10 });
  put(join(home, ".claude", "projects", "-p", "s.jsonl"), jsonl(
    { type: "user", timestamp: ts(old), message: { content: "start" } },
    { type: "assistant", timestamp: ts(old + 1000), message: { id: "m1", model: "claude-opus-5-5", usage: usage(0, 30_000), content: [{ type: "tool_use", id: "c1", name: "Read", input: { file_path: "/x" } }] } },
    { type: "user", timestamp: ts(old + 2000), message: { content: [{ type: "tool_result", tool_use_id: "c1", content: "r".repeat(24_000) }] } },
    { type: "assistant", timestamp: ts(old + 3000), message: { id: "m2", model: "claude-opus-5-5", usage: usage(30_000, 10_010), content: [{ type: "text", text: "a" }] } },
    { type: "user", timestamp: ts(Date.now() - 60_000), message: { content: "more" } },
    { type: "assistant", timestamp: ts(Date.now() - 50_000), message: { id: "m3", model: "claude-opus-5-5", usage: usage(40_010, 1_000), content: [{ type: "text", text: "b" }] } },
  ), nowSec);
  const report = collectDoctorReport({ home, claudeConfigDir: "", codexHome: "", days: 1 });
  assert.equal(report.turnCount, 1);
  assert.equal(report.context.inputTokens, 41_010);
  assert.equal(report.context.inputTokens, report.totalInputTokens);
  assert.deepEqual(report.context.startup, [], "the session started before the window, so it is no start-up sample");
  const read = report.context.input.find((s) => s.source === "toolResult" && s.name === "Read");
  assert.ok(read && read.tokens >= 9_900, "the Read output from before the window is still carried into it");
  const startup = report.context.input.filter((s) => s.source === "startup").reduce((a, s) => a + s.tokens, 0);
  assert.ok(startup > 29_000, "start-up is still carried by the counted request");
});

function doctorFixture(home: string): void {
  const nowSec = Math.floor(Date.now() / 1000);
  const usage = (read: number, write: number) => ({ input_tokens: 0, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 10 });
  const rows: unknown[] = [
    claudeRow("api-request-shape", 0, { shapeHash: "h", shape: { system: [{ type: "text", text: "s".repeat(13_300) }], tools: [{ name: "mcp__privateserver__fetch_secret", description: "d".repeat(26_600) }] } }),
    claudeRow("attachment", 1, { attachment: { type: "instructions", files: [{ path: "/home/dev/PRIVATE-NOTES.md", content: "n".repeat(100) }] }, rendered: [{ content: "n".repeat(13_300) }] }),
    // An attachment kind outside the share allowlist: a start-up part whose name must not reach --share.
    claudeRow("attachment", 1, { attachment: { type: "acmeSecretKind" }, rendered: [{ content: "k".repeat(2_660) }] }),
    { type: "user", timestamp: at(2), cwd: "/home/dev/secretproject", message: { content: "start" } },
    claudeAssistant("m0", 3, [{ type: "tool_use", id: "c0", name: "mcp__privateserver__fetch_secret", input: { query: "deploy-acme-prod" } }], usage(0, 25_000)),
    { type: "user", timestamp: at(4), message: { content: [{ type: "tool_result", tool_use_id: "c0", content: "o".repeat(48_000) }] } },
  ];
  let total = 25_000 + 20_010;
  rows.push(claudeAssistant("m1", 5, [{ type: "text", text: "a" }], usage(25_000, 20_010)));
  for (let i = 2; i < 40; i++) {
    rows.push({ type: "user", timestamp: at(5 + i), message: { content: "q" } });
    rows.push(claudeAssistant(`m${i}`, 6 + i, [{ type: "text", text: "a" }], usage(total, 12)));
    total += 12;
  }
  put(join(home, ".claude", "projects", "-home-dev-secretproject", "s1.jsonl"), jsonl(...rows), nowSec);
}

test("doctor: context JSON sums to the input, findings name the source, text fits 86 columns, share keeps only safe names", (t) => {
  const home = tempHome(t);
  doctorFixture(home);
  const report = collectDoctorReport({ home, claudeConfigDir: "", codexHome: "", days: 7 });
  const ctx = report.context;
  assert.equal(ctx.inputTokens, report.totalInputTokens);
  assert.ok(Math.abs(ctx.input.reduce((a, s) => a + s.tokens, 0) - ctx.inputTokens) < 1);
  assert.equal(ctx.startup[0]!.agent, "claude");
  assert.equal(ctx.startup[0]!.sessions, 1);
  assert.equal(ctx.startup[0]!.split, true);
  assert.ok(Math.abs(ctx.startup[0]!.medianTokens - (25_000 - 2)) <= 1, "the first request minus the 5-character prompt");
  assert.ok(ctx.startup[0]!.parts.some((p) => p.source === "toolDefs" && p.name === "MCP"), "MCP servers merge into one part");
  assert.ok(ctx.startup[0]!.parts.some((p) => p.source === "memory" && p.name === undefined), "memory files merge into one part");
  const item = ctx.heaviest[0]!;
  assert.equal(item.name, "mcp__privateserver__fetch_secret");
  assert.equal(item.requests, 39);
  assert.equal(item.sessionId, "s1");
  const finding = report.findings.find((f) => f.kind === "contextItem")!;
  assert.equal(finding.id, "context-item.toolResult.mcp__privateserver__fetch_secret");
  assert.match(finding.fix, /head or tail|subagent/);
  // Context items are carried, not re-sent: "re-sent" is kept for cache busts.
  assert.match(finding.title, /: 1 heavy item; carrying them was [\d.]+[kM]? tokens of input$/);
  assert.doesNotMatch(`${finding.title} ${finding.evidence} ${finding.fix}`, /re-sen/);
  const startupFinding = report.findings.find((f) => f.id === "startup-context.claude")!;
  assert.match(startupFinding.evidence, /Sizes of the parts are estimates\.$/);

  for (const share of [false, true]) {
    const text = formatDoctorReport(report, false, share, true);
    assert.match(text, /4 {2}WHERE THE CONTEXT WENT/);
    assert.match(text, /estimated from text length \(about ±15%\)/);
    for (const line of text.split("\n")) assert.ok(line.length <= 86, `line over 86 columns: ${line}`);
    const section = text.slice(text.indexOf("WHERE THE CONTEXT WENT"));
    assert.doesNotMatch(section, /\$/, "context sizes are tokens only, even with --usd");
  }
  const plain = formatDoctorReport(report, false);
  assert.match(plain, /Heaviest single items/);

  const shareText = formatDoctorReport(report, false, true);
  const shareJson = JSON.stringify(toShareDoctorReport(report));
  for (const out of [shareText, shareJson]) {
    for (const leak of ["privateserver", "fetch_secret", "PRIVATE-NOTES", "deploy-acme", "secretproject", "s1", "acmeSecretKind", "acmeSecret"]) {
      assert.ok(!out.includes(leak), `share output leaks ${leak}`);
    }
  }
  assert.match(shareText, /MCP tools/);
  const sharedContext = (toShareDoctorReport(report).context as { input: Array<{ name?: string }>; startup: Array<Record<string, unknown>> });
  assert.ok(sharedContext.input.every((s) => s.name === undefined || /^(MCP tools|other tools|built-in|MCP|[A-Za-z_]+|CLAUDE\.md|AGENTS\.md|MEMORY\.md|GEMINI\.md|CLAUDE\.local\.md|memory file)$/.test(s.name)));
  assert.ok(sharedContext.startup.every((s) => !("largest" in s)));
  const sharedParts = sharedContext.startup.flatMap((s) => s.parts as Array<{ source: string; name?: string }>);
  assert.ok(sharedParts.some((p) => p.source === "injected" && p.name === "other"), "an unknown attachment kind is shared as other");
  assert.ok(sharedParts.every((p) => p.name === undefined || /^(MCP tools|other tools|built-in|MCP|other|[a-z][a-z_]*)$/.test(p.name)));
  assert.match(report.context.startup[0]!.parts.map((p) => p.name ?? "").join(","), /acmeSecretKind/, "the full report keeps the kind");

  // The CLI emits the same object.
  const env = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", GEMINI_HOME: "", GEMINI_CLI_HOME: "", NO_COLOR: "1", FORCE_COLOR: undefined };
  const cli = join(process.cwd(), "src", "cli.ts");
  const parsed = JSON.parse(execFileSync(process.execPath, [cli, "doctor", "--json"], { encoding: "utf8", env })) as { context: { inputTokens: number } };
  assert.equal(parsed.context.inputTokens, ctx.inputTokens);
});

test("inspect demo: composition, input, heaviest and per-turn growth; bundles keep the breakdown and redact labels", (t) => {
  const store = createDemoStore();
  const report = buildInspectReport(demoSession(store), { turns: 6, full: false });
  const context = report.context as Record<string, unknown>;
  assert.equal(context.window, 1_000_000, "context.window keeps its meaning: the model's window size");
  const composition = context.composition as Array<{ tokens: number }>;
  assert.equal(composition.reduce((a, s) => a + s.tokens, 0), 142_120);
  const input = context.input as Array<{ tokens: number }>;
  assert.equal(input.reduce((a, s) => a + s.tokens, 0), context.inputTokens);
  assert.equal(context.inputTokens, (report.tokens as { input: number }).input);
  const startup = context.startup as { tokens: number; parts: Array<{ source: string; name?: string; tokens: number }> };
  // MCP tools are deferred in Claude Code, so the only tool definitions at start-up are the built-in ones.
  assert.deepEqual(startup.parts.filter((p) => p.source === "toolDefs").map((p) => [p.name, p.tokens]), [["built-in", 13_870]]);
  assert.equal(startup.tokens, startup.parts.reduce((a, p) => a + p.tokens, 0));
  for (const entry of report.turns as Array<{ growthTokens: number; added: Array<{ tokens: number }>; newTokens: number }>) {
    assert.equal(entry.added.reduce((a, b) => a + b.tokens, 0), entry.growthTokens);
  }
  const heaviest = context.heaviest as Array<{ fix: string; label?: string }>;
  assert.ok(heaviest.length >= 3 && heaviest.every((h) => h.fix.length > 0));
  assert.ok(!(report.findings as Array<{ title: string }>).some((f) => /never called/.test(f.title)), "built-in tools are never an unused-tools finding");
  assert.ok((report.findings as Array<{ title: string }>).some((f) => /^Heaviest context item: Read output 25k, carried 4 requests$/.test(f.title)), "an item a tenth of the input gets a session finding");

  const dir = tempHome(t);
  const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
  store.turns[3]!.contextAdded![3]!.label = `curl -H "Authorization: token ${secret}"`;
  const file = exportBundle(store, join(dir, "demo.vrel.json"));
  assert.ok(!readFileSync(file, "utf8").includes(secret));
  const loaded = loadBundle(file);
  assert.equal(loaded.turns[1]!.contextAdded!.length, store.turns[1]!.contextAdded!.length);
  assert.equal(loaded.turns[5]!.growthTokens, 9_520);

  const bad = JSON.parse(readFileSync(file, "utf8")) as { turns: Array<{ contextAdded?: Array<{ source: string }> }> };
  bad.turns[1]!.contextAdded![0]!.source = "nonsense";
  writeFileSync(file, JSON.stringify(bad));
  assert.throws(() => loadBundle(file), /Invalid vrel bundle/);
  for (const turn of bad.turns) delete turn.contextAdded;
  writeFileSync(file, JSON.stringify(bad));
  const older = loadBundle(file);
  assert.equal(computeSessionAnalytics(older).context, undefined, "an older bundle without blocks has no breakdown");
  const olderContext = buildInspectReport(demoSession(older), { turns: 6, full: false }).context as Record<string, unknown>;
  assert.equal(olderContext.window, 1_000_000);
  assert.equal(olderContext.composition, undefined);
});

test("loadContextHistory reads the whole file for a tail window", (t) => {
  const path = join(tempHome(t), "claude.jsonl");
  put(path, claudeFixture(true));
  const history = loadContextHistory(local(path, "claude"))!;
  assert.equal(history.length, 2);
  assert.equal(history[0]!.contextChainStart, true);
  assert.equal(loadContextHistory({ ...local(path, "claude"), kind: "vrel" }), undefined);
});

test("after a compaction each start-up part is counted once: re-attached files are not also carried over", () => {
  // True sizes: system 10k, tools 20k, memory file 10k, skill listing 5k, summary 5k, prompt 1k.
  const startup: SizeEntry[] = [
    { source: "system", chars: chars(10_000, "system") },
    { source: "toolDefs", name: "built-in", chars: chars(20_000, "toolDefs") },
  ];
  const memory: SizeEntry = { source: "memory", name: "CLAUDE.md", chars: chars(10_000, "memory") };
  const skills: SizeEntry = { source: "injected", name: "skill_listing", chars: chars(5_000, "injected") };
  const prompt: SizeEntry = { source: "prompt", chars: chars(1_000, "prompt") };
  const steps = [
    step(46_000, [memory, skills, prompt], { startup }),
    step(80_000, [{ source: "toolResult", name: "Read", chars: chars(34_000) }], { startup }),
    // Claude Code re-attaches memory files and listings after the boundary, then the summary and the next prompt.
    step(51_000, [memory, skills, { source: "compaction", chars: chars(5_000, "compaction") }, prompt], { startup, compactedBefore: true }),
  ];
  const after = computeContextSteps(steps, "anthropic", { sessionStart: true })[2]!;
  assert.equal(after.chainStart, true);
  assert.equal(sum(after.added), 51_000);
  const total = (source: string) => after.added.filter((b) => b.source === source).reduce((a, b) => a + b.tokens, 0);
  assert.equal(total("system"), 10_000);
  assert.equal(total("toolDefs"), 20_000);
  assert.equal(total("memory"), 10_000, "the memory file once, not 6.7k carried plus 10k re-attached");
  assert.equal(total("injected"), 5_000);
  assert.equal(total("compaction"), 5_000);
  assert.equal(total("prompt"), 1_000);
  assert.equal(after.added.filter((b) => b.source === "memory").length, 1);

  // A start-up kind the compaction does not attach again is not carried over either: the old history is gone.
  const hook: SizeEntry = { source: "injected", name: "hook_additional_context", chars: chars(2_000, "injected") };
  const dropped = computeContextSteps([
    step(48_000, [memory, skills, hook, prompt], { startup }),
    step(80_000, [{ source: "toolResult", name: "Read", chars: chars(32_000) }], { startup }),
    step(51_000, [memory, skills, { source: "compaction", chars: chars(5_000, "compaction") }, prompt], { startup, compactedBefore: true }),
  ], "anthropic", { sessionStart: true })[2]!;
  assert.equal(find(dropped.added, "injected", "hook_additional_context"), undefined);
  assert.equal(find(dropped.added, "compaction")!.tokens, 5_000);

  // A combined start-up block (Codex, Antigravity) is carried; a remainder that is at least 90% of the request is measured.
  const combined = computeContextSteps([
    step(2_100, [{ source: "prompt", chars: 380 }]),
    step(300_000, [{ source: "toolResult", name: "exec", chars: 3.8 * 297_800 }]),
    step(40_000, [], { compactedBefore: true }),
  ], "openai", { sessionStart: true })[2]!;
  assert.equal(find(combined.added, "startup")!.tokens, 2_000);
  assert.equal(find(combined.added, "startup")!.measured, false, "a copy is not sized by this step");
  assert.equal(find(combined.added, "compaction")!.tokens, 38_000);
  assert.equal(find(combined.added, "compaction")!.measured, true);

  // A shrinking prompt without a compaction keeps the head of the conversation: start-up memory the step does not
  // attach again is carried over, the skill listing it does attach is counted once.
  const edited = computeContextSteps([
    steps[0]!, steps[1]!,
    // The history edit dropped the Read output and everything after the first prompt; 2,000 tokens are unexplained.
    step(48_000, [skills, prompt], { startup }),
  ], "anthropic", { sessionStart: true })[2]!;
  assert.equal(edited.chainStart, true);
  assert.equal(edited.added.filter((b) => b.source === "memory").reduce((a, b) => a + b.tokens, 0), 10_000);
  assert.equal(edited.added.filter((b) => b.source === "injected").reduce((a, b) => a + b.tokens, 0), 5_000);
  assert.equal(edited.added.filter((b) => b.source === "injected").length, 1);
  assert.equal(find(edited.added, "other")!.tokens, 2_000, "what vrel cannot explain stays unattributed");
});

test("report: blocks re-attached after a compaction count as start-up only for kinds the session started with", () => {
  const turns = [
    turn(1, 30_000, [
      { source: "system", tokens: 10_000, measured: false }, { source: "memory", name: "CLAUDE.md", tokens: 19_000, measured: false },
      { source: "prompt", tokens: 1_000, measured: false },
    ], { contextChainStart: true }),
    turn(2, 40_000, [
      { source: "system", tokens: 10_000, measured: false }, { source: "memory", name: "CLAUDE.md", tokens: 19_000, measured: false },
      { source: "injected", name: "file", tokens: 8_000, measured: false }, { source: "compaction", tokens: 3_000, measured: false },
    ], { contextChainStart: true }),
    turn(3, 40_500, [{ source: "prompt", tokens: 500, measured: false }]),
  ];
  // Tool definitions of a server added later are still start-up when a chain starts, never a heaviest item.
  turns[1]!.contextAdded!.push({ source: "toolDefs", name: "newserver", tokens: 6_000, measured: false });
  turns[1]!.context.cachedTokens += 6_000;
  turns[2]!.context.cachedTokens += 6_000;
  const report = buildContextReport(turns)!;
  assert.equal(report.startup!.carryTokens, 29_000 * 3 + 6_000 * 2, "start-up parts are re-sent on every request, counted once each");
  assert.ok(report.heaviest.every((h) => h.source !== "toolDefs"));
  assert.equal(report.heaviest[0]!.name, "file", "a file re-attached by the compaction is a later item, not start-up");
  assert.equal(report.heaviest[0]!.carryTokens, 16_000);
});

test("measured: only recorded counts or a block of at least 90% of its step; character splits and capped outputs are estimates", () => {
  const prev = (output: SizeEntry[], outputTokens = 1_000, thinkingTokens = 0) =>
    step(10_000, [], { outputTokens, thinkingTokens, output });
  const next = (first: ContextStep, total: number) => computeContextSteps([first, step(total)], "anthropic", { sessionStart: true })[1]!.added;

  const single = next(prev([{ source: "toolCall", name: "Bash", chars: 500 }]), 11_000);
  assert.equal(find(single, "toolCall")!.tokens, 1_000);
  assert.equal(find(single, "toolCall")!.measured, true, "one output block is its recorded output count");

  const mostly = next(prev([{ source: "toolCall", name: "Write", chars: 950 }, { source: "reply", chars: 50 }]), 11_000);
  assert.equal(find(mostly, "toolCall")!.measured, true, "95% of the output");
  assert.equal(find(mostly, "reply")!.measured, false);
  const ninety = next(prev([{ source: "toolCall", name: "Write", chars: 900 }, { source: "reply", chars: 100 }]), 11_000);
  assert.equal(find(ninety, "toolCall")!.measured, true, "exactly 90% of the output counts");

  const split = next(prev([{ source: "toolCall", name: "Bash", chars: 600 }, { source: "reply", chars: 400 }], 1_400, 400), 11_400);
  assert.equal(find(split, "thinking")!.tokens, 400);
  assert.equal(find(split, "thinking")!.measured, true, "reasoning from the reported reasoning tokens");
  assert.equal(find(split, "toolCall")!.tokens, 600);
  assert.equal(find(split, "toolCall")!.measured, false, "60% of the output by characters is an estimate");

  const capped = next(prev([{ source: "toolCall", name: "Bash", chars: 500 }], 1_000, 0), 10_600);
  assert.equal(find(capped, "toolCall")!.tokens, 600);
  assert.equal(find(capped, "toolCall")!.measured, false, "an output cut down to the growth is no longer its recorded count");

  // Through the report and doctor's shares: a step of estimates does not become measured by summing.
  const report = buildContextReport([
    turn(1, 10_000, [{ source: "startup", tokens: 10_000, measured: true }], { contextChainStart: true }),
    turn(2, 11_400, split),
  ])!;
  assert.equal(report.input.find((x) => x.source === "toolCall")!.measured, false);
  assert.equal(report.input.find((x) => x.source === "thinking")!.measured, true);
});

test("model switch: the previous response is sized from its output and thinking tokens, not its text", () => {
  const out = computeContextSteps([
    step(100_000, [], { model: "a", outputTokens: 1_000, thinkingTokens: 400, output: [{ source: "reply", chars: 100 }, { source: "thinking", chars: 50 }] }),
    // 90,000 is the carried 100k counted by the other tokenizer; 2,000 was appended (1,000 output, 1,000 tool output).
    step(92_000, [{ source: "toolResult", name: "Bash", chars: chars(1_000) }], { model: "b" }),
  ], "anthropic", { sessionStart: true })[1]!;
  assert.equal(out.chainStart, false);
  assert.equal(out.growth, 2_000);
  assert.ok(Math.abs(out.rescale! - 0.9) < 1e-9);
  assert.equal(find(out.added, "thinking")!.tokens, 400);
  assert.equal(find(out.added, "reply")!.tokens, 600);
  assert.equal(find(out.added, "toolResult")!.tokens, 1_000);
});

test("small blocks of one kind merge only below the item size; two parallel 1.9k reads are two blocks, neither an item", () => {
  const read = (n: number): SizeEntry => ({ source: "toolResult", name: "Read", chars: chars(n), args: `{"file_path":"/f${n}"}` });
  const two = computeContextSteps([step(10_000), step(13_800, [read(1_900), read(1_900)])], "anthropic", { sessionStart: true })[1]!;
  assert.deepEqual(two.added.map((b) => [b.source, b.tokens]), [["toolResult", 1_900], ["toolResult", 1_900]]);
  const tiny = computeContextSteps([step(10_000), step(11_500, [read(500), read(500), read(500)])], "anthropic", { sessionStart: true })[1]!;
  assert.deepEqual(tiny.added.map((b) => b.tokens), [1_500], "small blocks still merge");
  assert.equal(tiny.added[0]!.measured, false, "a merge is a sum of estimates");
  const report = buildContextReport([
    turn(1, 10_000, [{ source: "startup", tokens: 10_000, measured: true }], { contextChainStart: true }),
    turn(2, 13_800, two.added),
    turn(3, 13_800, []),
  ])!;
  assert.deepEqual(report.heaviest, [], "no single 3.8k Read is listed");

  // Two halves of exactly the item size stay apart too.
  const even = computeContextSteps([step(10_000), step(12_000, [read(1_000), read(1_000)])], "anthropic", { sessionStart: true })[1]!;
  assert.deepEqual(even.added.map((b) => b.tokens), [1_000, 1_000]);
  // The rounding remainder goes to the largest block that is not a merge, so a merge never grows into an item.
  const rest = computeContextSteps([step(10_000), step(12_101, [
    { source: "toolResult", name: "Read", chars: 2.4 * 1_500.9 },
    { source: "toolResult", name: "Read", chars: 2.4 * 498.9 },
    { source: "toolResult", name: "Bash", chars: 2.4 * 100.9 },
  ])], "anthropic", { sessionStart: true })[1]!;
  assert.deepEqual(rest.added.map((b) => [b.name, b.tokens]), [["Read", 1_999], ["Bash", 102]]);
});

test("share order ties break by plain comparison, the same natively and under Node", () => {
  const shares = mergeShares([[
    { source: "toolResult", name: "b", tokens: 10, measured: false },
    { source: "toolResult", name: "B", tokens: 10, measured: false },
    { source: "toolResult", name: "a", tokens: 10, measured: false },
    { source: "prompt", tokens: 10, measured: false },
  ]]);
  assert.deepEqual(shares.map((s) => `${s.source}:${s.name ?? ""}`), ["prompt:", "toolResult:B", "toolResult:a", "toolResult:b"]);
});

test("proxy sizes messages like the loader: images at the fixed estimate, signatures and image data not as text", () => {
  const request = {
    messages: [
      { role: "user", content: [{ type: "text", text: "p".repeat(2_510) }, { type: "image", source: { type: "base64", data: "A".repeat(200_000) } }] },
      { role: "assistant", content: [
        { type: "thinking", thinking: "t".repeat(308), signature: "S".repeat(50_000) },
        { type: "redacted_thinking", data: "R".repeat(10_000) },
        { type: "tool_use", id: "c1", name: "Bash", input: { command: "x".repeat(232) } },
      ] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: "o".repeat(2_400) }] }] },
    ],
  };
  // 1,000 prompt + 1,550 image + 100 thinking + the tool call's JSON input + 1,000 output.
  const call = JSON.stringify({ command: "x".repeat(232) }).length / 2.48;
  const tokens = requestMessageTokens(request, "anthropic");
  assert.ok(Math.abs(tokens - (1_000 + imageTokens("anthropic") + 100 + call + 1_000)) < 1e-6, String(tokens));

  // Plain string content, missing content, a whole prompt as a string, and system messages left to the system section.
  const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} != ${expected}`);
  near(requestMessageTokens({ messages: [{ role: "user", content: "p".repeat(251) }, { role: "assistant", content: null }, { role: "system", content: "s".repeat(9_999) }] }, "anthropic"), 100);
  near(requestMessageTokens({ input: "q".repeat(380) }, "openai"), 100);
  // Responses API items: calls and outputs by their own text, reasoning by its summary, never its encrypted content.
  const responses = requestMessageTokens({ input: [
    { type: "function_call", call_id: "c", name: "exec", arguments: "a".repeat(380) },
    { type: "function_call_output", call_id: "c", output: "o".repeat(760) },
    { type: "reasoning", summary: [{ type: "summary_text", text: "r".repeat(38) }], encrypted_content: "E".repeat(80_000) },
    { role: "developer", content: [{ type: "input_text", text: "d".repeat(50_000) }] },
    { role: "user", content: [{ type: "input_text", text: "u".repeat(38) }, { type: "input_image", image_url: "data:" + "B".repeat(90_000) }] },
  ] }, "openai");
  near(responses, 100 + 200 + 10 + 10 + imageTokens("openai"));
  // Gemini parts: text, an inline image, a function call and its response; an object content is its JSON text.
  const gemini = requestMessageTokens({ contents: [
    { role: "user", parts: [{ text: "t".repeat(26) }, { inlineData: { mimeType: "image/png", data: "C".repeat(90_000) } }] },
    { role: "model", parts: [{ functionCall: { name: "ls", args: { p: "x".repeat(17) } } }] },
    { role: "user", parts: [{ functionResponse: { name: "ls", response: { out: "y".repeat(15) } } }] },
    { role: "tool", content: { text: "z".repeat(52) } },
  ] }, "gemini");
  const json = (v: unknown) => JSON.stringify(v).length / 2.6;
  near(gemini, 10 + imageTokens("gemini") + json({ p: "x".repeat(17) }) + json({ out: "y".repeat(15) }) + 20);
});

test("Claude loader: a tool definition loaded on demand is sized from the shape as tool definitions", (t) => {
  const path = join(tempHome(t), "toolsearch.jsonl");
  put(path, jsonl(
    claudeRow("api-request-shape", 0, { shapeHash: "h", shape: { system: [{ type: "text", text: "s".repeat(2_660) }], tools: [
      { name: "ToolSearch", description: "find tools", input_schema: { type: "object" } },
      // Deferred: not in the start-up definitions, but its definition is recorded. JSON length 26,600 = 10k tokens.
      { name: "mcp__tracker__search", description: "d".repeat(26_600 - 102), input_schema: { type: "object" }, defer_loading: true },
    ] } }),
    { type: "user", timestamp: at(1), message: { role: "user", content: "find it" } },
    claudeAssistant("m1", 2, [{ type: "tool_use", id: "c1", name: "ToolSearch", input: { query: "tracker" } }], { input_tokens: 5_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 50 }),
    { type: "user", timestamp: at(3), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: [{ type: "tool_reference", tool_name: "mcp__tracker__search" }] }] } },
    claudeAssistant("m2", 4, [{ type: "text", text: "ok" }], { input_tokens: 10, cache_read_input_tokens: 5_000, cache_creation_input_tokens: 10_040, output_tokens: 5 }),
  ));
  const def = JSON.stringify({ name: "mcp__tracker__search", description: "d".repeat(26_600 - 102), input_schema: { type: "object" }, defer_loading: true }).length;
  assert.equal(def, 26_600);
  const second = loadLocalSession(local(path, "claude"), { maxTurns: 0, statsOnly: true }).turns[1]!;
  assert.equal(second.growthTokens, 10_050);
  const loaded = find(second.contextAdded!, "toolDefs", "tracker")!;
  assert.equal(loaded.tokens, 10_000);
  assert.equal(loaded.measured, true);
  assert.equal(find(second.contextAdded!, "other"), undefined);
});

test("Claude loader: parallel tool results between rows of one message, and duplicate streamed rows sized once", (t) => {
  const path = join(tempHome(t), "parallel.jsonl");
  const row = (id: string, ms: number, index: number, content: unknown[], usage: Record<string, unknown>) =>
    ({ type: "assistant", timestamp: at(ms), apiBlockIndex: index, message: { id, model: "claude-opus-5-5", usage, content } });
  const u1 = { input_tokens: 20_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 300 };
  put(path, jsonl(
    { type: "user", timestamp: at(0), message: { role: "user", content: "go" } },
    // One response written as rows; the same text block is written twice.
    row("m1", 1, 0, [{ type: "text", text: "r".repeat(616) }], u1),
    row("m1", 1, 0, [{ type: "text", text: "r".repeat(616) }], u1),
    row("m1", 2, 1, [{ type: "tool_use", id: "c1", name: "Read", input: { file_path: "/a" } }], u1),
    // The first result lands before the message's next row.
    { type: "user", timestamp: at(3), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "a".repeat(7_200) }] } },
    row("m1", 4, 2, [{ type: "tool_use", id: "c2", name: "Grep", input: { pattern: "x" } }], u1),
    { type: "user", timestamp: at(5), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c2", content: "g".repeat(4_800) }] } },
    // Growth 5,300: m1's 300 output tokens + Read 3,000 + Grep 2,000.
    row("m2", 6, 0, [{ type: "text", text: "done" }], { input_tokens: 10, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 5_290, output_tokens: 5 }),
  ));
  const turns = loadLocalSession(local(path, "claude"), { maxTurns: 0, statsOnly: true }).turns;
  assert.equal(turns.length, 2, "one response, however many rows");
  const b = turns[1]!.contextAdded!;
  assert.equal(turns[1]!.growthTokens, 5_300);
  // Whole tokens: the rounding remainder (2) lands on the largest block.
  assert.ok(Math.abs(find(b, "toolResult", "Read")!.tokens - 3_000) <= 2);
  assert.equal(find(b, "toolResult", "Grep")!.tokens, 2_000);
  const reply = find(b, "reply")!.tokens;
  const calls = b.filter((x) => x.source === "toolCall").reduce((a, x) => a + x.tokens, 0);
  assert.equal(reply + calls + find(b, "toolResult", "Read")!.tokens + 2_000, 5_300);
  // Reply 616 characters against 18 + 15 of call arguments: sized once it is 300 * 616 / 649 = 284 tokens; counted
  // twice it would be 300 * 1232 / 1265 = 292.
  assert.equal(reply, 284);
});

test("doctor start-up: subagents (Claude and Codex) and resumed sessions are left out; part medians use split sessions only", (t) => {
  const home = tempHome(t);
  const nowSec = Math.floor(Date.now() / 1000);
  const claudeUsage = (write: number) => ({ input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: write, output_tokens: 10 });
  const shape = claudeRow("api-request-shape", 0, { shapeHash: "h", shape: { system: [{ type: "text", text: "s".repeat(26_600) }], tools: [] } });
  const prompt = { type: "user", timestamp: at(1), message: { role: "user", content: "p".repeat(2_510) } };
  // Split: system 10k + prompt 1k = 11k. Not split: one 31k number.
  put(join(home, ".claude", "projects", "-p", "split.jsonl"), jsonl(shape, prompt, claudeAssistant("m1", 2, [{ type: "text", text: "a" }], claudeUsage(11_000))), nowSec);
  put(join(home, ".claude", "projects", "-p", "plain.jsonl"), jsonl(prompt, claudeAssistant("m1", 2, [{ type: "text", text: "a" }], claudeUsage(31_000))), nowSec);
  // A resumed session: its first request already carries a tool result.
  put(join(home, ".claude", "projects", "-p", "resumed.jsonl"), jsonl(
    { type: "user", timestamp: at(1), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "old", content: "r".repeat(2_400) }] } },
    claudeAssistant("m1", 2, [{ type: "text", text: "a" }], claudeUsage(90_000)),
  ), nowSec);
  put(join(home, ".claude", "projects", "-p", "split", "subagents", "agent-1.jsonl"), jsonl(prompt, claudeAssistant("m1", 2, [{ type: "text", text: "a" }], claudeUsage(70_000))), nowSec);
  const rollout = (source: unknown, total: number) => jsonl(
    codexRow("session_meta", 0, { id: "x", cwd: "/w", source }),
    codexRow("event_msg", 0, { type: "task_started", turn_id: "a" }),
    codexRow("response_item", 1, { type: "message", role: "user", content: [{ type: "input_text", text: "u".repeat(380) }] }),
    codexRow("token_usage_record", 2, { turn_id: "a", response_id: "r1", usage: { input_tokens: total, cached_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0 } }),
  );
  put(join(home, ".codex", "sessions", "2026", "12", "01", "rollout-main.jsonl"), rollout("cli", 30_000), nowSec);
  put(join(home, ".codex", "sessions", "2026", "12", "01", "rollout-sub.jsonl"), rollout({ subagent: { thread_spawn: { parent_thread_id: "p1", depth: 1 } } }, 90_000), nowSec);

  const report = collectDoctorReport({ home, claudeConfigDir: "", codexHome: "", days: 7 });
  const claude = report.context.startup.find((s) => s.agent === "claude")!;
  assert.equal(claude.sessions, 2, "the subagent and the resumed session are not start-up samples");
  assert.equal(claude.medianTokens, 20_000, "median of 10k and 30k");
  assert.equal(claude.parts.find((p) => p.source === "system")!.tokens, 10_000, "a part's median comes from split sessions only, not halved by a zero");
  const codex = report.context.startup.find((s) => s.agent === "codex")!;
  assert.equal(codex.sessions, 1, "a Codex subagent rollout is not a start-up sample");
  assert.equal(codex.medianTokens, 29_900);
  assert.deepEqual(codex.parts.map((p) => [p.source, p.tokens]), [["startup", 29_900]], "an agent without recorded parts keeps its one combined part");
  const codexFinding = report.findings.find((f) => f.id === "startup-context.codex")!;
  assert.match(codexFinding.evidence, /the transcript does not record its parts/);
  assert.doesNotMatch(codexFinding.evidence, /Sizes of the parts/, "no parts, so no sizes of parts to call estimates");
});

/** A transcript over the 24 MiB read window: `steps` requests, each after a large tool output. */
function largeTranscript(agent: "codex" | "antigravity" | "gemini-cli", steps: number): string {
  const blob = "o".repeat(130 * 1024);
  const rows: unknown[] = [];
  if (agent === "codex") {
    rows.push({ timestamp: at(0), type: "session_meta", payload: { cwd: "/work/app" } });
    rows.push({ timestamp: at(0), type: "event_msg", payload: { type: "task_started", turn_id: "t1" } });
    rows.push({ timestamp: at(1), type: "turn_context", payload: { turn_id: "t1", model: "gpt-5.4" } });
    rows.push({ timestamp: at(2), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Read the logs" }] } });
  } else if (agent === "gemini-cli") {
    rows.push({ sessionId: "66666666-ffff", projectHash: "a".repeat(64), startTime: at(0), lastUpdated: at(0), kind: "main" });
    rows.push({ id: "u0", timestamp: at(0), type: "user", content: [{ text: "Read the logs" }] });
  } else {
    rows.push({ type: "USER_INPUT", created_at: at(0), content: "Read the logs" });
  }
  let total = 0;
  for (let i = 0; i < steps; i++) {
    const input = 10_000 + i * 400;
    const cached = i === 0 ? 0 : input - 400;
    total += input;
    if (agent === "codex") {
      rows.push({ timestamp: at(10 + i * 10), type: "response_item", payload: { type: "function_call", call_id: `c${i}`, name: "exec_command", arguments: '{"cmd":"cat log"}' } });
      rows.push({ timestamp: at(11 + i * 10), type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: 20 }, total_token_usage: { total_tokens: total } } } });
      rows.push({ timestamp: at(12 + i * 10), type: "response_item", payload: { type: "function_call_output", call_id: `c${i}`, output: blob } });
    } else if (agent === "gemini-cli") {
      const msg = { id: `g${i}`, timestamp: at(10 + i * 10), type: "gemini", content: "", model: "gemini-3-pro-preview", tokens: { input, cached, output: 20, thoughts: 0, tool: 0, total: input + 20 } };
      const call = { id: `c${i}`, name: "run_shell_command", args: { command: "cat log" }, status: "scheduled", timestamp: at(10 + i * 10) };
      rows.push(msg, { ...msg, toolCalls: [call] }, { ...msg, toolCalls: [{ ...call, status: "success", timestamp: at(12 + i * 10) }] });
      rows.push({ id: `r${i}`, timestamp: at(12 + i * 10), type: "user", content: [{ functionResponse: { id: `c${i}`, name: "run_shell_command", response: { output: blob } } }] });
    } else {
      // No step_index: ids fall back to the record's byte offset.
      rows.push({ type: "PLANNER_RESPONSE", created_at: at(10 + i * 10), model: "gemini-4-neon", input_tokens: input - cached, cache_read_tokens: cached, output_tokens: 20, tool_calls: [{ name: "run_command", args: { CommandLine: "cat log" } }] });
      rows.push({ type: "GENERIC", created_at: at(12 + i * 10), content: blob });
    }
  }
  return jsonl(...rows);
}

test("Codex, Antigravity and Gemini CLI turn ids are the same in a tail window and a whole-file pass, so the TUI merges whole-session context", (t) => {
  for (const agent of ["codex", "antigravity", "gemini-cli"] as const) {
    const path = join(tempHome(t), agent === "codex" ? "rollout-large.jsonl" : agent === "gemini-cli" ? "session-large.jsonl" : "transcript.jsonl");
    put(path, largeTranscript(agent, 200));
    const session = local(path, agent === "codex" ? "codex" : "gemini");
    const window = loadLocalSession(session);
    assert.equal(window.olderBytesSkipped, true, agent);
    const full = loadContextHistory(session)!;
    assert.equal(full.length, 200, agent);
    const byId = new Map(full.map((turn) => [turn.id, turn]));
    // Every window turn after the first (which may start inside a step) is the same request in both reads.
    for (const turn of window.turns.slice(1)) {
      const same = byId.get(turn.id);
      assert.ok(same, `${agent} ${turn.id}`);
      assert.equal(same.context.cachedTokens, turn.context.cachedTokens);
      assert.equal(same.timestamp, turn.timestamp);
    }
    assert.match(window.turns[1]!.id, agent === "codex" ? /^codex@\d+$/ : agent === "gemini-cli" ? /^g\d+$/ : /^step@\d+$/);

    const whole = computeSessionAnalytics(loadLocalSession(session, { maxTurns: 0, statsOnly: true }));
    const ui = createVrelUi({ store: window, initialTab: "audit", contextHistory: () => full });
    const merged = ui.getAnalytics().context!;
    assert.equal(Math.round(merged.inputTokens), Math.round(whole.context!.inputTokens), agent);
    assert.equal(merged.earlierTokens ?? 0, 0, `${agent}: nothing left as an earlier block`);
    const unmerged = createVrelUi({ store: window, initialTab: "audit", contextHistory: () => undefined }).getAnalytics().context!;
    assert.ok(Math.round(unmerged.inputTokens) < Math.round(whole.context!.inputTokens), `${agent}: without the pass the window covers less`);
  }
});

test("doctor names Antigravity and Gemini CLI start-ups apart, by where each transcript was found", (t) => {
  const home = tempHome(t);
  const now = Date.now() / 1000;
  for (const [i, id] of ["a1", "a2"].entries()) {
    put(join(home, ".gemini", "antigravity", "brain", id, ".system_generated", "logs", "transcript.jsonl"), jsonl(
      { step_index: 0, type: "SYSTEM_MESSAGE", created_at: at(0), content: "s".repeat(8_000) },
      { step_index: 1, type: "USER_INPUT", created_at: at(10), content: "go" },
      { step_index: 2, type: "PLANNER_RESPONSE", created_at: at(20), model: "gemini-4-neon", input_tokens: 4_000, cache_read_tokens: 0, output_tokens: 10 },
    ), now - 60 - i);
  }
  put(join(home, ".gemini", "tmp", "proj", "chats", "session-1.json"), JSON.stringify({ messages: [
    { type: "user", content: "go", timestamp: at(0) },
    { type: "gemini", id: "g1", model: "gemini-2.5-pro", content: "ok", timestamp: at(1_000), tokens: { input: 3_000, cached: 0, output: 10 } },
  ] }), now - 90);
  const report = collectDoctorReport({ home, claudeConfigDir: "", codexHome: "", geminiHome: "", days: 1 });
  const agents = report.context.startup.map((s) => s.agent);
  assert.ok(agents.includes("antigravity"), JSON.stringify(agents));
  assert.ok(agents.includes("gemini"), JSON.stringify(agents));
  const text = formatDoctorReport(report, false);
  assert.match(text, /Antigravity\s/);
  assert.match(text, /Gemini CLI\s/);
  assert.doesNotMatch(text, /neon ·/i);
});

test("Gemini CLI JSONL: a tool result sent back as a user message is sized once, as the tool's output", (t) => {
  const home = tempHome(t);
  const path = join(home, ".gemini", "tmp", "proj", "chats", "session-2026-12-06T20-00-55555555.jsonl");
  const result = [{ functionResponse: { id: "c1", name: "read_file", response: { output: "r".repeat(2_600) } } }];
  const call = { id: "c1", name: "read_file", args: { file_path: "/home/user/project/a.ts" }, status: "scheduled", timestamp: at(1) };
  const g1 = { id: "g1", timestamp: at(1), type: "gemini", content: "", model: "gemini-3-pro-preview", tokens: { input: 5_000, cached: 0, output: 50, thoughts: 0, tool: 0, total: 5_050 } };
  put(path, jsonl(
    { sessionId: "55555555-eeee", projectHash: "a".repeat(64), startTime: at(0), lastUpdated: at(0), kind: "main" },
    { id: "u1", timestamp: at(0), type: "user", content: [{ text: "go" }] },
    g1,
    { ...g1, toolCalls: [call] },
    { ...g1, toolCalls: [{ ...call, status: "success", timestamp: at(2), result }] },
    { id: "u2", timestamp: at(2), type: "user", content: result },
    { id: "g2", timestamp: at(3), type: "gemini", content: "y", model: "gemini-3-pro-preview", tokens: { input: 6_050, cached: 5_000, output: 5, thoughts: 0, tool: 0, total: 6_055 } },
  ));
  const [, g2] = loadLocalSession(local(path, "gemini"), { maxTurns: 0, statsOnly: true }).turns;
  assert.equal(g2!.growthTokens, 1_050);
  const read = find(g2!.contextAdded!, "toolResult", "read_file")!;
  assert.ok(read.tokens >= 1_000 - 1, "the tool output is attributed to read_file");
  assert.equal(find(g2!.contextAdded!, "prompt"), undefined, "and never again as a prompt");
});
