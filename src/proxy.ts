import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { gunzipSync, inflateSync } from "node:zlib";
import { analyzeCacheAutopsy, measuredCacheTtlMs, providerRetentionFloorMs } from "./cache-diff.ts";
import { charsPerToken, imageTokens } from "./context.ts";
import { estimateTurnCost, getModelPrice } from "./pricing.ts";
import { array, count, createResponseParser, object, parseJson, string, wireText } from "./sse-parser.ts";
import type { LogEntry, ProviderKind, Span, ToolSchemaSummary, Turn, VrelStore, WireMessage } from "./types.ts";

interface Upstreams {
  upstreamAnthropic?: string;
  upstreamOpenAI?: string;
  upstreamGemini?: string;
}

export interface ProxyOptions extends Upstreams {
  port: number;
  store: VrelStore;
  onUpdate?: () => void;
}

export interface ReplayOptions extends Upstreams {
  headers?: Record<string, string>;
}

export interface RunningProxy {
  port: number;
  close: () => Promise<void>;
}

type AIProvider = "anthropic" | "openai" | "gemini";
type Header = Turn["requestHeaders"][number];

function upstream(provider: AIProvider, options: Upstreams): string {
  if (provider === "anthropic") return options.upstreamAnthropic ?? process.env.VREL_UPSTREAM_ANTHROPIC ?? "https://api.anthropic.com";
  if (provider === "openai") return options.upstreamOpenAI ?? process.env.VREL_UPSTREAM_OPENAI ?? "https://api.openai.com";
  return options.upstreamGemini ?? process.env.VREL_UPSTREAM_GEMINI ?? "https://generativelanguage.googleapis.com";
}

function nowTime(): string {
  return new Date().toISOString();
}

function hash(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Raw size before the request's measured total is known; see sizeSectionsToTotal. */
function estimateTokens(s: string, provider: AIProvider, source: "system" | "toolDefs"): number {
  return Math.ceil(s.length / charsPerToken(provider, source));
}

type MessageSource = "prompt" | "reply" | "thinking" | "toolCall" | "toolResult";

function textTokens(chars: number, provider: AIProvider, source: MessageSource): number {
  return chars / charsPerToken(provider, source);
}

function jsonChars(value: unknown): number {
  return typeof value === "string" ? value.length : (JSON.stringify(value) ?? "").length;
}

/**
 * Tokens of one message's content, sized the way the transcript loader sizes it: text by characters, images at the
 * fixed per-image estimate, and no text for what is not text (base64 image data, thinking signatures, encrypted
 * reasoning).
 */
function contentTokens(value: unknown, provider: AIProvider, source: MessageSource): number {
  if (typeof value === "string") return textTokens(value.length, provider, source);
  if (value === undefined || value === null) return 0;
  if (!Array.isArray(value)) {
    const part = object(value);
    return typeof part.text === "string" ? textTokens(part.text.length, provider, source) : textTokens(jsonChars(value), provider, source);
  }
  let tokens = 0;
  for (const entry of array(value)) {
    const part = object(entry);
    const type = string(part.type);
    const inline = object(part.inlineData ?? part.inline_data);
    if (type === "image" || type === "input_image" || type === "image_url" || string(inline.mimeType ?? inline.mime_type).startsWith("image/")) {
      tokens += imageTokens(provider);
    } else if (type === "thinking") {
      tokens += textTokens(string(part.thinking).length, provider, "thinking");
    } else if (type === "redacted_thinking" || type === "reasoning") {
      // Encrypted: its size is not in the text.
    } else if (type === "tool_use") {
      tokens += textTokens(jsonChars(part.input ?? {}), provider, "toolCall");
    } else if (type === "tool_result") {
      tokens += contentTokens(part.content, provider, "toolResult");
    } else if (part.functionCall !== undefined) {
      tokens += textTokens(jsonChars(object(part.functionCall).args ?? {}), provider, "toolCall");
    } else if (part.functionResponse !== undefined) {
      tokens += textTokens(jsonChars(object(part.functionResponse).response ?? {}), provider, "toolResult");
    } else if (typeof part.text === "string") {
      tokens += textTokens(part.text.length, provider, source);
    } else if (part.content !== undefined) {
      tokens += contentTokens(part.content, provider, source);
    }
  }
  return tokens;
}

/** Tokens of the request's messages (not the system prompt or tools), from their structure. */
export function requestMessageTokens(request: Record<string, unknown>, provider: AIProvider): number {
  const inputs = request.messages ?? request.input ?? request.contents;
  if (typeof inputs === "string") return textTokens(inputs.length, provider, "prompt");
  let tokens = 0;
  for (const value of array(inputs)) {
    const item = object(value);
    const role = string(item.role);
    const type = string(item.type);
    if (role === "system" || role === "developer") continue;
    if (type === "function_call" || type === "custom_tool_call") {
      tokens += textTokens(jsonChars(item.arguments ?? item.input ?? ""), provider, "toolCall");
    } else if (type === "function_call_output" || type === "custom_tool_call_output") {
      tokens += contentTokens(item.output, provider, "toolResult");
    } else if (type === "reasoning") {
      tokens += contentTokens(item.summary, provider, "thinking");
    } else {
      const source: MessageSource = role === "assistant" || role === "model" ? "reply" : role === "tool" ? "toolResult" : "prompt";
      tokens += contentTokens(item.content ?? item.parts, provider, source);
    }
  }
  return tokens;
}

/**
 * Scales the system prompt and tool sizes so that, with the messages, they add up to the request's measured prompt
 * total. The ratio table only splits the total; outside a plausible range (a tokenizer the table does not know,
 * or usage that was not reported) the raw estimates stay.
 */
function sizeSectionsToTotal(turn: Turn, provider: AIProvider, request: Record<string, unknown>): void {
  const total = turn.context.cachedTokens + turn.context.uncachedInputTokens;
  const messages = requestMessageTokens(request, provider);
  const raw = turn.context.systemTokens + turn.context.toolsTokens + turn.context.mcpTokens + messages;
  // No total or no text gives 0 or Infinity, outside the range below.
  const f = total / raw;
  if (f < 0.5 || f > 2) return;
  turn.context.systemTokens = Math.round(turn.context.systemTokens * f);
  turn.context.toolsTokens = 0;
  turn.context.mcpTokens = 0;
  for (const tool of turn.toolSchemas) {
    tool.tokens = Math.round(tool.tokens * f);
    if (tool.source.startsWith("mcp:")) turn.context.mcpTokens += tool.tokens;
    else turn.context.toolsTokens += tool.tokens;
  }
}

const BODY_LIMIT = 32 * 1024 * 1024;
const TURN_LIMIT = 200;
const TELEMETRY_WINDOW_MS = 15_000;

function readBody(req: IncomingMessage): Promise<Buffer<ArrayBuffer> | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      if (size > BODY_LIMIT) return;
      size += chunk.length;
      if (size > BODY_LIMIT) {
        chunks.length = 0;
        resolve(undefined);
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", () => {
      if (size <= BODY_LIMIT) resolve(Buffer.concat(chunks, size));
    });
    req.on("error", reject);
    req.on("aborted", () => reject(new Error("request aborted")));
  });
}

