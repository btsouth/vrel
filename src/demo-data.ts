import { attachAutopsies } from "./cache-diff.ts";
import { turnWithContext } from "./context.ts";
import { estimateTurnCost } from "./pricing.ts";
import type { ContextBlock, LogEntry, ToolSchemaSummary, Turn, VrelStore } from "./types.ts";

/**
 * What each demo request added to the prompt. Synthetic, and consistent with the demo's other numbers: start-up is
 * the 14.2k system prompt (prompt, CLAUDE.md and skills), 2.76k of built-in tools and 11.11k of MCP tools, and every
 * later turn's blocks sum to the growth of its prompt total.
 */
const DEMO_CONTEXT: ContextBlock[][] = [
  [
    { source: "system", tokens: 7_400, measured: false },
    { source: "memory", name: "CLAUDE.md", tokens: 4_100, measured: false },
    { source: "injected", name: "skill_listing", tokens: 2_700, measured: false },
    { source: "toolDefs", name: "built-in", tokens: 2_760, measured: false },
    { source: "toolDefs", name: "github", tokens: 3_830, measured: false },
    { source: "toolDefs", name: "postgres", tokens: 3_260, measured: false },
    { source: "toolDefs", name: "stripe", tokens: 2_430, measured: false },
    { source: "toolDefs", name: "linear", tokens: 1_590, measured: false },
    { source: "injected", name: "agent_listing_delta", tokens: 1_200, measured: false },
    { source: "injected", name: "environment", tokens: 900, measured: false },
    { source: "injected", name: "deferred_tools_delta", tokens: 870, measured: false },
    { source: "prompt", tokens: 160, measured: false },
  ],
  [
    { source: "thinking", tokens: 1_180, measured: true },
    { source: "reply", tokens: 90, measured: true },
    { source: "toolCall", name: "mcp__github__get_pr", tokens: 70, measured: true },
    { source: "toolResult", name: "mcp__github__get_pr", tokens: 18_670, measured: true, label: "acme/billing pull 482 with diff" },
  ],
  [
    { source: "thinking", tokens: 1_620, measured: true },
    { source: "reply", tokens: 140, measured: true },
    { source: "toolCall", name: "mcp__postgres__explain", tokens: 130, measured: true },
    { source: "toolResult", name: "mcp__postgres__explain", tokens: 2_120, measured: false, label: "SELECT * FROM invoices WHERE org_id = $1 ORDER BY created_at DESC LIMIT 25" },
    { source: "injected", name: "file", tokens: 28_000, measured: false, label: "src/checkout.ts" },
  ],
  [
    { source: "thinking", tokens: 1_940, measured: true },
    { source: "reply", tokens: 150, measured: true },
    { source: "toolCall", name: "run_shell", tokens: 110, measured: true },
    { source: "toolResult", name: "run_shell", tokens: 31_760, measured: true, label: "curl -s -X POST http://127.0.0.1:8080/api/v2/checkout … && tail -n 2000 logs/api.log" },
  ],
  [
    { source: "thinking", tokens: 1_320, measured: true },
    { source: "reply", tokens: 180, measured: true },
    { source: "toolCall", name: "edit_file", tokens: 820, measured: true },
    { source: "toolResult", name: "edit_file", tokens: 40, measured: false },
    { source: "injected", name: "edited_text_file", tokens: 13_060, measured: false, label: "src/checkout.ts (changed outside the agent)" },
  ],
  [
    { source: "thinking", tokens: 2_410, measured: true },
    { source: "reply", tokens: 420, measured: true },
    { source: "toolCall", name: "run_shell", tokens: 90, measured: true },
    { source: "toolResult", name: "run_shell", tokens: 6_600, measured: true, label: "npm test -- checkout.spec.ts" },
  ],
];

