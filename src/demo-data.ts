import { attachAutopsies } from "./cache-diff.ts";
import { turnWithContext } from "./context.ts";
import { estimateTurnCost } from "./pricing.ts";
import type { ContextBlock, LogEntry, ToolSchemaSummary, Turn, VrelStore } from "./types.ts";

/**
 * What each demo request added to the prompt. Synthetic, and consistent with the demo's other numbers: start-up is
 * the 14.2k system prompt (prompt, CLAUDE.md and skills) and 13.87k of built-in tool definitions, and every later
 * turn's blocks sum to the growth of its prompt total.
 *
 * The session is a default Claude Code one on API-key billing, and test/demo.test.ts holds it to how Claude Code and
 * Anthropic's cache behave (https://code.claude.com/docs/en/prompt-caching):
 * - MCP tools are deferred (tool search is on by default), so the request carries the built-in tools only, sorted by
 *   name, and the same list on every turn;
 * - a request reads from cache exactly the previous request's prompt and sends only what the turn added as new input;
 * - cache writes use the 5-minute lifetime, the default with an API key. Turn 5 starts 7m 12s after turn 4 ended, so
 *   the entry had expired: it reads nothing and the whole previous prompt is sent again;
 * - a turn's output tokens are its thinking, reply and tool calls, which are the blocks the next request adds;
 * - a Bash result stays under what Claude Code keeps inline (roughly 30,000 characters, or 10,000 for a command that
 *   failed), and a Read under its 25,000 token limit;
 * - every tool span is a call the agent made, so the counts are the agent's own calls and failures.
 */
const DEMO_CONTEXT: ContextBlock[][] = [
  [
    { source: "system", tokens: 7_400, measured: false },
    { source: "memory", name: "CLAUDE.md", tokens: 4_100, measured: false },
    { source: "injected", name: "skill_listing", tokens: 2_700, measured: false },
    { source: "toolDefs", name: "built-in", tokens: 13_870, measured: false },
    { source: "injected", name: "agent_listing_delta", tokens: 1_200, measured: false },
    { source: "injected", name: "environment", tokens: 1_030, measured: false },
    { source: "injected", name: "deferred_tools_delta", tokens: 870, measured: false },
    { source: "prompt", tokens: 30, measured: false },
  ],
  [
    { source: "thinking", tokens: 1_180, measured: true },
    { source: "reply", tokens: 60, measured: true },
    { source: "toolCall", name: "Bash", tokens: 50, measured: true },
    { source: "toolCall", name: "Read", tokens: 50, measured: true },
    { source: "toolResult", name: "Bash", tokens: 6_240, measured: true, label: "gh pr diff 482" },
    { source: "toolResult", name: "Read", tokens: 12_430, measured: true, label: "src/checkout.ts" },
  ],
  [
    { source: "thinking", tokens: 1_620, measured: true },
    { source: "reply", tokens: 120, measured: true },
    { source: "toolCall", name: "Read", tokens: 150, measured: true },
    { source: "toolResult", name: "Read", tokens: 24_600, measured: true, label: "src/billing/rollup.ts" },
    { source: "toolResult", name: "Read", tokens: 5_000, measured: true, label: "src/db/tx.ts" },
    { source: "toolResult", name: "Read", tokens: 520, measured: true, label: "migrations/048.sql" },
  ],
  [
    { source: "thinking", tokens: 1_700, measured: true },
    { source: "reply", tokens: 90, measured: true },
    { source: "toolCall", name: "Bash", tokens: 90, measured: true },
    { source: "toolCall", name: "Read", tokens: 80, measured: true },
    { source: "toolResult", name: "Bash", tokens: 6_400, measured: true, label: "curl -s -X POST http://127.0.0.1:8080/api/v2/checkout … && tail -n 200 logs/api.log" },
    { source: "toolResult", name: "Read", tokens: 15_800, measured: true, label: "test/checkout.spec.ts" },
    { source: "toolResult", name: "Read", tokens: 9_800, measured: true, label: "src/db/locks.ts" },
  ],
  [
    { source: "thinking", tokens: 2_000, measured: true },
    { source: "reply", tokens: 320, measured: true },
    { source: "prompt", tokens: 40, measured: false },
    { source: "injected", name: "file", tokens: 9_000, measured: false, label: "docs/migrations.md" },
    { source: "injected", name: "edited_text_file", tokens: 4_060, measured: false, label: "src/billing/rollup.ts (changed outside the agent)" },
  ],
  [
    { source: "thinking", tokens: 2_410, measured: true },
    { source: "reply", tokens: 420, measured: true },
    { source: "toolCall", name: "Edit", tokens: 50, measured: true },
    { source: "toolResult", name: "Edit", tokens: 40, measured: false },
    { source: "toolCall", name: "Bash", tokens: 40, measured: true },
    { source: "toolResult", name: "Bash", tokens: 4_160, measured: true, label: "npm run db:migrate" },
    { source: "toolResult", name: "Bash", tokens: 2_400, measured: true, label: "npm test -- checkout.spec.ts" },
  ],
];