function inspectionText(raw: Buffer, contentEncoding = ""): string {
  const encodings = contentEncoding.toLowerCase().split(",").map((item) => item.trim()).reverse();
  try {
    let decoded = raw;
    for (const encoding of encodings) {
      if (encoding === "gzip") decoded = gunzipSync(decoded, { maxOutputLength: BODY_LIMIT });
      else if (encoding === "deflate") decoded = inflateSync(decoded, { maxOutputLength: BODY_LIMIT });
      else if (encoding && encoding !== "identity") return "";
    }
    return decoded.toString("utf8");
  } catch {
    return "";
  }
}

function forwardUrl(provider: AIProvider, options: Upstreams, path: string): string {
  const base = new URL(upstream(provider, options));
  const queryIndex = path.indexOf("?");
  const pathname = queryIndex < 0 ? path : path.slice(0, queryIndex);
  const incomingVersion = /^\/(v\d+(?:beta\d*)?)(?:\/|$)/.exec(pathname)?.[1];
  const prefix = base.pathname.replace(/\/$/, "");
  const suffix = incomingVersion && prefix.endsWith(`/${incomingVersion}`)
    ? pathname.slice(incomingVersion.length + 1)
    : pathname;
  base.pathname = prefix + suffix;
  if (queryIndex >= 0) {
    const query = path.slice(queryIndex + 1);
    base.search = base.search ? `${base.search}&${query}` : query;
  }
  return base.href;
}

function toolsFrom(request: Record<string, unknown>, provider: AIProvider): ToolSchemaSummary[] {
  const schemas: ToolSchemaSummary[] = [];
  for (const value of array(request.tools)) {
    const item = object(value);
    const declarations = array(item.functionDeclarations ?? item.function_declarations);
    for (const schema of declarations.length > 0 ? declarations : [value]) {
      const tool = object(schema);
      // A deferred tool (Claude tool search) is not in the prompt until it is loaded: no tokens, no cached prefix.
      if (tool.defer_loading === true) continue;
      const name = string(tool.name ?? object(tool.function).name ?? tool.type) || Object.keys(tool)[0];
      if (!name) continue;
      const raw = wireText(schema);
      schemas.push({
        name,
        source: name.startsWith("mcp__") ? `mcp:${name.split("__")[1] ?? "server"}` : "tool",
        hash: hash(raw),
        tokens: estimateTokens(raw, provider, "toolDefs"),
        preview: raw.slice(0, 120),
      });
    }
  }
  return schemas;
}