const BASE_TOOLS: ToolSchemaSummary[] = [
  { name: "read_file", source: "builtin", hash: "a4f1c9", tokens: 620, preview: "{ path: string, start?: number, end?: number }" },
  { name: "edit_file", source: "builtin", hash: "b82e10", tokens: 890, preview: "{ path: string, old_str: string, new_str: string }" },
  { name: "run_shell", source: "builtin", hash: "c910a2", tokens: 740, preview: "{ cmd: string, cwd?: string, timeout_ms?: number }" },
  { name: "grep_search", source: "builtin", hash: "d31f88", tokens: 510, preview: "{ pattern: string, glob?: string }" },
  { name: "mcp__postgres__query", source: "mcp:postgres", hash: "e7a204", tokens: 1840, preview: "{ sql: string, params?: any[], readonly: true }" },
  { name: "mcp__postgres__explain", source: "mcp:postgres", hash: "e7a991", tokens: 1420, preview: "{ sql: string, analyze: boolean }" },
  { name: "mcp__github__get_pr", source: "mcp:github", hash: "f12c09", tokens: 2150, preview: "{ owner: string, repo: string, pull_number: number }" },
  { name: "mcp__github__list_checks", source: "mcp:github", hash: "f12d44", tokens: 1680, preview: "{ ref: string, status?: string }" },
  { name: "mcp__linear__get_issue", source: "mcp:linear", hash: "99a120", tokens: 1590, preview: "{ id: string, includeComments?: boolean }" },
  { name: "mcp__stripe__list_charges", source: "mcp:stripe", hash: "44b801", tokens: 2430, preview: "{ customer?: string, limit?: number }" },
];

// Turn 5 mutates tool ordering + schema hash on mcp:github, triggering a prompt-cache bust.
const BUSTED_TOOLS: ToolSchemaSummary[] = [
  BASE_TOOLS[0]!,
  BASE_TOOLS[1]!,
  BASE_TOOLS[2]!,
  BASE_TOOLS[3]!,
  BASE_TOOLS[4]!,
  BASE_TOOLS[5]!,
  // mcp:github reconnected and re-emitted tools in a new order with a dynamic description timestamp!
  { name: "mcp__github__list_checks", source: "mcp:github", hash: "f98e02", tokens: 1680, preview: "{ ref: string, synced_at: '2026-12-05T23:31Z' }" },
  { name: "mcp__github__get_pr", source: "mcp:github", hash: "f12c09", tokens: 2150, preview: "{ owner: string, repo: string, pull_number: number }" },
  BASE_TOOLS[8]!,
  BASE_TOOLS[9]!,
];

const SYS_HASH = "sys_7c9a2e11";
const SYS_PREVIEW = "You are Claude Code running in /workspace/acme-billing (14,200 tok · CLAUDE.md + 6 skills)";

