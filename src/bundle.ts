import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { object, parseJson } from "./sse-parser.ts";
import type { BustCause, CacheAutopsy, CacheDiffLine, ContextBlock, ContextBreakdown, ContextSource, LogEntry, Span, ToolSchemaSummary, Turn, VrelStore, WireMessage } from "./types.ts";

export interface VrelBundle {
  version: 1;
  exportedAt: string;
  sessionName: string;
  /** The context window the source recorded (Codex, the demo); absent when it recorded none. */
  contextWindow?: number;
  /** Earlier requests the capture recorded but did not keep; absent when none were dropped. */
  droppedTurns?: number;
  turns: VrelStore["turns"];
  logs: VrelStore["logs"];
  latencySamplesMs: number[];
  p95SamplesMs: number[];
}

export const SECRET_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[^"\\]|\\.)*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|(?=")|$)|[Bb][Ee][Aa][Rr][Ee][Rr]\s+[A-Za-z0-9._~+/=-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|sk-ant-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|\bnpm_[A-Za-z0-9]{36,}\b|\bhf_[A-Za-z0-9]{30,}\b|ya29\.[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{20,}|A[KS]IA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{16,}|hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/g;

const CREDENTIAL_URL_PATTERN =
  /(\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|mssql|sqlserver|clickhouse|https?|ftp):\/\/)([^\s/@"'`<>]*:[^\s/@"'`<>]+)@/gi;

// `hasApiKey = false` and `token = null` assign no secret.
const NOT_A_VALUE = /^(?:true|false|null|undefined|none|nil)$/i;

const KV_SECRET_PATTERN =
  /(\b[A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|API[_-]?KEY|ACCESS[_-]?KEY|AUTH[_-]?TOKEN|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|PRIVATE[_-]?KEY|CLIENT[_-]?SECRET|TOKEN)(?:_?KEY)?\b\s*=\s*)(?:\\"(?:(?!\\")[^\n])*\\"|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|(?:\\[^\n]|[^\s"'`;,&|)\\])+)/gi;

// A JSON key that names a secret, with any prefix (SecretAccessKey, db_password): the key ends with the secret word.
const SECRET_KEY_NAME =
  "[A-Za-z0-9_-]*(?:password|passwd|secret|api[_-]?key|access[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|token|cookie|set-cookie|authorization)(?:_?key)?";

// Any string field; the replacement checks the key against SENSITIVE_JSON_KEY. Naming the secret words in the pattern
// itself, after an open prefix, makes it backtrack at every quote of a large tool output.
const JSON_SECRET_PATTERN = /("([A-Za-z0-9_-]{1,64})"\s*:\s*")((?:[^"\\\n]|\\.)+)(")/g;

// The same field as JSON escaped inside a JSON string: {\"password\":\"value\"}.
const ESCAPED_JSON_SECRET_PATTERN = /(\\"([A-Za-z0-9_-]{1,64})\\"\s*:\s*\\")((?:(?!\\")[^\n])+)(\\")/g;

const SENSITIVE_JSON_KEY = new RegExp(`^${SECRET_KEY_NAME}$`, "i");

// HTTP headers that carry a credential, as curl flags, logs or prose write them: `Authorization: Basic …`,
// `x-api-key: …`, `Cookie: …`. The value runs to the end of the line or a closing quote.
const HEADER_SECRET_PATTERN =
  /(\b(?:proxy-)?(?:authorization|x-api-key|api-key|x-goog-api-key|x-auth-token|cookie|set-cookie)\s*:\s*)([^"'`\\\n]+)/gi;

// A secret given as a command-line flag with a space: `--password value`, `--token value`.
const FLAG_SECRET_PATTERN =
  /(\s--?(?:password|passwd|pass|token|secret|api-key|apikey|auth-token|access-token|client-secret)[ \t]+)("[^"\n]*"|'[^'\n]*'|[^\s"'`-][^\s"'`]*)/gi;

// `--password value`: the value is a password however ordinary it looks, unless the whole of it is a variable
// (`$DB_PASSWORD`, `${DB_PASSWORD}`) or a placeholder (`<password>`).
const PASSWORD_FLAG = /^\s--?pass/i;
function isPasswordValue(value: string): boolean {
  const v = value.replace(/^["']|["']$/g, "");
  return v.length >= 4 && v !== "[redacted]" && !/^(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|<[^<>]*>)$/.test(v);
}

// curl's `-u user:password` and `--user user:password`: the password is redacted, the user name stays. The flag must
// be in the same command as curl (no `;`, `|`, `&` or `$(` between them, and within 400 characters, which also keeps
// the pattern linear on a long line) and the user must look like a user name.
const CURL_USER_PATTERN = /(\bcurl\b[^\n;|&$]{0,400}?\s(?:-u[ \t]*|--user(?:[ \t]+|=))["']?[A-Za-z0-9_.@-]+:)([^\s"'$/][^\s"']*)/g;

// MySQL's password glued to -p: `mysql -uroot -pvalue`.
const MYSQL_PASSWORD_PATTERN = /(\b(?:mysql|mariadb|mysqldump|mysqladmin)\b[^\n]{0,400}?\s-p)([^\s"'`]+)/g;

// `password: value` in prose or YAML. Only a value that looks like a credential is redacted (see looksSecret), so a
// sentence like `password: required` keeps its word.
const COLON_SECRET_PATTERN = new RegExp(
  `(\\b${SECRET_KEY_NAME.replace("[A-Za-z0-9_-]*", "[A-Za-z0-9_]*")}\\b'?\\s*:[ \\t]*)("[^"\\n]+"|'[^'\\n]+'|[^\\s"'\`,;)]+)`,
  "gi",
);

/** A value written after a secret's name that is a credential rather than an English word, a number or a variable. */
function looksSecret(value: string): boolean {
  const v = value.replace(/^["']|["']$/g, "");
  if (v.length < 6 || v === "[redacted]" || /^\d+$/.test(v)) return false;
  if (/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(v)) return false;
  return /[^A-Za-z]/.test(v) || v.length >= 16;
}

/**
 * Losslessly redacts string literals inside a JSON document without parsing numbers or object keys,
 * so 64-bit integers (e.g. 9007199254740993) and literal __proto__ fields survive byte-for-byte.
 */
function redactEmbeddedJson(text: string): string {
  const trimmed = text.trim();
  if (!((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]")))) {
    return redactSecrets(text);
  }
  try {
    JSON.parse(text);
  } catch {
    return redactSecrets(text);
  }
  const out: string[] = [];
  let i = 0;
  let lastKey = "";
  let expectValue = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\"") {
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === "\\") j += 2;
        else if (text[j] === "\"") break;
        else j += 1;
      }
      if (j >= text.length) return redactSecrets(text);
      const token = text.slice(i, j + 1);
      let next = j + 1;
      while (next < text.length && /\s/.test(text[next]!)) next += 1;
      const isKey = text[next] === ":";
      let decoded: string;
      try {
        decoded = JSON.parse(token) as string;
      } catch {
        return redactSecrets(text);
      }
      if (isKey) {
        lastKey = decoded;
        expectValue = false;
        out.push(token);
      } else if (expectValue && lastKey && SENSITIVE_JSON_KEY.test(lastKey) && decoded.length > 0) {
        out.push("\"[redacted]\"");
        lastKey = "";
        expectValue = false;
      } else {
        const redacted = redactSecrets(decoded);
        out.push(redacted === decoded ? token : JSON.stringify(redacted));
        if (expectValue) {
          lastKey = "";
          expectValue = false;
        }
      }
      i = j + 1;
      continue;
    }
    if (ch === ":") {
      expectValue = true;
    } else if (ch === "," || ch === "{" || ch === "}" || ch === "[" || ch === "]") {
      lastKey = "";
      expectValue = false;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

// Every way SECRET_PATTERN can begin, with "bearer" checked in lower case. A text with none of these cannot match it.
const SECRET_MARKERS = [
  "-----BEGIN ", "eyJ", "sk-", "k_live_", "k_test_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "glpat-", "npm_", "hf_",
  "ya29.", "AIza", "AKIA", "ASIA", "xox", "hooks.slack.com/services/",
];

// Gates for the header, `name: value` and flag patterns: the text must hold one of these words followed by a colon
// (or a space for a flag), found with indexOf. They are supersets of what the patterns match.
const HEADER_WORDS = ["authorization", "api-key", "cookie", "auth-token"];
const COLON_WORDS = ["password", "passwd", "secret", "token", "key", "cookie", "authorization"];
const FLAG_WORDS = ["-password", "-passwd", "-pass", "-token", "-secret", "-api-key", "-apikey", "-auth-token", "-access-token", "-client-secret"];

/** Whether `ch` is a character `\s` matches. */
function isSpace(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") return true;
  return ch > "~" ? /\s/.test(ch) : ch === "\v" || ch === "\f";
}

/** Whether `lower` holds one of `words` (optionally followed by `key` or `_key`), then a quote and white space the
 * patterns allow, then `next`. For a flag (`next` is a space) the word must be followed by a space or a tab. */
function wordThen(lower: string, words: string[], keySuffix: boolean, next: string): boolean {
  for (const word of words) {
    let i = lower.indexOf(word);
    while (i >= 0) {
      let j = i + word.length;
      if (keySuffix) {
        if (lower.startsWith("_key", j)) j += 4;
        else if (lower.startsWith("key", j)) j += 3;
      }
      if (next === " ") {
        if (lower[j] === " " || lower[j] === "\t") return true;
      } else {
        if (next === ":" && lower[j] === "'") j++;
        while (isSpace(lower[j])) j++;
        if (lower[j] === next) return true;
      }
      i = lower.indexOf(word, i + 1);
    }
  }
  return false;
}

/**
 * Each pattern is only run on text that holds something it needs (a literal every match of it
 * contains), found with a plain substring search. The result is the same as running all four on
 * everything; the patterns are slow on long tool output and nearly all of it holds no secret.
 */
export function redactSecrets(text: string): string {
  let out = text;
  if (out.includes("://") && out.includes("@")) out = out.replace(CREDENTIAL_URL_PATTERN, "$1[redacted]@");
  // The key names match in any letter case. A replacement below only removes text or adds
  // "[redacted]", so a key name absent here is still absent after it.
  const lower = out.toLowerCase();
  const secretWord = lower.includes("passw") || lower.includes("secret") || lower.includes("token");
  if (out.includes("=") && (secretWord || lower.includes("_key") || lower.includes("-key") || lower.includes("apikey") || lower.includes("accesskey") || lower.includes("privatekey"))) {
    out = out.replace(KV_SECRET_PATTERN, (match, prefix: string) => {
      const raw = match.slice(prefix.length);
      const quote = raw.startsWith("\\\"") ? "\\\"" : raw.startsWith("\"") ? "\"" : raw.startsWith("'") ? "'" : "";
      const val = quote ? raw.slice(quote.length, -quote.length) : raw;
      if (!val || val === "[redacted]" || /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(val) || NOT_A_VALUE.test(val)) return match;
      return `${prefix}${quote}[redacted]${quote}`;
    });
  }
  // Every name the patterns below need holds one of these words; most text holds none, and then nothing more is scanned.
  const keyWord = secretWord || lower.includes("key") || lower.includes("cookie") || lower.includes("authorization");
  if (keyWord && out.includes("\"") && wordThen(lower, COLON_WORDS, true, "\"")) {
    out = out.replace(JSON_SECRET_PATTERN, (m, p1: string, key: string, val: string, p3: string) =>
      val === "[redacted]" || val.length < 4 || !SENSITIVE_JSON_KEY.test(key) ? m : `${p1}[redacted]${p3}`);
  }
  if (keyWord && out.includes("\\\"") && wordThen(lower, COLON_WORDS, true, "\\")) {
    out = out.replace(ESCAPED_JSON_SECRET_PATTERN, (m, p1: string, key: string, val: string, p3: string) =>
      val === "[redacted]" || val.length < 4 || !SENSITIVE_JSON_KEY.test(key) ? m : `${p1}[redacted]${p3}`);
  }
  if (keyWord && wordThen(lower, HEADER_WORDS, false, ":")) {
    out = out.replace(HEADER_SECRET_PATTERN, (m, p1: string, val: string) => {
      const v = val.trim();
      // A scheme (Bearer, Basic, Token) followed by its credential is always one; a bare value must look like one.
      const scheme = /^(?:bearer|basic|token|digest|bot)\s+\S{6,}/i.test(v);
      return scheme || looksSecret(v.split(/\s/)[0] ?? "") ? `${p1}[redacted]` : m;
    });
  }
  if (keyWord && wordThen(lower, COLON_WORDS, true, ":")) {
    out = out.replace(COLON_SECRET_PATTERN, (m, p1: string, val: string) => {
      if (!looksSecret(val)) return m;
      const quote = val.startsWith("\"") || val.startsWith("'") ? val[0]! : "";
      return `${p1}${quote}[redacted]${quote}`;
    });
  }
  if ((keyWord || lower.includes("-pass")) && wordThen(lower, FLAG_WORDS, false, " ")) {
    out = out.replace(FLAG_SECRET_PATTERN, (m, p1: string, val: string) =>
      (PASSWORD_FLAG.test(p1) ? isPasswordValue(val) : looksSecret(val)) ? `${p1}[redacted]` : m);
  }
  if (out.includes("-p") && (out.includes("mysql") || out.includes("mariadb"))) {
    out = out.replace(MYSQL_PASSWORD_PATTERN, "$1[redacted]");
  }
  if (out.includes("curl") && (out.includes("-u") || out.includes("--user"))) {
    out = out.replace(CURL_USER_PATTERN, (m, p1: string, val: string) => (val === "[redacted]" || /^\d+$/.test(val) ? m : `${p1}[redacted]`));
  }
  // `lower` still holds every marker `out` does: the replacements above only remove text or add "[redacted]".
  if (lower.includes("bearer")) return out.replace(SECRET_PATTERN, "[redacted]");
  for (const marker of SECRET_MARKERS) {
    if (out.includes(marker)) return out.replace(SECRET_PATTERN, "[redacted]");
  }
  return out;
}

// The request's metadata.user_id identifies the account (Anthropic's API asks clients to send an opaque user id).
const METADATA_USER_ID = /("metadata"\s*:\s*\{[^{}]*?"user_id"\s*:\s*")((?:[^"\\]|\\.)*)(")/g;

function redactRequestMetadata(json: string): string {
  if (!json.includes("\"user_id\"")) return json;
  return json.replace(METADATA_USER_ID, (m, p1: string, val: string, p3: string) => (val ? `${p1}[redacted]${p3}` : m));
}

export function exportBundle(store: VrelStore, filePath: string): string {
  const bundle: VrelBundle = {
    version: 1,
    exportedAt: new Date().toISOString(),
    sessionName: store.sessionName,
    ...(store.contextWindow && store.contextWindow > 0 ? { contextWindow: store.contextWindow } : {}),
    ...(store.droppedTurns && store.droppedTurns > 0 ? { droppedTurns: store.droppedTurns } : {}),
    turns: store.turns,
    logs: store.logs,
    latencySamplesMs: store.latencySamplesMs,
    p95SamplesMs: store.p95SamplesMs,
  };
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    const serialized = JSON.stringify(
      bundle,
      (key, val: unknown) => {
        if (typeof val !== "string") return val;
        if (key === "rawRequestJson") return redactRequestMetadata(redactEmbeddedJson(val));
        if (key === "rawResponseJson" || key === "toolArgs") return redactEmbeddedJson(val);
        return redactSecrets(val);
      },
      2,
    );
    writeFileSync(temporary, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temporary, filePath);
  } finally {
    rmSync(temporary, { force: true });
  }
  return filePath;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function optionalString(value: unknown): boolean {
  return value === undefined || isString(value);
}

function optionalNumber(value: unknown): boolean {
  return value === undefined || nonnegative(value);
}

function list<T>(value: unknown, validate: (item: unknown) => item is T): value is T[] {
  return Array.isArray(value) && value.every(validate);
}

function fields(item: Record<string, unknown>, strings: string[], numbers: string[] = []): boolean {
  return strings.every((key) => isString(item[key])) && numbers.every((key) => nonnegative(item[key]));
}

function header(value: unknown): value is { key: string; value: string } {
  return fields(object(value), ["key", "value"]);
}

function schema(value: unknown): value is ToolSchemaSummary {
  return fields(object(value), ["name", "source", "hash", "preview"], ["tokens"]);
}

function context(value: unknown): value is ContextBreakdown {
  return fields(object(value), [], [
    "systemTokens", "toolsTokens", "mcpTokens", "cachedTokens", "uncachedInputTokens", "thinkingTokens", "outputTokens",
  ]);
}

function message(value: unknown): value is WireMessage {
  const item = object(value);
  return fields(item, ["label", "content"]) && ["system", "user", "assistant", "tool"].some((role) => role === item.role) &&
    optionalString(item.thinking) && optionalString(item.toolName) && optionalString(item.toolArgs) && optionalString(item.toolResult) && optionalString(item.toolCallId);
}

function span(value: unknown): value is Span {
  const item = object(value);
  return fields(item, ["id", "name", "service", "detail"], ["startMs", "durationMs"]) &&
    ["ok", "warn", "error", "streaming"].some((status) => status === item.status) &&
    ["llm", "mcp", "http", "db", "cache", "tool"].some((kind) => kind === item.kind) &&
    optionalString(item.parentId) && optionalNumber(item.ttftMs) &&
    (item.hot === undefined || typeof item.hot === "boolean") && list(item.attributes, header);
}

function diff(value: unknown): value is CacheDiffLine {
  const item = object(value);
  return fields(item, ["section", "leftText", "rightText"]) &&
    ["same", "removed", "added", "context"].some((kind) => kind === item.kind);
}

const BUST_CAUSES: readonly BustCause[] = [
  "modelSwitch", "modelHandoff", "toolSchema", "systemPrompt", "messageEdit", "compaction", "cliUpgrade", "effortChange",
  "ttl", "ttl5m", "idle", "evicted", "other",
];

function autopsy(value: unknown): value is CacheAutopsy {
  const item = object(value);
  return fields(item, ["rootCause", "summary"], [
    "cacheHitRatio", "expectedCachedTokens", "actualCachedTokens", "wastedTokens", "wastedUsd",
  ]) && ["hit", "warm", "bust", "cold"].some((status) => status === item.status) &&
    optionalString(item.baselineTurnId) && optionalNumber(item.baselineTurnIndex) &&
    (item.cause === undefined || BUST_CAUSES.some((cause) => cause === item.cause)) &&
    (item.reportedMiss === undefined || reportedMiss(item.reportedMiss)) &&
    list(item.matchedSections, isString) && list(item.diffs, diff);
}

function reportedMiss(value: unknown): boolean {
  const item = object(value);
  return typeof item.type === "string" && (item.missedTokens === undefined || nonnegative(item.missedTokens));
}

const CONTEXT_SOURCES: readonly ContextSource[] = [
  "startup", "system", "toolDefs", "memory", "injected", "prompt", "reply", "thinking", "toolCall", "toolResult", "image", "compaction", "other",
];

function contextBlock(value: unknown): value is ContextBlock {
  const item = object(value);
  return CONTEXT_SOURCES.some((source) => source === item.source) && nonnegative(item.tokens) && typeof item.measured === "boolean" &&
    optionalString(item.name) && optionalString(item.label) && optionalString(item.path);
}

/** The context breakdown is optional: bundles exported before it existed have none, and simply show no breakdown. */
function contextFields(item: Record<string, unknown>): boolean {
  return (item.contextAdded === undefined || list(item.contextAdded, contextBlock)) && optionalNumber(item.growthTokens) &&
    (item.contextChainStart === undefined || typeof item.contextChainStart === "boolean") &&
    (item.contextRescale === undefined || (nonnegative(item.contextRescale) && item.contextRescale > 0)) &&
    optionalNumber(item.autoCompactAt) &&
    (item.contextThread === undefined || (Number.isInteger(item.contextThread) && nonnegative(item.contextThread)));
}

function turn(value: unknown): value is Turn {
  const item = object(value);
  return fields(item, [
    "id", "timestamp", "model", "method", "path", "systemPromptHash", "systemPromptPreview", "rawRequestJson", "rawResponseJson",
  ], ["index", "statusCode", "durationMs", "ttftMs", "costUsd"]) &&
    ["anthropic", "openai", "gemini", "mcp", "otel", "http"].some((provider) => provider === item.provider) &&
    optionalNumber(item.startedAtMs) && context(item.context) && list(item.toolSchemas, schema) && list(item.messages, message) && list(item.spans, span) &&
    list(item.requestHeaders, header) && list(item.responseHeaders, header) &&
    (item.autopsy === undefined || autopsy(item.autopsy)) && contextFields(item);
}

function log(value: unknown): value is LogEntry {
  const item = object(value);
  return fields(item, ["id", "timestamp", "source", "message", "line"]) &&
    ["INFO", "WARN", "ERR", "DBG"].some((level) => level === item.level) &&
    optionalString(item.turnId) && optionalNumber(item.durationMs);
}

function isBundle(value: unknown): value is VrelBundle {
  const item = object(value);
  return item.version === 1 && typeof item.sessionName === "string" && typeof item.exportedAt === "string" &&
    list(item.turns, turn) && list(item.logs, log) &&
    list(item.latencySamplesMs, nonnegative) && list(item.p95SamplesMs, nonnegative);
}

const PHANTOM_MATCH_RE = /^system prompt \(0 tok\) matched$|^all 0 tool schemas \(0 tok\) matched$/;

export function loadBundle(filePath: string): VrelStore {
  const parsed = parseJson(readFileSync(filePath, "utf8"));
  if (object(parsed).version !== 1) throw new Error("Expected a vrel version 1 trace bundle");
  if (!isBundle(parsed)) throw new Error("Invalid vrel bundle fields");
  for (const t of parsed.turns) {
    if (t.autopsy?.matchedSections?.length) {
      t.autopsy.matchedSections = t.autopsy.matchedSections.filter((m) => !PHANTOM_MATCH_RE.test(m));
    }
  }
  const window = parsed.contextWindow;
  const dropped = parsed.droppedTurns;
  return {
    mode: "demo",
    proxyPort: 4319,
    ...(typeof window === "number" && Number.isFinite(window) && window > 0 ? { contextWindow: window } : {}),
    ...(typeof dropped === "number" && Number.isInteger(dropped) && dropped > 0 ? { droppedTurns: dropped } : {}),
    sessionName: parsed.sessionName,
    turns: parsed.turns,
    logs: parsed.logs,
    latencySamplesMs: parsed.latencySamplesMs,
    p95SamplesMs: parsed.p95SamplesMs,
  };
}