function requestTranscript(request: Record<string, unknown>): { system: string; messages: WireMessage[] } {
  const systemValues = [request.system ?? request.instructions ?? request.systemInstruction ?? request.system_instruction];
  const inputs = request.messages ?? request.input ?? request.contents;
  const messages: WireMessage[] = [];
  if (typeof inputs === "string") messages.push({ role: "user", label: "user", content: inputs });
  for (const value of array(inputs)) {
    const item = object(value);
    const role = string(item.role);
    const content = item.content ?? item.parts ?? item.output ?? item.arguments;
    if (role === "system" || role === "developer") {
      systemValues.push(value);
      continue;
    }
    const wireRole = role === "model" || role === "assistant" ? "assistant" :
      role === "tool" || item.type === "function_call_output" ? "tool" : "user";
    const text = wireText(content) || wireText(value);
    messages.push({ role: wireRole, label: role || string(item.type) || "user", content: text });
  }
  const system = systemValues.map(wireText).filter(Boolean).join("\n");
  if (system) messages.unshift({ role: "system", label: "System", content: system });
  return { system, messages };
}

function pushLog(store: VrelStore, level: LogEntry["level"], source: string, message: string, turnId?: string, durationMs?: number): void {
  const timestamp = nowTime();
  const duration = durationMs === undefined ? "" : ` (${durationMs}ms)`;
  store.logs.push({
    id: `log-${timestamp}-${store.logs.length}`,
    timestamp,
    level,
    source,
    turnId,
    durationMs,
    message,
    line: `${timestamp}  ${level.padEnd(4)}  ${source.padEnd(16)}  ${message}${duration}`,
  });
  if (store.logs.length > 50_000) store.logs.shift();
}

function setTurnIndex(turn: Turn, index: number): void {
  turn.index = index;
  turn.id = `turn-${index}`;
  if (turn.spans[0]?.id === "llm") turn.spans[0].id = `llm-${index}`;
}

function recordTurn(store: VrelStore, turn: Turn): void {
  setTurnIndex(turn, (store.turns.at(-1)?.index ?? 0) + 1);
  store.turns.push(turn);
  if (store.turns.length > TURN_LIMIT) {
    store.turns.shift();
    store.droppedTurns = (store.droppedTurns ?? 0) + 1;
  }
}

function recordSample(samples: number[], value: number): void {
  if (value <= 0) return;
  samples.push(value);
  if (samples.length > TURN_LIMIT) samples.shift();
}

function attachTelemetry(store: VrelStore, telemetry: Turn, llm: Turn | undefined, now: number): Turn {
  const root = llm?.spans[0];
  if (!llm || !root || llm.startedAtMs === undefined) {
    recordTurn(store, telemetry);
    return telemetry;
  }
  const isMcp = telemetry.provider === "mcp";
  for (const span of telemetry.spans) {
    if (!span.parentId) {
      span.parentId = root.id;
    }
    const baseOffset = isMcp
      ? Math.max(0, now - span.durationMs - llm.startedAtMs)
      : Math.max(0, now - llm.startedAtMs);
    span.startMs += baseOffset;
    llm.durationMs = Math.max(llm.durationMs, span.startMs + span.durationMs);
    llm.spans.push(span);
  }
  return llm;
}

function firstUserText(turn: Turn): string | undefined {
  return turn.messages.find((message) => message.role === "user")?.content;
}

/**
 * Same conversation as the baseline, by the identity cacheBaseline matches on: provider, path, model,
 * system prompt hash and, when known, the first user message.
 */
function sameConversation(entry: Turn, baseline: Turn): boolean {
  if (entry === baseline) return true;
  if (entry.provider !== baseline.provider || entry.model !== baseline.model) return false;
  if (entry.path.split("?")[0] !== baseline.path.split("?")[0]) return false;
  if (entry.systemPromptHash !== baseline.systemPromptHash) return false;
  const first = firstUserText(baseline);
  return first === undefined || firstUserText(entry) === first;
}

function cacheBaseline(turns: Turn[], turn: Turn): Turn | undefined {
  const path = turn.path.split("?")[0];
  const candidates = turns.filter((entry) => entry.index < turn.index && entry.provider === turn.provider &&
    entry.path.split("?")[0] === path && entry.autopsy !== undefined);
  const firstUser = turn.messages.find((message) => message.role === "user")?.content;
  const matchesUser = (entry: Turn) => Boolean(firstUser) &&
    entry.messages.find((message) => message.role === "user")?.content === firstUser;
  const emptySystemHash = hash("");
  const matchesSystem = (entry: Turn) => Boolean(turn.systemPromptHash) &&
    turn.systemPromptHash !== emptySystemHash && entry.systemPromptHash === turn.systemPromptHash;
  const sameModel = candidates.filter((entry) => entry.model === turn.model);
  return sameModel.findLast((entry) => matchesUser(entry) && matchesSystem(entry)) ??
    sameModel.findLast(matchesUser) ??
    sameModel.findLast(matchesSystem) ??
    candidates.findLast((entry) => entry.model !== turn.model && matchesSystem(entry) && matchesUser(entry));
}