function makeLogs(): LogEntry[] {
  const entries: Array<[string, "INFO" | "WARN" | "ERR" | "DBG", string, string, number | undefined, string]> = [
    ["23:30:01.012", "INFO", "vrel.proxy", "turn-1", 2, "Listening on http://127.0.0.1:4319 (Anthropic, OpenAI, Gemini, OTLP/HTTP)"],
    ["23:30:01.140", "INFO", "anthropic", "turn-1", 1840, "POST /v1/messages model=claude-opus-5-5 status=200 ttft=410ms tokens=31.2k (cold seed)"],
    ["23:30:02.985", "INFO", "mcp:github", "turn-1", 218, "tools/call mcp__github__get_pr pull_number=482 -> 200 OK (44.8 KB with diff)"],
    ["23:30:04.220", "INFO", "anthropic", "turn-2", 2190, "POST /v1/messages model=claude-opus-5-5 status=200 ttft=320ms cache_hit=91.4% (46.8k cached)"],
    ["23:30:06.415", "INFO", "mcp:postgres", "turn-2", 642, "tools/call mcp__postgres__explain analyze=true table=invoices (seq scan warning)"],
    ["23:30:06.510", "WARN", "otel:billing-api", "turn-2", 588, "db.query SELECT * FROM invoices WHERE org_id=$1 took 588ms (missing composite index)"],
    ["23:30:09.104", "INFO", "anthropic", "turn-3", 2480, "POST /v1/messages model=claude-opus-5-5 status=200 ttft=295ms cache_hit=94.2% (78.4k cached)"],
    ["23:30:11.610", "INFO", "otel:billing-api", "turn-3", 412, "POST /api/v2/checkout status=200 trace_id=8f31c902a1 span_count=7"],
    ["23:30:11.880", "DBG", "otel:redis", "turn-3", 14, "GET idempotency:chk_9921 -> MISS (fallback to postgres)"],
    ["23:30:14.002", "INFO", "anthropic", "turn-4", 1960, "POST /v1/messages model=claude-opus-5-5 status=200 ttft=308ms cache_hit=96.1% (112.6k cached)"],
    ["23:30:16.012", "WARN", "mcp:github", "turn-5", 195, "stdio server restarted after idle timeout; re-advertised tools/list in non-deterministic order"],
    ["23:30:16.240", "ERR", "vrel.cache", "turn-5", 0, "CACHE BUST on Turn 5: mcp:github mutated tool schema order at index 6 -> re-sent 102,980 cached tokens uncached"],
    ["23:30:16.245", "WARN", "anthropic", "turn-5", 3890, "POST /v1/messages model=claude-opus-5-5 status=200 ttft=1420ms cache_hit=11.4% (full prefix rewrite!)"],
    ["23:30:20.180", "ERR", "otel:billing-api", "turn-5", 1120, "POST /api/v2/checkout status=500 error='deadlock detected on relation invoices'"],
    ["23:30:22.410", "INFO", "anthropic", "turn-6", 1740, "POST /v1/messages model=claude-opus-5-5 status=200 ttft=285ms cache_hit=95.8% (136.2k cached · recovered)"],
    ["23:30:24.160", "INFO", "otel:billing-api", "turn-6", 84, "POST /api/v2/checkout status=200 db=19ms (index idx_invoices_org_created active)"],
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

  // Background OTel + HTTP traffic. Kept at INFO/DBG so the real WARN and ERR lines above stand out in the Audit stream.
  const routes = [
    ["otel:billing-api", "GET /api/v2/invoices?org=acme status=200"],
    ["otel:billing-api", "POST /api/v2/webhooks/stripe status=200"],
    ["otel:postgres", "SELECT id, total_cents FROM invoices WHERE org_id=$1 LIMIT 50"],
    ["otel:redis", "HGETALL session:usr_88412 -> HIT"],
    ["mcp:postgres", "heartbeat ping -> pong"],
    ["otel:worker", "job.invoice_pdf_render completed"],
  ];
  for (let i = 0; i < 480; i++) {
    const r = routes[i % routes.length]!;
    const ms = 8 + ((i * 37) % 140);
    const level: "INFO" | "DBG" = i % 5 === 0 ? "DBG" : "INFO";
    const sec = 25 + Math.floor(i / 20);
    const min = 30 + Math.floor(sec / 60);
    const s = String(sec % 60).padStart(2, "0");
    const frac = String((i * 49) % 1000).padStart(3, "0");
    const ts = `23:${String(min).padStart(2, "0")}:${s}.${frac}`;
    const msg = `${r[1]} latency=${ms}ms`;
    out.push({
      id: `log-gen-${i}`,
      timestamp: ts,
      level,
      source: r[0]!,
      durationMs: ms,
      message: msg,
      line: `${ts}  ${level.padEnd(4)}  ${r[0]!.padEnd(16)}  ${msg}`,
    });
  }
  return out;
}

export function createDemoStore(): VrelStore {
  const turns: Turn[] = [
    {
      id: "turn-1",
      index: 1,
      timestamp: "23:30:01",
      provider: "anthropic",
      model: "claude-opus-5-5",
      method: "POST",
      path: "/v1/messages",
      statusCode: 200,
      durationMs: 2140,
      ttftMs: 410,
      costUsd: 0.14,
      context: {
        systemTokens: 14200,
        toolsTokens: 2760,
        mcpTokens: 11110,
        cachedTokens: 0,
        uncachedInputTokens: 31200,
        thinkingTokens: 1180,
        outputTokens: 640,
      },
      systemPromptHash: SYS_HASH,
      systemPromptPreview: SYS_PREVIEW,
      toolSchemas: BASE_TOOLS,
      messages: [
        { role: "user", label: "User", content: "PR #482 is timing out on `/api/v2/checkout`. Inspect the PR and find the bottleneck." },
        {
          role: "assistant",
          label: "claude-opus-5-5",
          thinking: "Let me pull PR #482 via GitHub MCP first so I can see which queries or middleware changed on checkout.",
          content: "Inspecting PR #482 and checking the recent invoice query changes.",
          toolName: "mcp__github__get_pr",
          toolArgs: '{"owner":"acme","repo":"billing","pull_number":482}',
          toolResult: '{"title":"Add multi-currency invoice rollup","files":["src/checkout.ts","migrations/048.sql"],"additions":214}',
        },
      ],
      spans: [
        { id: "s1-1", name: "POST /v1/messages (seed)", service: "anthropic", kind: "llm", status: "ok", startMs: 0, durationMs: 1840, ttftMs: 410, detail: "31.2k in · 640 out · cold prefix seed", attributes: [{ key: "model", value: "claude-opus-5-5" }, { key: "ttft_ms", value: "410" }, { key: "cache_creation_tokens", value: "28070" }] },
        { id: "s1-2", parentId: "s1-1", name: "mcp__github__get_pr", service: "mcp:github", kind: "mcp", status: "ok", startMs: 1860, durationMs: 218, detail: "PR #482 · 44.8 KB payload with diff", attributes: [{ key: "transport", value: "stdio" }, { key: "pull_number", value: "482" }] },
      ],
      requestHeaders: [
        { key: "anthropic-version", value: "2023-06-01" },
        { key: "anthropic-beta", value: "prompt-caching-2024-07-31,interleaved-thinking" },
        { key: "content-type", value: "application/json" },
      ],
      responseHeaders: [
        { key: "request-id", value: "req_01VrelDemo0001" },
        { key: "anthropic-ratelimit-tokens-remaining", value: "384000" },
      ],
      rawRequestJson: '{\n  "model": "claude-opus-5-5",\n  "max_tokens": 8192,\n  "system": [{ "type": "text", "text": "You are Claude Code...", "cache_control": { "type": "ephemeral" } }],\n  "tools": [/* 10 tools: 4 builtin + 6 MCP */],\n  "messages": [{ "role": "user", "content": "PR #482 is timing out on /api/v2/checkout..." }]\n}',
      rawResponseJson: '{\n  "id": "msg_01DemoTurn1",\n  "usage": { "input_tokens": 3130, "cache_creation_input_tokens": 28070, "cache_read_input_tokens": 0, "output_tokens": 640 }\n}',
      // Every optional key, in declaration order, so the key order is the same natively (AGENTS.md rule 8).
      autopsy: undefined, contextAdded: undefined, growthTokens: undefined, contextChainStart: undefined, contextRescale: undefined,
      autoCompactAt: undefined, contextThread: undefined,
    },
    {
      id: "turn-2",
      index: 2,
      timestamp: "23:30:04",
      provider: "anthropic",
      model: "claude-opus-5-5",
      method: "POST",
      path: "/v1/messages",
      statusCode: 200,
      durationMs: 2890,
      ttftMs: 320,
      costUsd: 0.06,
      context: {
        systemTokens: 14200,
        toolsTokens: 2760,
        mcpTokens: 11110,
        cachedTokens: 46800,
        uncachedInputTokens: 4410,
        thinkingTokens: 1620,
        outputTokens: 890,
      },
      systemPromptHash: SYS_HASH,
      systemPromptPreview: SYS_PREVIEW,
      toolSchemas: BASE_TOOLS,
      messages: [
        {
          role: "assistant",
          label: "claude-opus-5-5",
          thinking: "PR #482 added an unindexed `WHERE org_id = $1 ORDER BY created_at DESC` rollup inside the checkout transaction. Running EXPLAIN ANALYZE via Postgres MCP.",
          content: "Running `EXPLAIN ANALYZE` on the new invoice rollup query to verify whether it triggers a sequential scan.",
          toolName: "mcp__postgres__explain",
          toolArgs: '{"sql":"SELECT * FROM invoices WHERE org_id = $1 ORDER BY created_at DESC LIMIT 25","analyze":true}',
          toolResult: 'Seq Scan on invoices (actual time=0.41..584.22 rows=412890 loops=1) · Planning: 0.9ms · Execution: 588.1ms',
        },
      ],
      spans: [
        { id: "s2-1", name: "POST /v1/messages", service: "anthropic", kind: "llm", status: "ok", startMs: 0, durationMs: 2190, ttftMs: 320, detail: "46.8k cached (91.4%) · 890 out", attributes: [{ key: "cache_read_tokens", value: "46800" }, { key: "ttft_ms", value: "320" }] },
        { id: "s2-2", parentId: "s2-1", name: "mcp__postgres__explain", service: "mcp:postgres", kind: "mcp", status: "warn", startMs: 2210, durationMs: 642, detail: "EXPLAIN ANALYZE invoices", attributes: [{ key: "rows_scanned", value: "412890" }] },
        { id: "s2-3", parentId: "s2-2", name: "db.query Seq Scan invoices", service: "otel:postgres", kind: "db", status: "warn", startMs: 2248, durationMs: 588, hot: true, detail: "Missing composite index (org_id, created_at)", attributes: [{ key: "db.system", value: "postgresql" }, { key: "db.plan", value: "Seq Scan" }] },
      ],
      requestHeaders: [
        { key: "anthropic-version", value: "2023-06-01" },
        { key: "x-vrel-turn", value: "2" },
      ],
      responseHeaders: [{ key: "request-id", value: "req_01VrelDemo0002" }],
      rawRequestJson: '{\n  "model": "claude-opus-5-5",\n  "messages": [/* 3 messages, 51,210 input tokens */]\n}',
      rawResponseJson: '{\n  "id": "msg_01DemoTurn2",\n  "usage": { "input_tokens": 4410, "cache_read_input_tokens": 46800, "output_tokens": 890 }\n}',
      autopsy: undefined, contextAdded: undefined, growthTokens: undefined, contextChainStart: undefined, contextRescale: undefined,
      autoCompactAt: undefined, contextThread: undefined,
    },
    {
      id: "turn-3",
      index: 3,
      timestamp: "23:30:09",
      provider: "anthropic",
      model: "claude-opus-5-5",
      method: "POST",
      path: "/v1/messages",
      statusCode: 200,
      durationMs: 2940,
      ttftMs: 295,
      costUsd: 0.08,
      context: {
        systemTokens: 14200,
        toolsTokens: 2760,
        mcpTokens: 11110,
        cachedTokens: 78400,
        uncachedInputTokens: 4820,
        thinkingTokens: 1940,
        outputTokens: 1120,
      },
      systemPromptHash: SYS_HASH,
      systemPromptPreview: SYS_PREVIEW,
      toolSchemas: BASE_TOOLS,
      messages: [
        {
          role: "assistant",
          label: "claude-opus-5-5",
          thinking: "Confirmed 588ms sequential scan across 412k rows. Let me reproduce `/api/v2/checkout` locally and inspect the OTel spans before editing migration 048.",
          content: "Reproducing `/api/v2/checkout` against the local API server so we can verify every downstream span.",
          toolName: "run_shell",
          toolArgs: '{"cmd":"curl -s -X POST http://127.0.0.1:8080/api/v2/checkout -d \'{\\"org\\":\\"acme\\"}\' && tail -n 2000 logs/api.log"}',
          toolResult: '{"ok":true,"invoiceId":"inv_9921","elapsedMs":412}\n[logs/api.log: last 2000 lines]',
        },
      ],
      spans: [
        { id: "s3-1", name: "POST /v1/messages", service: "anthropic", kind: "llm", status: "ok", startMs: 0, durationMs: 2480, ttftMs: 295, detail: "78.4k cached (94.2%) · 1.1k out", attributes: [{ key: "cache_read_tokens", value: "78400" }] },
        { id: "s3-2", parentId: "s3-1", name: "POST /api/v2/checkout", service: "otel:billing-api", kind: "http", status: "ok", startMs: 2510, durationMs: 412, detail: "200 OK · trace 8f31c902a1", attributes: [{ key: "http.status_code", value: "200" }] },
        { id: "s3-3", parentId: "s3-2", name: "redis.GET idempotency", service: "otel:redis", kind: "cache", status: "ok", startMs: 2528, durationMs: 14, detail: "MISS -> fallback", attributes: [{ key: "cache.hit", value: "false" }] },
        { id: "s3-4", parentId: "s3-2", name: "db.SELECT invoices rollup", service: "otel:postgres", kind: "db", status: "warn", startMs: 2546, durationMs: 361, hot: true, detail: "361ms inside checkout tx", attributes: [{ key: "db.rows", value: "412890" }] },
      ],
      requestHeaders: [{ key: "anthropic-version", value: "2023-06-01" }],
      responseHeaders: [{ key: "request-id", value: "req_01VrelDemo0003" }],
      rawRequestJson: '{\n  "model": "claude-opus-5-5",\n  "messages": [/* 5 messages, 83,220 input tokens */]\n}',
      rawResponseJson: '{\n  "id": "msg_01DemoTurn3",\n  "usage": { "input_tokens": 4820, "cache_read_input_tokens": 78400, "output_tokens": 1120 }\n}',
      autopsy: undefined, contextAdded: undefined, growthTokens: undefined, contextChainStart: undefined, contextRescale: undefined,
      autoCompactAt: undefined, contextThread: undefined,
    },
    {
      id: "turn-4",
      index: 4,
      timestamp: "23:30:14",
      provider: "anthropic",
      model: "claude-opus-5-5",
      method: "POST",
      path: "/v1/messages",
      statusCode: 200,
      durationMs: 2110,
      ttftMs: 308,
      costUsd: 0.09,
      context: {
        systemTokens: 14200,
        toolsTokens: 2760,
        mcpTokens: 11110,
        cachedTokens: 112600,
        uncachedInputTokens: 4580,
        thinkingTokens: 1320,
        outputTokens: 980,
      },
      systemPromptHash: SYS_HASH,
      systemPromptPreview: SYS_PREVIEW,
      toolSchemas: BASE_TOOLS,
      messages: [
        {
          role: "assistant",
          label: "claude-opus-5-5",
          content: "Adding `CREATE INDEX CONCURRENTLY idx_invoices_org_created ON invoices (org_id, created_at DESC)` to `migrations/048.sql` and narrowing the SELECT columns.",
          toolName: "edit_file",
          toolArgs: '{"path":"migrations/048.sql","new_str":"CREATE INDEX CONCURRENTLY idx_invoices_org_created ON invoices (org_id, created_at DESC);"}',
          toolResult: "Edited migrations/048.sql (+4/-1 lines)",
        },
      ],
      spans: [
        { id: "s4-1", name: "POST /v1/messages", service: "anthropic", kind: "llm", status: "ok", startMs: 0, durationMs: 1960, ttftMs: 308, detail: "112.6k cached (96.1%) · 980 out", attributes: [{ key: "cache_read_tokens", value: "112600" }] },
        { id: "s4-2", parentId: "s4-1", name: "edit_file migrations/048.sql", service: "builtin", kind: "tool", status: "ok", startMs: 1975, durationMs: 18, detail: "+4/-1 lines", attributes: [{ key: "path", value: "migrations/048.sql" }] },
      ],
      requestHeaders: [{ key: "anthropic-version", value: "2023-06-01" }],
      responseHeaders: [{ key: "request-id", value: "req_01VrelDemo0004" }],
      rawRequestJson: '{\n  "model": "claude-opus-5-5",\n  "messages": [/* 7 messages, 117,180 input tokens */]\n}',
      rawResponseJson: '{\n  "id": "msg_01DemoTurn4",\n  "usage": { "input_tokens": 4580, "cache_read_input_tokens": 112600, "output_tokens": 980 }\n}',
      autopsy: undefined, contextAdded: undefined, growthTokens: undefined, contextChainStart: undefined, contextRescale: undefined,
      autoCompactAt: undefined, contextThread: undefined,
    },
    {
      id: "turn-5",
      index: 5,
      timestamp: "23:30:16",
      provider: "anthropic",
      model: "claude-opus-5-5",
      method: "POST",
      path: "/v1/messages",
      statusCode: 200,
      durationMs: 5210,
      ttftMs: 1420,
      costUsd: 0.56,
      context: {
        systemTokens: 14200,
        toolsTokens: 2760,
        mcpTokens: 11110,
        cachedTokens: 14200,
        uncachedInputTokens: 118400,
        thinkingTokens: 2410,
        outputTokens: 1240,
      },
      systemPromptHash: SYS_HASH,
      systemPromptPreview: SYS_PREVIEW,
      toolSchemas: BUSTED_TOOLS,
      messages: [
        {
          role: "assistant",
          label: "claude-opus-5-5",
          thinking: "Running the integration checkout test suite now. Notice `mcp:github` restarted and shuffled tool declarations before this request, forcing Anthropic to re-read 103.0k tokens that should have been cache hits.",
          content: "### Checkout Test Failure Detected\n\nRan `npm test checkout` against the migrated database:\n- **Deadlock** hit when two concurrent checkouts locked the same org row.\n- Adding `SELECT ... FOR UPDATE SKIP LOCKED` to `src/checkout.ts`.",
          toolName: "run_shell",
          toolArgs: '{"cmd":"npm test -- checkout.spec.ts"}',
          toolResult: "FAIL checkout.spec.ts · 1 failed: deadlock detected on relation invoices (1120ms)",
        },
      ],
      spans: [
        { id: "s5-0", name: "mcp:github tools/list (shuffled!)", service: "mcp:github", kind: "mcp", status: "error", startMs: 0, durationMs: 195, hot: true, detail: "Reordered tool schemas at tools[6] -> invalidated cached prefix", attributes: [{ key: "cache_bust", value: "true" }, { key: "index", value: "6" }] },
        { id: "s5-1", name: "POST /v1/messages (CACHE BUST)", service: "anthropic", kind: "llm", status: "error", startMs: 205, durationMs: 3890, ttftMs: 1420, hot: true, detail: "Only 14.2k cached · 103.0k re-sent uncached", attributes: [{ key: "cache_read_tokens", value: "14200" }, { key: "cache_creation_tokens", value: "118400" }, { key: "ttft_ms", value: "1420" }] },
        { id: "s5-2", parentId: "s5-1", name: "POST /api/v2/checkout (500)", service: "otel:billing-api", kind: "http", status: "error", startMs: 4120, durationMs: 1080, hot: true, detail: "500 deadlock detected on relation invoices", attributes: [{ key: "http.status_code", value: "500" }, { key: "error", value: "deadlock" }] },
        { id: "s5-3", parentId: "s5-2", name: "redis.GET idempotency:chk_9921", service: "otel:redis", kind: "cache", status: "ok", startMs: 4140, durationMs: 18, detail: "MISS -> acquire checkout tx", attributes: [{ key: "cache.hit", value: "false" }] },
        { id: "s5-4", parentId: "s5-2", name: "db.LOCK invoices (DEADLOCK)", service: "otel:postgres", kind: "db", status: "error", startMs: 4168, durationMs: 992, hot: true, detail: "ERROR 40P01: deadlock detected on relation invoices", attributes: [{ key: "db.system", value: "postgresql" }, { key: "sqlstate", value: "40P01" }] },
      ],
      requestHeaders: [
        { key: "anthropic-version", value: "2023-06-01" },
        { key: "x-vrel-alert", value: "cache-bust-tool-reorder" },
      ],
      responseHeaders: [{ key: "request-id", value: "req_01VrelDemo0005" }],
      rawRequestJson: '{\n  "model": "claude-opus-5-5",\n  "tools": [\n    /* tools[0..5] matched */\n    { "name": "mcp__github__list_checks", "description": "... synced_at: 2026-12-05T23:31Z" },\n    { "name": "mcp__github__get_pr", "..." }\n  ]\n}',
      rawResponseJson: '{\n  "id": "msg_01DemoTurn5",\n  "usage": { "input_tokens": 118400, "cache_creation_input_tokens": 118400, "cache_read_input_tokens": 14200, "output_tokens": 1240 }\n}',
      autopsy: undefined, contextAdded: undefined, growthTokens: undefined, contextChainStart: undefined, contextRescale: undefined,
      autoCompactAt: undefined, contextThread: undefined,
    },
    {
      id: "turn-6",
      index: 6,
      timestamp: "23:30:22",
      provider: "anthropic",
      model: "claude-opus-5-5",
      method: "POST",
      path: "/v1/messages",
      statusCode: 200,
      durationMs: 1860,
      ttftMs: 285,
      costUsd: 0.07,
      context: {
        systemTokens: 14200,
        toolsTokens: 2760,
        mcpTokens: 11110,
        cachedTokens: 136200,
        uncachedInputTokens: 5920,
        thinkingTokens: 880,
        outputTokens: 610,
      },
      systemPromptHash: SYS_HASH,
      systemPromptPreview: SYS_PREVIEW,
      toolSchemas: BUSTED_TOOLS,
      messages: [
        {
          role: "assistant",
          label: "claude-opus-5-5",
          content: "### Fixed & Verified\n\n- Added composite index `idx_invoices_org_created` (**588ms -> 19ms**)\n- Replaced blocking lock with deterministic row ordering\n- All 24 checkout integration tests pass in **84ms**.",
          toolName: "run_shell",
          toolArgs: '{"cmd":"npm test -- checkout.spec.ts"}',
          toolResult: "PASS checkout.spec.ts · 24 passed (84ms)",
        },
      ],
      spans: [
        { id: "s6-1", name: "POST /v1/messages", service: "anthropic", kind: "llm", status: "ok", startMs: 0, durationMs: 1740, ttftMs: 285, detail: "136.2k cached (95.8%) · recovered", attributes: [{ key: "cache_read_tokens", value: "136200" }, { key: "ttft_ms", value: "285" }] },
        { id: "s6-2", parentId: "s6-1", name: "POST /api/v2/checkout", service: "otel:billing-api", kind: "http", status: "ok", startMs: 1765, durationMs: 84, detail: "200 OK · 84ms total", attributes: [{ key: "http.status_code", value: "200" }] },
        { id: "s6-3", parentId: "s6-2", name: "db.INDEX SCAN invoices", service: "otel:postgres", kind: "db", status: "ok", startMs: 1788, durationMs: 19, detail: "19ms via idx_invoices_org_created", attributes: [{ key: "db.plan", value: "Index Scan" }] },
      ],
      requestHeaders: [{ key: "anthropic-version", value: "2023-06-01" }],
      responseHeaders: [{ key: "request-id", value: "req_01VrelDemo0006" }],
      rawRequestJson: '{\n  "model": "claude-opus-5-5",\n  "messages": [/* 11 messages, 142,120 input tokens */]\n}',
      rawResponseJson: '{\n  "id": "msg_01DemoTurn6",\n  "usage": { "input_tokens": 5920, "cache_read_input_tokens": 136200, "output_tokens": 610 }\n}',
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
    // Synthetic: the demo states its window the way a transcript that records one would.
    contextWindow: 200_000,
    sessionName: "claude-code · acme-billing",
    proxyPort: 4319,
    turns: withContext,
    logs: makeLogs(),
    latencySamplesMs: [410, 320, 295, 308, 1420, 285, 290, 278, 312, 265, 280, 274],
    p95SamplesMs: [680, 620, 540, 510, 3890, 490, 440, 410, 460, 395, 380, 360],
  };
}