// Claude Code's built-in tools, in the order a captured request lists them (sorted by name; Claude Code 2.1.337).
// MCP tools are deferred, so their definitions are not part of the prompt. Glob and Grep are absent by default on
// macOS and Linux, where the agent searches through Bash.
const BASE_TOOLS: ToolSchemaSummary[] = [
  { name: "Agent", source: "builtin", hash: "a19c04", tokens: 3100, preview: "{ description: string, prompt: string, subagent_type?: string }" },
  { name: "AskUserQuestion", source: "builtin", hash: "a72e5b", tokens: 1120, preview: "{ questions: Question[] }" },
  { name: "Bash", source: "builtin", hash: "c910a2", tokens: 3550, preview: "{ command: string, timeout?: number, description?: string }" },
  { name: "Edit", source: "builtin", hash: "b82e10", tokens: 610, preview: "{ file_path: string, old_string: string, new_string: string }" },
  { name: "ExitPlanMode", source: "builtin", hash: "e05d71", tokens: 540, preview: "{ plan: string }" },
  { name: "NotebookEdit", source: "builtin", hash: "4be0c6", tokens: 520, preview: "{ notebook_path: string, new_source: string }" },
  { name: "Read", source: "builtin", hash: "a4f1c9", tokens: 780, preview: "{ file_path: string, offset?: number, limit?: number }" },
  { name: "Skill", source: "builtin", hash: "5c2f90", tokens: 640, preview: "{ skill: string, args?: string }" },
  { name: "ToolSearch", source: "builtin", hash: "91d7e3", tokens: 690, preview: "{ query: string, max_results?: number }" },
  { name: "WebFetch", source: "builtin", hash: "3fa861", tokens: 720, preview: "{ url: string, prompt: string }" },
  { name: "WebSearch", source: "builtin", hash: "6d04bc", tokens: 880, preview: "{ query: string }" },
  { name: "Write", source: "builtin", hash: "2e9a17", tokens: 720, preview: "{ file_path: string, content: string }" },
];

/** When turn 1 started. The demo's clock is fixed so its gaps, and so its cache expiry, never change. */
const T0 = Date.UTC(2026, 11, 5, 23, 30, 1);

const SYS_HASH = "sys_7c9a2e11";
const SYS_PREVIEW = "You are Claude Code running in /workspace/acme-billing (14,200 tok · CLAUDE.md + 6 skills)";