function emptyTurn(provider: ProviderKind, method: string, path: string, request: string): Turn {
  return {
    id: "",
    index: 0,
    timestamp: nowTime(),
    startedAtMs: undefined,
    provider,
    model: provider,
    method,
    path,
    statusCode: 200,
    durationMs: 0,
    ttftMs: 0,
    costUsd: 0,
    context: {
      systemTokens: 0, toolsTokens: 0, mcpTokens: 0, cachedTokens: 0,
      uncachedInputTokens: 0, thinkingTokens: 0, outputTokens: 0,
    },
    systemPromptHash: "",
    systemPromptPreview: "",
    toolSchemas: [],
    messages: [],
    spans: [],
    requestHeaders: [],
    responseHeaders: [],
    rawRequestJson: request,
    rawResponseJson: "",
    // Every optional key, in declaration order, so the key order is the same natively (AGENTS.md rule 8).
    autopsy: undefined, contextAdded: undefined, growthTokens: undefined, contextChainStart: undefined, contextRescale: undefined,
      autoCompactAt: undefined, contextThread: undefined,
  };
}

function otlpAttributes(value: unknown): Header[] {
  return array(value).flatMap((attribute) => {
    const item = object(attribute);
    const key = string(item.key);
    const wrapped = object(item.value);
    const first = Object.values(wrapped)[0];
    return key && first !== undefined ? [{ key, value: wireText(first) }] : [];
  });
}

function nanos(value: unknown): string {
  const raw = string(value) || String(count(value) ?? "");
  return /^\d{1,20}$/.test(raw) ? raw : "";
}

function relativeMillis(value: string, origin: string): number {
  return value && origin ? Number(BigInt(value) - BigInt(origin)) / 1_000_000 : 0;
}

function parseOtlpTraces(store: VrelStore, payload: unknown, raw: string, llm: Turn | undefined, now: number): number {
  const records: { span: Span; start: string }[] = [];
  let baseline = "";
  for (const resourceValue of array(object(payload).resourceSpans)) {
    const resource = object(resourceValue);
    const resourceAttributes = otlpAttributes(object(resource.resource).attributes);
    const service = resourceAttributes.find((attr) => attr.key === "service.name")?.value ?? "otel:service";
    for (const scopeValue of array(resource.scopeSpans)) {
      for (const spanValue of array(object(scopeValue).spans)) {
        const item = object(spanValue);
        const id = string(item.spanId);
        if (!id) continue;
        const start = nanos(item.startTimeUnixNano);
        const end = nanos(item.endTimeUnixNano);
        if (start && (!baseline || BigInt(start) < BigInt(baseline))) baseline = start;
        const code = object(item.status).code;
        const isError = code === 2 || code === "2" || code === "STATUS_CODE_ERROR";
        const attributes = otlpAttributes(item.attributes);
        const durationMs = Math.max(0, Math.round(relativeMillis(end, start)));
        const span: Span = {
          id, parentId: string(item.parentSpanId) || undefined, name: string(item.name),
          service, kind: attributes.some((attr) => attr.key.startsWith("db.")) ? "db" : "http",
          status: isError ? "error" : "ok", startMs: 0, durationMs, hot: isError || durationMs > 300,
          detail: string(object(item.status).message) || `${service} · ${durationMs}ms`,
          attributes: [
            ...resourceAttributes, ...attributes,
            { key: "traceId", value: string(item.traceId) },
            { key: "startTimeUnixNano", value: start },
            { key: "endTimeUnixNano", value: end },
            { key: "status.code", value: wireText(code ?? 0) },
          ],
        };
        records.push({ span, start });
      }
    }
  }
  if (records.length === 0) return 0;
  const turn = emptyTurn("otel", "POST", "/v1/traces", raw);
  turn.spans = records.map(({ span, start }) => {
    span.startMs = relativeMillis(start, baseline);
    return span;
  });
  turn.model = turn.spans[0]!.service;
  turn.durationMs = turn.spans.reduce((maximum, span) => Math.max(maximum, span.startMs + span.durationMs), 0);
  turn.rawResponseJson = JSON.stringify({ partialSuccess: {}, ingested: records.length });
  const parent = attachTelemetry(store, turn, llm, now);
  for (const span of turn.spans) {
    pushLog(store, span.status === "error" ? "ERR" : "INFO", span.service, `OTLP span ${span.name}`, parent.id, span.durationMs);
  }
  return records.length;
}

