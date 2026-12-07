export type ProviderKind = "anthropic" | "openai" | "gemini" | "mcp" | "otel" | "http";

export type SpanKind = "llm" | "mcp" | "http" | "db" | "cache" | "tool";

export type SpanStatus = "ok" | "warn" | "error" | "streaming";

export interface ContextBreakdown {
  systemTokens: number;
  toolsTokens: number;
  mcpTokens: number;
  cachedTokens: number;
  uncachedInputTokens: number;
  thinkingTokens: number;
  outputTokens: number;
}

export interface ToolSchemaSummary {
  name: string;
  source: string;
  hash: string;
  tokens: number;
  preview: string;
}

export interface WireMessage {
  role: "system" | "user" | "assistant" | "tool";
  label: string;
  content: string;
  thinking?: string;
  toolName?: string;
  toolArgs?: string;
  toolResult?: string;
  /** Id of the tool span this call produced, when known, for exact span-to-call matching. */
  toolCallId?: string;
}

export interface Span {
  id: string;
  parentId?: string;
  name: string;
  service: string;
  kind: SpanKind;
  status: SpanStatus;
  /** Offset in ms from the start of the turn */
  startMs: number;
  /** Duration in ms */
  durationMs: number;
  /** Optional time-to-first-token in ms (for LLM spans) */
  ttftMs?: number;
  detail: string;
  hot?: boolean;
  attributes: { key: string; value: string }[];
}

export interface CacheDiffLine {
  kind: "same" | "removed" | "added" | "context";
  section: string;
  leftText: string;
  rightText: string;
}

export type BustCause =
  | "modelSwitch" | "modelHandoff" | "toolSchema" | "systemPrompt" | "messageEdit" | "compaction" | "cliUpgrade" | "effortChange"
  | "ttl" | "ttl5m" | "idle" | "evicted" | "other";

/**
 * The provider's own reason for a cache miss, as Anthropic's cache diagnostics report it
 * (`diagnostics.cache_miss_reason`). `type` is passed through as reported: model_changed, system_changed,
 * tools_changed, messages_changed, previous_message_not_found or unavailable. `missedTokens` is the API's
 * byte-length estimate of the input after the divergence point: a magnitude, not a measured or billed count.
 */
export interface ReportedCacheMiss {
  type: string;
  missedTokens?: number;
}

export interface CacheAutopsy {
  status: "hit" | "warm" | "bust" | "cold";
  /** Set on busts. Bundles exported before this field existed omit it. */
  cause?: BustCause;
  /** The provider's own cache-miss reason for this request, when the transcript recorded one (bust or not). */
  reportedMiss?: ReportedCacheMiss;
  baselineTurnId?: string;
  baselineTurnIndex?: number;
  cacheHitRatio: number;
  expectedCachedTokens: number;
  actualCachedTokens: number;
  wastedTokens: number;
  wastedUsd: number;
  rootCause: string;
  summary: string;
  matchedSections: string[];
  diffs: CacheDiffLine[];
}

/**
 * Where a block of prompt tokens came from. Totals per request are measured; the split between sources inside
 * one request's growth is estimated from text length (see src/context.ts).
 */
export type ContextSource =
  | "startup"      // everything before the first prompt, where the transcript does not record its parts
  | "system"       // system prompt (Claude)
  | "toolDefs"     // tool definitions; name = "built-in" or the MCP server name
  | "memory"       // instruction files (CLAUDE.md, AGENTS.md); name = file name
  | "injected"     // other harness context: skill listing, MCP instructions, hooks, reminders; name = kind
  | "prompt"       // what the user typed or pasted
  | "reply"        // assistant text
  | "thinking"     // reasoning carried into later requests
  | "toolCall"     // tool call arguments; name = tool
  | "toolResult"   // tool output; name = tool
  | "image"
  | "compaction"   // what a compaction carried over
  | "other";       // growth vrel could not attribute

export interface ContextBlock {
  source: ContextSource;
  /** Tool, MCP server, file name or attachment kind, depending on the source. */
  name?: string;
  /** This block's share of the request's measured growth. */
  tokens: number;
  /**
   * True only when a recorded token count sizes the block on its own (reasoning from the reported reasoning tokens; a
   * response's output that is one block, or at least 90% one block, and was not capped at the growth), or when a
   * block sized from text was at least 90% of its step with the scale factor in range. Everything else is an estimate.
   */
  measured: boolean;
  /** Redacted, clipped call summary; kept only for blocks of 2,000 tokens or more. */
  label?: string;
  /** The file a memory block was read from, where the transcript records it (Claude Code attachments). */
  path?: string;
}

export interface Turn {
  id: string;
  index: number;
  timestamp: string;
  startedAtMs?: number;
  provider: ProviderKind;
  model: string;
  method: string;
  path: string;
  statusCode: number;
  durationMs: number;
  ttftMs: number;
  costUsd: number;
  context: ContextBreakdown;
  systemPromptHash: string;
  systemPromptPreview: string;
  toolSchemas: ToolSchemaSummary[];
  messages: WireMessage[];
  spans: Span[];
  requestHeaders: { key: string; value: string }[];
  responseHeaders: { key: string; value: string }[];
  rawRequestJson: string;
  rawResponseJson: string;
  autopsy?: CacheAutopsy;
  /** What this request's prompt has that the previous request on the chain did not. Sums to growthTokens. */
  contextAdded?: ContextBlock[];
  /** Measured growth of the prompt since the previous request on the chain (the whole prompt on a chain start). */
  growthTokens?: number;
  /** The first request of a chain: the session start, after a compaction, or after the prompt shrank. */
  contextChainStart?: boolean;
  /** A model switch: everything carried is the same text counted by another tokenizer, scaled by this factor. */
  contextRescale?: number;
  /** The agent compacted the history on its own just before this request, at this many tokens of context. */
  autoCompactAt?: number;
  /**
   * The conversation this request continues when models take turns in one transcript with conversations of their own
   * (a lead and its worker): growth is measured against the same conversation's previous request. Absent for the first.
   */
  contextThread?: number;
}

export interface LogEntry {
  id: string;
  timestamp: string;
  level: "INFO" | "WARN" | "ERR" | "DBG";
  source: string;
  turnId?: string;
  durationMs?: number;
  message: string;
  line: string;
}

export interface VrelStore {
  mode: "demo" | "live";
  provenance?: "demo" | "wire" | "transcript";
  contextWindow?: number;
  /** Turns in the loaded transcript window that were left out to keep only the most recent ones. */
  truncatedTurns?: number;
  /** The transcript was larger than the read window, so turns before the window were never read. */
  olderBytesSkipped?: boolean;
  /** Earlier requests a wire capture recorded but no longer holds (it keeps the most recent ones); not in any total. */
  droppedTurns?: number;
  sessionName: string;
  proxyPort: number;
  turns: Turn[];
  logs: LogEntry[];
  latencySamplesMs: number[];
  p95SamplesMs: number[];
}