function makeLogs(): LogEntry[] {
  const entries: Array<[string, "INFO" | "WARN" | "ERR" | "DBG", string, string, number | undefined, string]> = [
    ["23:30:01.012", "INFO", "vrel.proxy", "turn-1", 2, "Listening on http://127.0.0.1:4319 (Anthropic, OpenAI, Gemini, OTLP/HTTP)"],
    ["23:30:01.140", "INFO", "anthropic", "turn-1", 22600, "POST /v1/messages model=claude-opus-5-5 status=200 ttft=2400ms cache_read=0 new=31.2k (cold start)"],
    ["23:30:24.220", "INFO", "anthropic", "turn-2", 30400, "POST /v1/messages model=claude-opus-5-5 status=200 ttft=1650ms cache_read=31.2k new=20.0k"],
    ["23:30:55.800", "INFO", "anthropic", "turn-3", 31900, "POST /v1/messages model=claude-opus-5-5 status=200 ttft=1720ms cache_read=51.2k new=32.0k"],
    ["23:31:29.100", "INFO", "anthropic", "turn-4", 37300, "POST /v1/messages model=claude-opus-5-5 status=200 ttft=1810ms cache_read=83.2k new=34.0k"],
    ["23:39:18.300", "WARN", "vrel.cache", "turn-5", 0, "CACHE BUST on turn 5: 7m 12s since turn 4, past the 5m cache lifetime -> 117,174 cached tokens sent again"],
    ["23:39:18.305", "WARN", "anthropic", "turn-5", 51800, "POST /v1/messages model=claude-opus-5-5 status=200 ttft=5900ms cache_read=0 new=132.6k (whole prompt sent again)"],
    ["23:40:14.200", "INFO", "anthropic", "turn-6", 26700, "POST /v1/messages model=claude-opus-5-5 status=200 ttft=1950ms cache_read=132.6k new=9.5k (cache rebuilt)"],
  ];

  const out: LogEntry[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    const dur = e[4] !== undefined && e[4] > 0 ? ` (${e[4]}ms)` : "";
    out.push({
      id: `log-${i + 1}`,
      timestamp: e[0],
      level: e[1],
      source: e[2],
      turnId: e[3],
      durationMs: e[4],
      message: e[5],
      line: `${e[0]}  ${e[1].padEnd(4)}  ${e[2].padEnd(16)}  ${e[5]}${dur}`,
    });
  }
  return out;
}