function otlpLogLevel(record: Record<string, unknown>): LogEntry["level"] {
  const text = string(record.severityText).trim().toUpperCase();
  if (/^(ERR|ERROR|FATAL|CRITICAL)/.test(text)) return "ERR";
  if (text.startsWith("WARN")) return "WARN";
  if (/^(DEBUG|DBG|TRACE)/.test(text)) return "DBG";
  if (text.startsWith("INFO")) return "INFO";
  const severity = Number(record.severityNumber);
  if (severity >= 17) return "ERR";
  if (severity >= 13) return "WARN";
  if (severity >= 1 && severity <= 8) return "DBG";
  return "INFO";
}

function ingestMcp(
  store: VrelStore, payload: unknown, raw: string, schemaOrders: Map<string, string[]>, llm: Turn | undefined, now: number,
): boolean {
  const item = object(payload);
  const method = string(item.method);
  const service = string(item.service);
  const durationMs = count(item.durationMs);
  const requestBytes = count(item.requestBytes);
  const responseBytes = count(item.responseBytes);
  const status = string(item.status);
  if ((method !== "tools/list" && method !== "tools/call") || !service || durationMs === undefined ||
      requestBytes === undefined || responseBytes === undefined || (status !== "ok" && status !== "error")) return false;
  let driftAt = -1;
  const tools = array(item.toolNames).map(string);
  const previous = schemaOrders.get(service);
  if (method === "tools/list" && status === "ok" && Array.isArray(item.toolNames) && tools.every(Boolean)) {
    if (previous && previous.length === tools.length && [...previous].sort().join("\n") === [...tools].sort().join("\n")) {
      driftAt = previous.findIndex((name, index) => name !== tools[index]);
    }
    schemaOrders.set(service, tools);
  }
  const name = string(item.name);
  const turn = emptyTurn("mcp", "POST", "/v1/mcp-event", raw);
  const detail = driftAt >= 0
    ? `MCP tool schema order drift at index ${driftAt}: ${previous?.[driftAt]} -> ${tools[driftAt]}`
    : `${requestBytes} B request · ${responseBytes} B response`;
  turn.model = service;
  turn.durationMs = durationMs;
  turn.rawResponseJson = '{"accepted":true}';
  turn.spans.push({
    id: `mcp-${randomUUID()}`, parentId: undefined, name: name ? `${method} ${name}` : method,
    service, kind: "mcp", status: driftAt >= 0 ? "warn" : status, startMs: 0, durationMs,
    hot: driftAt >= 0 || status === "error", detail,
    attributes: [
      { key: "mcp.method", value: method },
      { key: "mcp.tool_order", value: JSON.stringify(tools) },
      { key: "mcp.order_drift", value: String(driftAt >= 0) },
      { key: "request_bytes", value: String(requestBytes) },
      { key: "response_bytes", value: String(responseBytes) },
    ],
  });
  const parent = attachTelemetry(store, turn, llm, now);
  pushLog(store, status === "error" ? "ERR" : driftAt >= 0 ? "WARN" : "INFO", service,
    `${turn.spans[0]!.name} · ${detail}`, parent.id, durationMs);
  return true;
}

function jsonResponse(res: ServerResponse, status: number, payload: object): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

function safeHeaders(headers: Record<string, string>): Header[] {
  return Object.entries(headers).map(([key, value]) => ({
    key, value: /key|auth|token|cookie|secret|^(?:chatgpt-account-id|openai-organization)$/i.test(key) ? "[redacted]" : value,
  }));
}

function safePath(path: string): string {
  const queryStart = path.indexOf("?");
  if (queryStart < 0) return path;
  const query = new URLSearchParams(path.slice(queryStart + 1));
  const keys: string[] = [];
  query.forEach((_value, key) => { if (/key|auth|token|secret|signature/i.test(key)) keys.push(key); });
  for (const key of keys) query.delete(key);
  const encoded = query.toString();
  return path.slice(0, queryStart) + (encoded ? `?${encoded}` : "");
}

function hopHeaders(headers: Record<string, string>): Set<string> {
  return new Set([
    "host", "connection", "content-length", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailer", "transfer-encoding", "upgrade",
    ...(headers.connection ?? "").toLowerCase().split(",").map((value) => value.trim()),
  ]);
}

async function captureTurn(
  provider: AIProvider, method: string, path: string, raw: Buffer<ArrayBuffer>, headers: Record<string, string>,
  options: Upstreams, res?: ServerResponse, onStart?: (turn: Turn) => void,
): Promise<{ turn: Turn; writeTokens: number; hourWrites: number; usageReported: boolean; failed: boolean }> {
  const started = Date.now();
  const text = inspectionText(raw, headers["content-encoding"]);
  const turn = emptyTurn(provider, method, safePath(path), text);
  turn.startedAtMs = started;
  turn.requestHeaders = safeHeaders(headers);
  const request = object(parseJson(text));
  const transcript = requestTranscript(request);
  turn.messages = transcript.messages;
  turn.systemPromptHash = hash(transcript.system);
  turn.systemPromptPreview = transcript.system.slice(0, 140);
  turn.context.systemTokens = estimateTokens(transcript.system, provider, "system");
  turn.toolSchemas = toolsFrom(request, provider);
  for (const tool of turn.toolSchemas) {
    if (tool.source.startsWith("mcp:")) turn.context.mcpTokens += tool.tokens;
    else turn.context.toolsTokens += tool.tokens;
  }

  const root: Span = {
    id: "llm", parentId: undefined, name: `${method} ${turn.path}`, service: provider, kind: "llm", status: "streaming",
    startMs: 0, durationMs: 0, detail: "", attributes: [],
  };
  turn.spans.push(root);
  onStart?.(turn);

  const abort = new AbortController();
  const onClose = () => abort.abort();
  res?.once("close", onClose);
  let firstByteMs: number | undefined;
  let firstTokenMs: number | undefined;
  let parser = createResponseParser(false);
  let failed = false;
  try {
    const url = forwardUrl(provider, options, path);
    const upstreamResponse = await fetch(url, {
      method, headers, body: raw.length ? raw : undefined, signal: abort.signal, redirect: "manual",
    });
    turn.statusCode = upstreamResponse.status;
    const outHeaders: Record<string, string> = {};
    upstreamResponse.headers.forEach((value, key) => { outHeaders[key] = value; });
    const ignored = hopHeaders(outHeaders);
    ignored.add("content-encoding");
    for (const name of ignored) delete outHeaders[name];
    turn.responseHeaders = safeHeaders(outHeaders);
    parser = createResponseParser((outHeaders["content-type"] ?? "").includes("text/event-stream"));
    res?.writeHead(turn.statusCode, outHeaders);
    if (upstreamResponse.body) {
      const reader = upstreamResponse.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        firstByteMs ??= Date.now() - started;
        const chunk = decoder.decode(value, { stream: true });
        turn.rawResponseJson += chunk;
        parser.push(chunk);
        if (firstTokenMs === undefined && parser.hasOutput()) firstTokenMs = Date.now() - started;
        if (res && !res.write(value)) {
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              res.off("drain", onDrain);
              reject(new Error("downstream connection closed"));
            };
            const onDrain = () => {
              abort.signal.removeEventListener("abort", onAbort);
              resolve();
            };
            if (abort.signal.aborted) onAbort();
            else {
              abort.signal.addEventListener("abort", onAbort, { once: true });
              res.once("drain", onDrain);
            }
          });
        }
      }
      const last = decoder.decode();
      turn.rawResponseJson += last;
      parser.push(last);
    }
  } catch (error) {
    failed = true;
    abort.abort();
    if (!res?.headersSent) {
      turn.statusCode = 502;
      const message = error instanceof Error ? error.message : "upstream error";
      turn.rawResponseJson = JSON.stringify({ error: message });
      if (res && !res.destroyed) jsonResponse(res, 502, { error: message });
    } else if (!res.destroyed) {
      res.destroy();
    }
  } finally {
    res?.off("close", onClose);
  }

  const result = parser.finish();
  const tokens = result.usage;
  failed = failed || result.failed || turn.statusCode >= 400;
  const geminiPathModel = provider === "gemini" ? (/\/models\/([^:?/]+)/.exec(path)?.[1] ?? "") : "";
  turn.model = result.model || string(request.model) || geminiPathModel || provider;
  root.durationMs = Math.max(0, Date.now() - started);
  turn.durationMs = Math.max(turn.durationMs, root.durationMs);
  turn.ttftMs = firstTokenMs ?? firstByteMs ?? root.durationMs;
  turn.costUsd = estimateTurnCost(turn.model, tokens);
  turn.context.cachedTokens = tokens.cachedTokens;
  turn.context.uncachedInputTokens = tokens.uncachedInputTokens;
  turn.context.thinkingTokens = tokens.thinkingTokens;
  turn.context.outputTokens = tokens.outputTokens;
  // Before the response's own messages join, so only what was sent is sized against the prompt total.
  if (tokens.reported) sizeSectionsToTotal(turn, provider, request);
  turn.messages.push(...result.messages);
  Object.assign(root, {
    status: failed ? "error" : "ok", ttftMs: turn.ttftMs, hot: failed,
    detail: `${turn.model} · ${turn.statusCode} · ${tokens.reported ? `${tokens.cachedTokens} cached` : "usage unavailable"}`,
    attributes: [
      { key: "model", value: turn.model },
      { key: "http.status_code", value: String(turn.statusCode) },
      { key: "usage.reported", value: String(tokens.reported) },
      { key: "usage.cache_write_tokens", value: String(tokens.cacheWriteTokens) },
      { key: "usage.cache_write_1h_tokens", value: String(tokens.cacheWrite1hTokens) },
      { key: "cost.rate_available", value: String(getModelPrice(turn.model) !== undefined) },
    ],
  });
  // Recorded only when the provider sent the per-TTL breakdown, so measuredCacheTtlMs can tell 5m from 1h.
  if (tokens.cacheWrite5mTokens !== undefined) {
    root.attributes.push({ key: "usage.cache_write_5m_tokens", value: String(tokens.cacheWrite5mTokens) });
  }
  return { turn, writeTokens: tokens.cacheWriteTokens, hourWrites: tokens.cacheWrite1hTokens, usageReported: tokens.reported, failed };
}