export function createDemoStore(): VrelStore {
  const turns: Turn[] = [
    {
      id: "turn-1",
      index: 1,
      startedAtMs: T0 + 0,
      timestamp: "23:30:01",
      provider: "anthropic",
      model: "claude-opus-5-5",
      method: "POST",
      path: "/v1/messages",
      statusCode: 200,
      durationMs: 22840,
      ttftMs: 2400,
      costUsd: 0,
      context: {
        systemTokens: 14200,
        toolsTokens: 13870,
        mcpTokens: 0,
        cachedTokens: 0,
        uncachedInputTokens: 31200,
        thinkingTokens: 1180,
        outputTokens: 1340,
      },
      systemPromptHash: SYS_HASH,
      systemPromptPreview: SYS_PREVIEW,
      toolSchemas: BASE_TOOLS,
      messages: [
        { role: "user", label: "User", content: "PR #482 made `/api/v2/checkout` slow. The handler is in `src/checkout.ts`. Find out why." },
        {
          role: "assistant",
          label: "claude-opus-5-5",
          thinking: "Start with the PR's diff to see what changed on the checkout path, and read the handler alongside it.",
          content: "Reading the diff of PR #482 and the checkout handler.",
          toolName: "Bash",
          toolArgs: '{"command":"gh pr diff 482"}',
          toolResult: "diff --git a/src/checkout.ts b/src/checkout.ts\ndiff --git a/src/billing/rollup.ts b/src/billing/rollup.ts\ndiff --git a/migrations/048.sql b/migrations/048.sql\n[3 files changed, 214 insertions, 31 deletions]",
        },
        {
          role: "tool",
          label: "Read",
          content: "",
          toolName: "Read",
          toolArgs: '{"file_path":"src/checkout.ts"}',
          toolResult: "src/checkout.ts (968 lines)",
        },
      ],
      spans: [
        { id: "s1-1", name: "POST /v1/messages", service: "anthropic", kind: "llm", status: "ok", startMs: 0, durationMs: 22600, ttftMs: 2400, detail: "31.2k new · 1.3k out · cold start, nothing cached yet", attributes: [{ key: "usage.cache_write_tokens", value: "31196" }, { key: "usage.cache_write_5m_tokens", value: "31196" }] },
        { id: "s1-2", parentId: "s1-1", name: "Bash", service: "builtin", kind: "tool", status: "ok", startMs: 22620, durationMs: 218, detail: "", attributes: [{ key: "tool.exit_code", value: "0" }] },
        { id: "s1-3", parentId: "s1-1", name: "Read", service: "builtin", kind: "tool", status: "ok", startMs: 22622, durationMs: 11, detail: "", attributes: [{ key: "path", value: "src/checkout.ts" }] },
      ],
      requestHeaders: [
        { key: "anthropic-version", value: "2023-06-01" },
        { key: "content-type", value: "application/json" },
      ],
      responseHeaders: [
        { key: "request-id", value: "req_01VrelDemo0001" },
        { key: "anthropic-ratelimit-tokens-remaining", value: "384000" },
      ],
      rawRequestJson: '{\n  "model": "claude-opus-5-5",\n  "max_tokens": 32000,\n  "system": [{ "type": "text", "text": "You are Claude Code...", "cache_control": { "type": "ephemeral" } }],\n  "tools": [/* 12 built-in tools; MCP tools are deferred */],\n  "messages": [{ "role": "user", "content": "PR #482 made /api/v2/checkout slow..." }]\n}',
      rawResponseJson: '{\n  "id": "msg_01DemoTurn1",\n  "usage": { "input_tokens": 4, "cache_creation_input_tokens": 31196, "cache_read_input_tokens": 0, "cache_creation": { "ephemeral_5m_input_tokens": 31196, "ephemeral_1h_input_tokens": 0 }, "output_tokens": 1340 }\n}',
      // Every optional key, in declaration order, so the key order is the same natively (AGENTS.md rule 8).
      autopsy: undefined, contextAdded: undefined, growthTokens: undefined, contextChainStart: undefined, contextRescale: undefined,
      autoCompactAt: undefined, contextThread: undefined,
    },
    {
      id: "turn-2",
      index: 2,
      startedAtMs: T0 + 23_000,
      timestamp: "23:30:24",
      provider: "anthropic",
      model: "claude-opus-5-5",
      method: "POST",
      path: "/v1/messages",
      statusCode: 200,
      durationMs: 30460,
      ttftMs: 1650,
      costUsd: 0,
      context: {
        systemTokens: 14200,
        toolsTokens: 13870,
        mcpTokens: 0,
        cachedTokens: 31200,
        uncachedInputTokens: 20010,
        thinkingTokens: 1620,
        outputTokens: 1890,
      },
      systemPromptHash: SYS_HASH,
      systemPromptPreview: SYS_PREVIEW,
      toolSchemas: BASE_TOOLS,
      messages: [
        {
          role: "assistant",
          label: "claude-opus-5-5",
          thinking: "PR #482 calls a new invoice rollup from the checkout handler, inside its transaction, and adds a migration. Reading the rollup, the transaction helper and the migration.",
          content: "Reading the rollup the PR calls, the transaction helper and the PR's migration.",
          toolName: "Read",
          toolArgs: '{"file_path":"src/billing/rollup.ts"}',
          toolResult: "src/billing/rollup.ts (1,912 lines)",
        },
        {
          role: "tool",
          label: "Read",
          content: "",
          toolName: "Read",
          toolArgs: '{"file_path":"src/db/tx.ts"}',
          toolResult: "src/db/tx.ts (402 lines)",
        },
        {
          role: "tool",
          label: "Read",
          content: "",
          toolName: "Read",
          toolArgs: '{"file_path":"migrations/048.sql"}',
          toolResult: "migrations/048.sql (38 lines)",
        },
      ],
      spans: [
        { id: "s2-1", name: "POST /v1/messages", service: "anthropic", kind: "llm", status: "ok", startMs: 0, durationMs: 30400, ttftMs: 1650, detail: "31.2k cached (61%) · 20.0k new · 1.9k out", attributes: [{ key: "usage.cache_write_tokens", value: "20004" }, { key: "usage.cache_write_5m_tokens", value: "20004" }] },
        { id: "s2-2", parentId: "s2-1", name: "Read", service: "builtin", kind: "tool", status: "ok", startMs: 30420, durationMs: 14, detail: "", attributes: [{ key: "path", value: "src/billing/rollup.ts" }] },
        { id: "s2-3", parentId: "s2-1", name: "Read", service: "builtin", kind: "tool", status: "ok", startMs: 30438, durationMs: 9, detail: "", attributes: [{ key: "path", value: "src/db/tx.ts" }] },
        { id: "s2-4", parentId: "s2-1", name: "Read", service: "builtin", kind: "tool", status: "ok", startMs: 30450, durationMs: 8, detail: "", attributes: [{ key: "path", value: "migrations/048.sql" }] },
      ],
      requestHeaders: [
        { key: "anthropic-version", value: "2023-06-01" },
        { key: "content-type", value: "application/json" },
      ],
      responseHeaders: [{ key: "request-id", value: "req_01VrelDemo0002" }],
      rawRequestJson: '{\n  "model": "claude-opus-5-5",\n  "messages": [/* 3 messages, 51,210 input tokens */]\n}',
      rawResponseJson: '{\n  "id": "msg_01DemoTurn2",\n  "usage": { "input_tokens": 6, "cache_creation_input_tokens": 20004, "cache_read_input_tokens": 31200, "cache_creation": { "ephemeral_5m_input_tokens": 20004, "ephemeral_1h_input_tokens": 0 }, "output_tokens": 1890 }\n}',
      autopsy: undefined, contextAdded: undefined, growthTokens: undefined, contextChainStart: undefined, contextRescale: undefined,
      autoCompactAt: undefined, contextThread: undefined,
    },
    {
      id: "turn-3",
      index: 3,
      startedAtMs: T0 + 54_000,
      timestamp: "23:30:55",
      provider: "anthropic",
      model: "claude-opus-5-5",
      method: "POST",
      path: "/v1/messages",
      statusCode: 200,
      durationMs: 32860,
      ttftMs: 1720,
      costUsd: 0,
      context: {
        systemTokens: 14200,
        toolsTokens: 13870,
        mcpTokens: 0,
        cachedTokens: 51210,
        uncachedInputTokens: 32010,
        thinkingTokens: 1700,
        outputTokens: 1960,
      },
      systemPromptHash: SYS_HASH,
      systemPromptPreview: SYS_PREVIEW,
      toolSchemas: BASE_TOOLS,
      messages: [
        {
          role: "assistant",
          label: "claude-opus-5-5",
          thinking: "The rollup query runs inside the checkout transaction. Reproducing the request locally with the API log, and reading the checkout tests and the lock helper while it runs.",
          content: "Reproducing `/api/v2/checkout` against the local API server, and reading the checkout tests and the lock helper.",
          toolName: "Bash",
          toolArgs: '{"command":"curl -s -X POST http://127.0.0.1:8080/api/v2/checkout -d \'{\\"org\\":\\"acme\\"}\' && tail -n 200 logs/api.log"}',
          toolResult: '{"ok":true,"invoiceId":"inv_9921","elapsedMs":412}\n[logs/api.log: last 200 lines, db.SELECT invoices rollup 361ms inside the checkout transaction]',
        },
        {
          role: "tool",
          label: "Read",
          content: "",
          toolName: "Read",
          toolArgs: '{"file_path":"test/checkout.spec.ts"}',
          toolResult: "test/checkout.spec.ts (1,240 lines)",
        },
        {
          role: "tool",
          label: "Read",
          content: "",
          toolName: "Read",
          toolArgs: '{"file_path":"src/db/locks.ts"}',
          toolResult: "src/db/locks.ts (760 lines)",
        },
      ],
      spans: [
        { id: "s3-1", name: "POST /v1/messages", service: "anthropic", kind: "llm", status: "ok", startMs: 0, durationMs: 31900, ttftMs: 1720, detail: "51.2k cached (62%) · 32.0k new · 2.0k out", attributes: [{ key: "usage.cache_write_tokens", value: "32004" }, { key: "usage.cache_write_5m_tokens", value: "32004" }] },
        { id: "s3-2", parentId: "s3-1", name: "Bash", service: "builtin", kind: "tool", status: "ok", startMs: 31920, durationMs: 940, detail: "", attributes: [{ key: "tool.exit_code", value: "0" }] },
        { id: "s3-3", parentId: "s3-1", name: "Read", service: "builtin", kind: "tool", status: "ok", startMs: 31922, durationMs: 12, detail: "", attributes: [{ key: "path", value: "test/checkout.spec.ts" }] },
        { id: "s3-4", parentId: "s3-1", name: "Read", service: "builtin", kind: "tool", status: "ok", startMs: 31924, durationMs: 10, detail: "", attributes: [{ key: "path", value: "src/db/locks.ts" }] },
      ],
      requestHeaders: [
        { key: "anthropic-version", value: "2023-06-01" },
        { key: "content-type", value: "application/json" },
      ],
      responseHeaders: [{ key: "request-id", value: "req_01VrelDemo0003" }],
      rawRequestJson: '{\n  "model": "claude-opus-5-5",\n  "messages": [/* 5 messages, 83,220 input tokens */]\n}',
      rawResponseJson: '{\n  "id": "msg_01DemoTurn3",\n  "usage": { "input_tokens": 6, "cache_creation_input_tokens": 32004, "cache_read_input_tokens": 51210, "cache_creation": { "ephemeral_5m_input_tokens": 32004, "ephemeral_1h_input_tokens": 0 }, "output_tokens": 1960 }\n}',
      autopsy: undefined, contextAdded: undefined, growthTokens: undefined, contextChainStart: undefined, contextRescale: undefined,
      autoCompactAt: undefined, contextThread: undefined,
    },
    {
      id: "turn-4",
      index: 4,
      startedAtMs: T0 + 88_000,
      timestamp: "23:31:29",
      provider: "anthropic",
      model: "claude-opus-5-5",
      method: "POST",
      path: "/v1/messages",
      statusCode: 200,
      durationMs: 37300,
      ttftMs: 1810,
      costUsd: 0,
      context: {
        systemTokens: 14200,
        toolsTokens: 13870,
        mcpTokens: 0,
        cachedTokens: 83220,
        uncachedInputTokens: 33960,
        thinkingTokens: 2000,
        outputTokens: 2320,
      },
      systemPromptHash: SYS_HASH,
      systemPromptPreview: SYS_PREVIEW,
      toolSchemas: BASE_TOOLS,
      messages: [
        {
          role: "assistant",
          label: "claude-opus-5-5",
          thinking: "The API log shows `db.SELECT invoices rollup` taking 361 ms inside the checkout transaction, on 412,890 rows. The PR's migration adds the currency columns but no index for the rollup's filter and order.",
          content: "Found it. PR #482 calls the new invoice rollup from inside the checkout transaction. The rollup filters `invoices` by `org_id` and orders by `created_at`, and there is no index on `(org_id, created_at)`, so each checkout scans all 412,890 rows (361 ms of the 412 ms request) while it holds the transaction open.\n\nThe PR's migration, `migrations/048.sql`, adds the currency columns but no index. Two changes would fix it: add `CREATE INDEX CONCURRENTLY idx_invoices_org_created ON invoices (org_id, created_at DESC)` to that migration, and select only the three columns the rollup uses.\n\nOne more thing I noticed in `src/checkout.ts`: the handler locks invoice rows with `FOR UPDATE` in no fixed order. That is not what makes it slow, but I will run the checkout tests after the index goes in.\n\nShall I add the index and run the tests?",
        },
      ],
      spans: [
        { id: "s4-1", name: "POST /v1/messages", service: "anthropic", kind: "llm", status: "ok", startMs: 0, durationMs: 37300, ttftMs: 1810, detail: "83.2k cached (71%) · 34.0k new · 2.3k out", attributes: [{ key: "usage.cache_write_tokens", value: "33954" }, { key: "usage.cache_write_5m_tokens", value: "33954" }] },
      ],
      requestHeaders: [
        { key: "anthropic-version", value: "2023-06-01" },
        { key: "content-type", value: "application/json" },
      ],
      responseHeaders: [{ key: "request-id", value: "req_01VrelDemo0004" }],
      rawRequestJson: '{\n  "model": "claude-opus-5-5",\n  "messages": [/* 7 messages, 117,180 input tokens */]\n}',
      rawResponseJson: '{\n  "id": "msg_01DemoTurn4",\n  "usage": { "input_tokens": 6, "cache_creation_input_tokens": 33954, "cache_read_input_tokens": 83220, "cache_creation": { "ephemeral_5m_input_tokens": 33954, "ephemeral_1h_input_tokens": 0 }, "output_tokens": 2320 }\n}',
      autopsy: undefined, contextAdded: undefined, growthTokens: undefined, contextChainStart: undefined, contextRescale: undefined,
      autoCompactAt: undefined, contextThread: undefined,
    },
    {
      id: "turn-5",
      index: 5,
      startedAtMs: T0 + 557_300,
      timestamp: "23:39:18",
      provider: "anthropic",
      model: "claude-opus-5-5",
      method: "POST",
      path: "/v1/messages",
      statusCode: 200,
      durationMs: 55420,
      ttftMs: 5900,
      costUsd: 0,
      context: {
        systemTokens: 14200,
        toolsTokens: 13870,
        mcpTokens: 0,
        cachedTokens: 0,
        uncachedInputTokens: 132600,
        thinkingTokens: 2410,
        outputTokens: 2920,
      },
      systemPromptHash: SYS_HASH,
      systemPromptPreview: SYS_PREVIEW,
      toolSchemas: BASE_TOOLS,
      messages: [
        { role: "user", label: "User", content: "Back. I fixed the null-currency case in `src/billing/rollup.ts` while you waited. Follow @docs/migrations.md, then add the index and run the checkout tests." },
        {
          role: "assistant",
          label: "claude-opus-5-5",
          thinking: "`src/billing/rollup.ts` changed on disk since I read it; the change is in the currency branch, not the query. The migration guide wants indexes built concurrently. Adding the index, applying the migration, then running the checkout tests.",
          content: "Adding the index to `migrations/048.sql` the way the migration guide asks, applying it, then running the checkout tests.",
          toolName: "Edit",
          toolArgs: '{"file_path":"migrations/048.sql","old_string":"ALTER TABLE invoices ADD COLUMN currency_rate numeric;","new_string":"ALTER TABLE invoices ADD COLUMN currency_rate numeric;\\n\\nCREATE INDEX CONCURRENTLY idx_invoices_org_created ON invoices (org_id, created_at DESC);"}',
          toolResult: "Edited migrations/048.sql (+2 lines)",
        },
        {
          role: "tool",
          label: "Bash",
          content: "",
          toolName: "Bash",
          toolArgs: '{"command":"npm run db:migrate"}',
          toolResult: "048.sql applied: idx_invoices_org_created built concurrently in 1.2s",
        },
        {
          role: "tool",
          label: "Bash",
          content: "",
          toolName: "Bash",
          toolArgs: '{"command":"npm test -- checkout.spec.ts"}',
          toolResult: "FAIL checkout.spec.ts: 1 failed, 23 passed (deadlock detected)",
        },
      ],
      spans: [
        { id: "s5-1", name: "POST /v1/messages", service: "anthropic", kind: "llm", status: "warn", startMs: 0, durationMs: 51800, ttftMs: 5900, hot: true, detail: "0 cached · 117.2k sent again · 15.4k new · 2.9k out", attributes: [{ key: "usage.cache_write_tokens", value: "132594" }, { key: "usage.cache_write_5m_tokens", value: "132594" }] },
        { id: "s5-2", parentId: "s5-1", name: "Edit", service: "builtin", kind: "tool", status: "ok", startMs: 51812, durationMs: 18, detail: "", attributes: [{ key: "path", value: "migrations/048.sql" }] },
        { id: "s5-4", parentId: "s5-1", name: "Bash", service: "builtin", kind: "tool", status: "ok", startMs: 51840, durationMs: 1460, detail: "", attributes: [{ key: "tool.exit_code", value: "0" }] },
        { id: "s5-3", parentId: "s5-1", name: "Bash", service: "builtin", kind: "tool", status: "error", startMs: 53320, durationMs: 2100, hot: true, detail: "FAIL checkout.spec.ts: 1 failed, 23 passed (deadlock detected)", attributes: [{ key: "tool.exit_code", value: "1" }] },
      ],
      requestHeaders: [
        { key: "anthropic-version", value: "2023-06-01" },
        { key: "content-type", value: "application/json" },
      ],
      responseHeaders: [{ key: "request-id", value: "req_01VrelDemo0005" }],
      rawRequestJson: '{\n  "model": "claude-opus-5-5",\n  "messages": [/* 9 messages, 132,600 input tokens */]\n}',
      rawResponseJson: '{\n  "id": "msg_01DemoTurn5",\n  "usage": { "input_tokens": 6, "cache_creation_input_tokens": 132594, "cache_read_input_tokens": 0, "cache_creation": { "ephemeral_5m_input_tokens": 132594, "ephemeral_1h_input_tokens": 0 }, "output_tokens": 2920 }\n}',
      autopsy: undefined, contextAdded: undefined, growthTokens: undefined, contextChainStart: undefined, contextRescale: undefined,
      autoCompactAt: undefined, contextThread: undefined,
    },
    {
      id: "turn-6",
      index: 6,
      startedAtMs: T0 + 613_000,
      timestamp: "23:40:14",
      provider: "anthropic",
      model: "claude-opus-5-5",
      method: "POST",
      path: "/v1/messages",
      statusCode: 200,
      durationMs: 29640,
      ttftMs: 1950,
      costUsd: 0,
      context: {
        systemTokens: 14200,
        toolsTokens: 13870,
        mcpTokens: 0,
        cachedTokens: 132600,
        uncachedInputTokens: 9520,
        thinkingTokens: 880,
        outputTokens: 1610,
      },
      systemPromptHash: SYS_HASH,
      systemPromptPreview: SYS_PREVIEW,
      toolSchemas: BASE_TOOLS,
      messages: [
        {
          role: "assistant",
          label: "claude-opus-5-5",
          thinking: "The index is in and the request is fast, but one test fails with a deadlock: two concurrent checkouts lock the same org's invoice rows in different orders. That is the unordered `FOR UPDATE` I saw in the handler.",
          content: "The failing test is a deadlock: two concurrent checkouts lock the same org's invoice rows in opposite order. Locking the rows in a fixed order in `src/checkout.ts`, then running the tests again.",
          toolName: "Edit",
          toolArgs: '{"file_path":"src/checkout.ts","old_string":"FOR UPDATE","new_string":"ORDER BY id FOR UPDATE"}',
          toolResult: "Edited src/checkout.ts (+1/-1 lines)",
        },
        {
          role: "tool",
          label: "Bash",
          content: "",
          toolName: "Bash",
          toolArgs: '{"command":"npm test -- checkout.spec.ts"}',
          toolResult: "PASS checkout.spec.ts · 24 passed (2.6s)",
        },
      ],
      spans: [
        { id: "s6-1", name: "POST /v1/messages", service: "anthropic", kind: "llm", status: "ok", startMs: 0, durationMs: 26700, ttftMs: 1950, detail: "132.6k cached (93%) · 9.5k new · 1.6k out", attributes: [{ key: "usage.cache_write_tokens", value: "9514" }, { key: "usage.cache_write_5m_tokens", value: "9514" }] },
        { id: "s6-2", parentId: "s6-1", name: "Edit", service: "builtin", kind: "tool", status: "ok", startMs: 26712, durationMs: 16, detail: "", attributes: [{ key: "path", value: "src/checkout.ts" }] },
        { id: "s6-3", parentId: "s6-1", name: "Bash", service: "builtin", kind: "tool", status: "ok", startMs: 26740, durationMs: 2900, detail: "", attributes: [{ key: "tool.exit_code", value: "0" }] },
      ],
      requestHeaders: [
        { key: "anthropic-version", value: "2023-06-01" },
        { key: "content-type", value: "application/json" },
      ],
      responseHeaders: [{ key: "request-id", value: "req_01VrelDemo0006" }],
      rawRequestJson: '{\n  "model": "claude-opus-5-5",\n  "messages": [/* 11 messages, 142,120 input tokens */]\n}',
      rawResponseJson: '{\n  "id": "msg_01DemoTurn6",\n  "usage": { "input_tokens": 6, "cache_creation_input_tokens": 9514, "cache_read_input_tokens": 132600, "cache_creation": { "ephemeral_5m_input_tokens": 9514, "ephemeral_1h_input_tokens": 0 }, "output_tokens": 1610 }\n}',
      autopsy: undefined, contextAdded: undefined, growthTokens: undefined, contextChainStart: undefined, contextRescale: undefined,
      autoCompactAt: undefined, contextThread: undefined,
    },
  ];

  for (const t of turns) {
    t.costUsd = estimateTurnCost(t.model, {
      uncachedInputTokens: t.context.uncachedInputTokens,
      cachedTokens: t.context.cachedTokens,
      outputTokens: t.context.outputTokens,
    });
  }
  attachAutopsies(turns);
  const withContext = turns.map((t, i) => {
    const added = DEMO_CONTEXT[i]!;
    const blocks: ContextBlock[] = added.map((b) => ({ source: b.source, name: b.name, tokens: b.tokens, measured: b.measured, label: b.label, path: b.path }));
    return turnWithContext(t, blocks, added.reduce((a, b) => a + b.tokens, 0), i === 0 ? true : undefined, undefined, undefined);
  });

  return {
    mode: "demo",
    provenance: "demo",
    // No recorded window: like a real capture, the demo gets Opus 5.5's 1M from the model.
    contextWindow: undefined,
    sessionName: "claude-code · acme-billing",
    proxyPort: 4319,
    turns: withContext,
    logs: makeLogs(),
    latencySamplesMs: [2400, 1650, 1720, 1810, 5900, 1950],
    p95SamplesMs: [22600, 30400, 31900, 37300, 51800, 26700],
  };
}