export async function replayTurn(previous: Turn, options: ReplayOptions = {}): Promise<Turn> {
  const provider = previous.provider;
  if (provider !== "anthropic" && provider !== "openai" && provider !== "gemini") {
    throw new Error("Only captured provider turns can be replayed");
  }
  if (previous.method !== "POST" || !/^\/(?!\/)/.test(previous.path) ||
      previous.path.includes("\\") || parseJson(previous.rawRequestJson) === undefined) {
    throw new Error("Replay requires a captured POST path and a complete JSON request body");
  }
  const headers: Record<string, string> = { "content-type": "application/json" };
  for (const { key, value } of previous.requestHeaders) {
    if (/^(accept|content-type|anthropic-version|anthropic-beta|openai-beta)$/i.test(key)) headers[key.toLowerCase()] = value;
  }
  if (provider === "anthropic") {
    headers["anthropic-version"] ??= "2023-06-01";
    if (process.env.ANTHROPIC_API_KEY) headers["x-api-key"] = process.env.ANTHROPIC_API_KEY;
  } else if (provider === "openai" && process.env.OPENAI_API_KEY) {
    headers.authorization = `Bearer ${process.env.OPENAI_API_KEY}`;
  } else if (provider === "gemini") {
    const key = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
    if (key) headers["x-goog-api-key"] = key;
  }
  Object.assign(headers, options.headers);
  const captured = await captureTurn(provider, previous.method, previous.path, Buffer.from(previous.rawRequestJson), headers, options);
  const { turn } = captured;
  setTurnIndex(turn, previous.index + 1);
  if (!captured.failed && captured.usageReported) {
    turn.autopsy = analyzeCacheAutopsy(previous, turn, captured.writeTokens, captured.hourWrites, {
      cacheTtlMs: measuredCacheTtlMs([previous]),
      retentionFloorMs: providerRetentionFloorMs(turn.provider, turn.model),
    });
  }
  return turn;
}

export function startVrelProxy(options: ProxyOptions): Promise<RunningProxy> {
  const { store, onUpdate } = options;
  const schemaOrders = new Map<string, string[]>();
  const activeLlm = new Set<Turn>();
  function recentLlm(now: number): Turn | undefined {
    const active = [...activeLlm].at(-1);
    return active ?? store.turns.findLast((turn) => turn.startedAtMs !== undefined && turn.spans[0]?.kind === "llm" &&
      now - turn.startedAtMs - turn.spans[0].durationMs <= TELEMETRY_WINDOW_MS);
  }
  return new Promise((resolve, reject) => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      void handle(req, res).catch((error: unknown) => {
        if (!res.headersSent && !res.destroyed) jsonResponse(res, 502, { error: "vrel request failed" });
        else if (!res.destroyed) res.destroy();
        pushLog(store, "ERR", "vrel.proxy", error instanceof Error ? error.message : "request failed");
      });
    });

    async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
      const path = req.url ?? "/";
      const pathname = path.split("?")[0];
      const method = req.method ?? "GET";
      if (req.headers.origin !== undefined) {
        jsonResponse(res, 403, { error: "browser origins are forbidden" });
        return;
      }
      if (pathname === "/health") {
        jsonResponse(res, 200, { ok: true, engine: "vrel", turns: store.turns.length, logs: store.logs.length });
        return;
      }
      if (method === "POST" && (pathname === "/v1/traces" || pathname === "/v1/logs" || pathname === "/v1/mcp-event")) {
        const bytes = await readBody(req);
        if (bytes === undefined) {
          jsonResponse(res, 413, { error: "payload too large" });
          return;
        }
        const raw = inspectionText(bytes, req.headers["content-encoding"]);
        const payload = parseJson(raw);
        const now = Date.now();
        const llm = recentLlm(now);
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          jsonResponse(res, 400, { error: "expected a JSON object" });
          return;
        }
        if (pathname === "/v1/traces") {
          if (!Array.isArray(object(payload).resourceSpans)) {
            jsonResponse(res, 400, { error: "expected OTLP resourceSpans" });
            return;
          }
          jsonResponse(res, 200, { partialSuccess: {}, ingested: parseOtlpTraces(store, payload, raw, llm, now) });
        } else if (pathname === "/v1/mcp-event") {
          const accepted = ingestMcp(store, payload, raw, schemaOrders, llm, now);
          jsonResponse(res, accepted ? 200 : 400, { accepted });
        } else {
          for (const resource of array(object(payload).resourceLogs)) {
            for (const scope of array(object(resource).scopeLogs)) {
              for (const record of array(object(scope).logRecords)) {
                const item = object(record);
                const body = object(item.body);
                pushLog(store, otlpLogLevel(item), "otel:logs", wireText(Object.values(body)[0]));
              }
            }
          }
          jsonResponse(res, 200, { partialSuccess: {} });
        }
        onUpdate?.();
        return;
      }
      let provider: AIProvider;
      let forwardPath = path;
      if (path.startsWith("/anthropic/")) {
        provider = "anthropic";
        forwardPath = path.slice("/anthropic".length);
      } else if (path.startsWith("/openai/")) {
        provider = "openai";
        forwardPath = path.slice("/openai".length);
      } else if (path.startsWith("/gemini/")) {
        provider = "gemini";
        forwardPath = path.slice("/gemini".length);
      } else if (pathname === "/v1/messages" || pathname === "/v1/messages/count_tokens") {
        provider = "anthropic";
      } else if (pathname === "/v1/responses" || pathname === "/v1/chat/completions") {
        provider = "openai";
      } else if (pathname === "/v1beta/models" || pathname?.startsWith("/v1beta/models/") ||
                 (method === "POST" && /^\/v1\/models\/[^/]+:/.test(pathname ?? ""))) {
        provider = "gemini";
      } else if (pathname === "/v1/models" || pathname?.startsWith("/v1/models/")) {
        provider = "openai";
      } else {
        jsonResponse(res, 404, { error: "vrel: unknown route", path: safePath(path) });
        return;
      }
      const headers: Record<string, string> = {};
      for (const name of Object.keys(req.headers)) {
        const value = req.headers[name];
        if (value !== undefined) headers[name] = typeof value === "string" ? value : array(value).map(string).join(", ");
      }
      for (const name of hopHeaders(headers)) delete headers[name];
      const raw = method === "GET" || method === "HEAD" ? Buffer.alloc(0) : await readBody(req);
      if (raw === undefined) {
        jsonResponse(res, 413, { error: "payload too large" });
        return;
      }
      const endpoint = forwardPath.split("?")[0];
      const conversation = method === "POST" && (provider === "anthropic" ? endpoint === "/v1/messages" :
        provider === "openai" ? endpoint === "/v1/responses" || endpoint === "/v1/chat/completions" :
        /:(?:streamGenerateContent|generateContent)$/.test(endpoint ?? ""));
      let active: Turn | undefined;
      const begin = conversation ? (turn: Turn) => {
        active = turn;
        recordTurn(store, turn);
        activeLlm.add(turn);
      } : undefined;
      const captured = await captureTurn(provider, method, forwardPath, raw, headers, options, res, begin)
        .finally(() => { if (active) activeLlm.delete(active); });
      if (!res.writableEnded && !res.destroyed) res.end();
      if (!conversation) return;
      const turn = captured.turn;
      if (!captured.failed && captured.usageReported) {
        const baseline = cacheBaseline(store.turns, turn);
        // The cache lifetime is read only along the baseline's own conversation: a subagent or side call on
        // the same model writes its own cache entries with their own TTL.
        const history = baseline
          ? store.turns.filter((entry) => entry.index <= baseline.index && sameConversation(entry, baseline))
          : [];
        turn.autopsy = analyzeCacheAutopsy(baseline, turn, captured.writeTokens, captured.hourWrites, {
          cacheTtlMs: measuredCacheTtlMs(history),
          retentionFloorMs: providerRetentionFloorMs(turn.provider, turn.model),
        });
      }
      recordSample(store.latencySamplesMs, turn.ttftMs);
      recordSample(store.p95SamplesMs, turn.spans[0]!.durationMs);
      if (turn.autopsy?.status === "bust") {
        turn.spans[0]!.hot = true;
        turn.spans[0]!.status = "warn";
        pushLog(store, "WARN", "vrel.cache", `CACHE BUST on Turn ${turn.index}: ${turn.autopsy.rootCause}`, turn.id);
      }
      pushLog(store, captured.failed ? "ERR" : "INFO", provider,
        `${method} ${turn.path} model=${turn.model} status=${turn.statusCode}`, turn.id, turn.durationMs);
      onUpdate?.();
    }

    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address !== "string" ? address.port : options.port;
      store.proxyPort = port;
      pushLog(store, "INFO", "vrel.proxy", `Listening on http://127.0.0.1:${port}`);
      resolve({ port, close: () => new Promise<void>((done) => { server.close(() => done()); }) });
    });
  });
}
