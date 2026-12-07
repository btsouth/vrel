import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { loadBundle, redactSecrets } from "./bundle.ts";
import { UNKNOWN_MODEL, analyzeCacheAutopsy, isKnownModel, measuredCacheTtlMs, providerRetentionFloorMs, type AutopsyEvidence } from "./cache-diff.ts";
import { estimateTurnCost } from "./pricing.ts";
import { array, count, object, parseJson, string, wireText } from "./sse-parser.ts";
import { computeContextSteps, type ContextStep, type SizeEntry } from "./context.ts";
import { callSignature, isAnswerExit, oneLine, shellCommandOf, toolCallsForTurn, turnErrors, turnReply } from "./insight.ts";
import type { LogEntry, ReportedCacheMiss, Span, Turn, VrelStore, WireMessage } from "./types.ts";

/**
 * The tool that wrote a transcript, decided by where and in what format it was found: Antigravity's
 * `transcript.jsonl` (Antigravity IDE, Antigravity CLI and provider homes that store its format) and Gemini CLI's
 * `session-*.json` share `kind: "gemini"`. Never decided from the model name.
 */
export type SessionAgent = "claude-code" | "codex" | "antigravity" | "gemini-cli";

export interface DiscoveredSession {
  id: string;
  kind: "claude" | "codex" | "gemini" | "vrel";
  /** Set by discovery; sessionAgent() derives it for a session built elsewhere. Absent for a .vrel.json bundle. */
  agent?: SessionAgent;
  label: string;
  summary?: string;
  path: string;
  mtimeMs: number;
  sizeBytes: number;
  /**
   * Set for a subagent: a Claude Code transcript under `<session-id>/subagents/agent-*.jsonl` (at discovery), or a
   * Codex rollout whose `session_meta.source` names a spawning thread (read with the label, after any `select`).
   */
  parentSessionId?: string;
}

export interface DiscoverLocalSessionsOptions {
  home?: string;
  claudeConfigDir?: string;
  codexHome?: string;
  /**
   * vrel's own override (`GEMINI_HOME`): an extra `.gemini` folder to read, for Antigravity and Gemini CLI. Not a
   * Gemini CLI variable.
   */
  geminiHome?: string;
  /** Gemini CLI's home (`GEMINI_CLI_HOME`): it keeps its data in `<this>/.gemini` instead of `~/.gemini`. */
  geminiCliHome?: string;
  limit?: number;
  sinceMs?: number;
  /**
   * Picks which of the found sessions (newest first, after `limit`) get their label and summary read and are returned.
   * Lets a caller count everything that was found while opening only the files it will show.
   */
  select?: (found: DiscoveredSession[]) => DiscoveredSession[];
}

export interface LoadLocalSessionOptions {
  maxTurns?: number;
  statsOnly?: boolean;
}

type Row = Record<string, unknown>;
/** Feeds a reader the transcript's lines, each with its byte offset in the file. */
type EachLine = (cb: (line: string, offset: number) => void) => void;

/** The tool that wrote the session's transcript; undefined for a .vrel.json bundle. */
// Takes plain fields rather than a session object: scriptc copies an object passed as a differently shaped type.
export function sessionAgent(kind: string, path: string, known?: SessionAgent): SessionAgent | undefined {
  if (known) return known;
  if (kind === "claude") return "claude-code";
  if (kind === "codex") return "codex";
  if (kind === "gemini") return isGeminiCliPath(path) || !path.endsWith(".jsonl") ? "gemini-cli" : "antigravity";
  return undefined;
}

/**
 * A Gemini CLI chat file, told apart from an Antigravity `transcript.jsonl` by where it is, not by its extension:
 * `<root>/tmp/<project>/chats/<file>.json(l)`, a subagent's `<root>/tmp/<project>/chats/<parent>/<file>.json(l)`, or a
 * file named `session-*.json(l)` outside a `logs` folder (`tmp/<project>/logs/session-*.jsonl` is an activity log).
 */
export function isGeminiCliPath(path: string): boolean {
  const parts = path.replace(/\\/g, "/").split("/");
  const n = parts.length;
  const name = parts[n - 1] ?? "";
  if (!name.endsWith(".json") && !name.endsWith(".jsonl")) return false;
  if (name === "transcript.jsonl") return false;
  if (n >= 4 && parts[n - 2] === "chats" && parts[n - 4] === "tmp") return true;
  if (n >= 5 && parts[n - 3] === "chats" && parts[n - 5] === "tmp") return true;
  return name.startsWith("session-") && parts[n - 2] !== "logs";
}

const GEMINI_SESSION_ID = /"sessionId"\s*:\s*"([^"\\]{1,200})"/;

/** The `sessionId` Gemini CLI records first in a chat file (JSONL header or legacy document), from the first 4 KiB. */
export function geminiCliSessionId(path: string): string | undefined {
  try {
    const m = GEMINI_SESSION_ID.exec(readWindow(path, 4 * 1024, false));
    return m && m[1] ? preview(m[1], 200) : undefined;
  } catch {
    return undefined;
  }
}

/** Short name of the tool, for labels: `claude`, `codex`, `antigravity`, `gemini`. */
export function agentShortName(agent: SessionAgent | undefined): string {
  if (agent === "claude-code") return "claude";
  if (agent === "gemini-cli") return "gemini";
  return agent ?? "vrel";
}

/** Display name of the tool, for reports: `Claude Code`, `Codex`, `Antigravity`, `Gemini CLI`. */
export function agentTitle(agent: SessionAgent): string {
  if (agent === "claude-code") return "Claude Code";
  if (agent === "codex") return "Codex";
  if (agent === "antigravity") return "Antigravity";
  return "Gemini CLI";
}

const MAX_TURNS = 120;
const MAX_MESSAGES = 64;
const MAX_PREVIEW = 2_000;
/**
 * The name part of a session label (`<agent> · <name>`): a project, a short prompt or an id, never longer than this,
 * so a machine-written first prompt or a long id cannot turn a label into a paragraph. Fleet clips to its column.
 */
export const LABEL_NAME_MAX = 40;
/** A whole label: the longest agent prefix (`antigravity · `) plus the name. */
export const SESSION_LABEL_MAX = 14 + LABEL_NAME_MAX;

/** The one bounded, redacted form every headless output gives a session label. */
export function boundedLabel(label: string): string {
  const safe = redactSecrets(label).replace(/\s+/g, " ").trim();
  return safe.length > SESSION_LABEL_MAX ? `${safe.slice(0, SESSION_LABEL_MAX - 1)}…` : safe;
}
const MAX_ERROR_PREVIEW = 8_000;
const MAX_TRANSCRIPT_BYTES = 24 * 1024 * 1024;

function preview(text: string, limit = MAX_PREVIEW): string {
  // Include the rest of a token crossing the boundary before redacting it, bounded to avoid scanning huge blobs.
  let end = Math.min(text.length, limit);
  const maxEnd = Math.min(text.length, limit + 4_096);
  while (end < maxEnd && /[A-Za-z0-9_.+/:=-]/.test(text[end]!)) end++;
  const safe = redactSecrets(text.slice(0, end));
  return safe.length > limit || end < text.length ? safe.slice(0, limit - 1) + "…" : safe;
}

/** Keeps both the head and tail of long error output so final stderr/summary lines are never lost. */
function errorPreview(text: string, limit = MAX_ERROR_PREVIEW): string {
  if (text.length <= limit) return preview(text, limit);
  const headLen = Math.floor(limit * 0.35);
  const tailLen = limit - headLen - 40;
  let headEnd = headLen;
  const maxHead = Math.min(text.length, headLen + 1024);
  while (headEnd < maxHead && /[A-Za-z0-9_.+/:=-]/.test(text[headEnd]!)) headEnd++;
  let tailStart = Math.max(headEnd, text.length - tailLen);
  const minTail = Math.max(headEnd, tailStart - 1024);
  while (tailStart > minTail && /[A-Za-z0-9_.+/:=-]/.test(text[tailStart - 1]!)) tailStart--;
  const head = redactSecrets(text.slice(0, headEnd)).slice(0, headLen);
  const tail = redactSecrets(text.slice(tailStart)).slice(-tailLen);
  const omitted = Math.max(0, text.length - headEnd - (text.length - tailStart));
  return `${head}\n… (${omitted} chars omitted) …\n${tail}`;
}

function contentText(value: unknown, forError = false): string {
  const limit = forError ? MAX_ERROR_PREVIEW : MAX_PREVIEW;
  const fmt = forError ? errorPreview : preview;
  if (typeof value === "string") return fmt(value, limit);
  const parts: string[] = [];
  for (const entry of array(value)) {
    const part = object(entry);
    const line = string(part.text) || string(part.thinking);
    if (line) parts.push(line);
  }
  return fmt(parts.join("\n"), limit);
}

function readWindow(path: string, limit: number, fromEnd: boolean): string {
  const size = statSync(path).size;
  const start = fromEnd ? Math.max(0, size - limit) : 0;
  const buffer = Buffer.alloc(Math.min(size, limit));
  const fd = openSync(path, "r");
  let length = 0;
  try {
    while (length < buffer.length) {
      const bytes = readSync(fd, buffer, length, buffer.length - length, start + length);
      if (bytes === 0) break;
      length += bytes;
    }
  } finally {
    closeSync(fd);
  }
  const text = buffer.toString("utf8", 0, length);
  if (start === 0) return text;
  const firstNewline = text.indexOf("\n");
  return firstNewline < 0 ? "" : text.slice(firstNewline + 1);
}

/** Calls `onLine` for each non-empty line of `data` up to `end`, with the line's byte offset in the file. */
function eachBufferLine(data: Buffer, end: number, base: number, onLine: (line: string, offset: number) => void): void {
  let start = 0;
  while (start < end) {
    let nl = data.indexOf(0x0a, start);
    if (nl < 0 || nl > end) nl = end;
    if (nl > start) onLine(data.toString("utf8", start, nl), base + start);
    start = nl + 1;
  }
}

/** Every line of the file with its byte offset, so a turn id taken from a position is the same in any read of it. */
function forEachFileLine(path: string, onLine: (line: string, offset: number) => void): void {
  const chunk = Buffer.allocUnsafe(256 * 1024);
  const fd = openSync(path, "r");
  let carry: Buffer = Buffer.alloc(0);
  let base = 0;
  try {
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      const data = carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, n)]) : chunk.subarray(0, n);
      const lastNl = data.lastIndexOf(0x0a);
      if (lastNl < 0) {
        carry = Buffer.from(data);
        continue;
      }
      eachBufferLine(data, lastNl, base, onLine);
      carry = Buffer.from(data.subarray(lastNl + 1));
      base += lastNl + 1;
    }
    if (carry.length > 0) eachBufferLine(carry, carry.length, base, onLine);
  } finally {
    closeSync(fd);
  }
}

/** The lines of the last `limit` bytes of the file, from the first whole line, with their byte offsets in the file. */
function forEachTailLine(path: string, limit: number, onLine: (line: string, offset: number) => void): void {
  const size = statSync(path).size;
  const start = Math.max(0, size - limit);
  const buffer = Buffer.alloc(Math.min(size, limit));
  const fd = openSync(path, "r");
  let length = 0;
  try {
    while (length < buffer.length) {
      const bytes = readSync(fd, buffer, length, buffer.length - length, start + length);
      if (bytes === 0) break;
      length += bytes;
    }
  } finally {
    closeSync(fd);
  }
  let from = 0;
  if (start > 0) {
    const nl = buffer.indexOf(0x0a);
    if (nl < 0 || nl >= length) return;
    from = nl + 1;
  }
  eachBufferLine(buffer.subarray(from, length), length - from, start + from, onLine);
}

function entries(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

function projectNameFromCwd(cwd: string): string {
  const parts = cwd.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.length === 0) return cwd;
  const wtIdx = parts.lastIndexOf("worktrees");
  if (wtIdx >= 2 && (parts[wtIdx - 1] === ".claude" || parts[wtIdx - 1] === ".git")) {
    return parts[wtIdx - 2]!;
  }
  if (wtIdx >= 0 && wtIdx + 1 < parts.length) {
    return parts[wtIdx + 1]!;
  }
  const scratchIdx = parts.lastIndexOf("scratch");
  if (scratchIdx >= 1 && parts[scratchIdx - 1] === ".t3") {
    return "t3-scratch";
  }
  const last = parts[parts.length - 1]!;
  if (/^t3-[0-9a-f]{6,}/i.test(last) && parts.length >= 2) {
    const parent = parts[parts.length - 2]!;
    if (parent !== "worktrees" && parent !== "tmp" && parent !== "scratch") return parent;
  }
  return last;
}

function extractUserPrompt(raw: string): string {
  const m = /<user_request>\s*([\s\S]*?)\s*<\/user_request>/.exec(raw);
  let body = m && m[1] ? m[1].trim() : "";
  if (!body) {
    // Antigravity cuts long inputs in the middle (`<truncated N bytes>`), which can drop the opening
    // <user_request> tag while the end of the request and its closing tag survive.
    const close = raw.indexOf("</user_request>");
    const marker = /<truncated \d+ bytes>/g;
    let after = -1;
    for (let hit = marker.exec(raw); hit && hit.index < close; hit = marker.exec(raw)) after = hit.index + hit[0].length;
    if (close >= 0 && after >= 0 && !raw.slice(after, close).includes("<user_request>")) {
      const tail = raw.slice(after, close).trim();
      if (tail) return "…" + tail;
    }
    if (/<t3_code_instructions>/i.test(raw) && !/<\/t3_code_instructions>/i.test(raw)) {
      return "";
    }
    body = raw
      .replace(/<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/gi, "")
      .replace(/<\/?USER_REQUEST>/gi, "")
      .trim();
  }
  if (/^Context handoff\s*\(/i.test(body)) {
    const idx = body.lastIndexOf("\nUser message:\n");
    if (idx >= 0) return body.slice(idx + "\nUser message:\n".length).trim();
    return "";
  }
  return body;
}

function repoFromPathText(text: string): string {
  const claudeWt = /\/([A-Za-z0-9][A-Za-z0-9._-]*)\/\.(?:claude|git)\/worktrees\//.exec(text);
  if (claudeWt && claudeWt[1]) return claudeWt[1];
  // The first segment under a common code directory names the project; nested code directories
  // (`~/dev/Projects/app`) are skipped so the outermost one does not win.
  const parts = text.split("/");
  for (let i = 1; i + 1 < parts.length; i++) {
    if (!CODE_DIRS.has(parts[i]!)) continue;
    const m = /^[A-Za-z0-9][A-Za-z0-9._-]*/.exec(parts[i + 1]!);
    if (!m || CODE_DIRS.has(m[0])) continue;
    if (/\.(?:md|txt|json|toml|yml|yaml|ts|js|rs|go|py|sh)$/i.test(m[0])) return "";
    return m[0];
  }
  return "";
}

const CODE_DIRS = new Set(["Projects", "projects", "repos", "src", "code", "dev", "work", "workspace", "worktrees", "git"]);

function rawContentString(value: unknown): string {
  if (typeof value === "string") return value;
  const parts: string[] = [];
  for (const entry of array(value)) {
    const part = object(entry);
    const t = string(part.text);
    if (t) parts.push(t);
  }
  return parts.join("\n");
}

function cleanSnippet(raw: string): string {
  const stripped = extractUserPrompt(raw)
    .replace(/^\[T3 Code:[^\]]*\]\s*/i, "")
    .replace(/^\[Historical user;[^\]]*\]\s*/i, "")
    .replace(/^Provider context handoff\.[^\n]*\n?/i, "")
    .replace(/^Act as the [a-z -]+ sub-agent for this task\.\s*/i, "")
    .replace(/^# AGENTS\.md instructions[\s\S]*$/i, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped || stripped.startsWith("Delegated task ")) return "";
  return preview(stripped, 240);
}

/** Gemini CLI records each tool result sent back to the model as a `user` message made only of `functionResponse` parts. */
function isToolResultContent(content: unknown): boolean {
  const parts = array(content);
  if (parts.length === 0) return false;
  for (const part of parts) {
    const fr = object(part).functionResponse;
    if (!fr || typeof fr !== "object") return false;
  }
  return true;
}

/** The first user prompt (not a tool result) in the head of a Gemini CLI chat file, JSONL or legacy JSON. */
function geminiCliFirstPrompt(head: string): string {
  const legacy = object(parseJson(head));
  const messages: unknown[] = Array.isArray(legacy.messages) ? array(legacy.messages).slice() : [];
  if (messages.length === 0) {
    for (const line of head.split("\n")) {
      if (line) messages.push(parseJson(line));
    }
  }
  for (const entry of messages) {
    const msg = object(entry);
    if (string(msg.type) !== "user" || isToolResultContent(msg.content)) continue;
    const snippet = cleanSnippet(contentText(msg.content));
    if (snippet) return snippet;
  }
  return "";
}

/**
 * The project a Gemini CLI chat file belongs to: from `<project folder>/.project_root`, else a reverse lookup of the
 * folder's short name in `<root>/projects.json`, else the folder name itself. A legacy folder named by a 64-hex hash
 * of the path names nothing, so it gives "".
 */
function geminiCliProject(path: string): string {
  let chats = dirname(path);
  if (basename(chats) !== "chats") chats = dirname(chats);
  if (basename(chats) !== "chats") return "";
  const projectDir = dirname(chats);
  const folder = basename(projectDir);
  try {
    const root = readWindow(join(projectDir, ".project_root"), 4 * 1024, false).trim();
    if (root) return projectNameFromCwd(root);
  } catch {
    // No marker file: older layouts and legacy hash folders.
  }
  try {
    const registry = object(parseJson(readWindow(join(dirname(dirname(projectDir)), "projects.json"), 1024 * 1024, false)));
    const projects = object(registry.projects);
    for (const key in projects) {
      if (projects[key] === folder) return projectNameFromCwd(key);
    }
  } catch {
    // No registry.
  }
  return /^[0-9a-f]{64}$/i.test(folder) ? "" : folder;
}

function populateSessionMeta(session: DiscoveredSession): void {
  if (session.kind === "vrel") {
    session.label = "vrel · " + preview(session.id, LABEL_NAME_MAX);
    return;
  }
  if (session.kind === "gemini") {
    const agent = sessionAgent(session.kind, session.path, session.agent);
    const prefix = agentShortName(agent);
    if (agent === "gemini-cli") {
      let firstPrompt = "";
      try {
        firstPrompt = geminiCliFirstPrompt(readWindow(session.path, 64 * 1024, false));
      } catch {
        // Ignore transiently unreadable files.
      }
      const project = geminiCliProject(session.path);
      session.label = prefix + " · " + preview(project || (firstPrompt ? firstPrompt.slice(0, 28) : session.id), LABEL_NAME_MAX);
      if (firstPrompt) session.summary = firstPrompt;
      return;
    }
    if (session.path.endsWith(".jsonl")) {
      let project = "";
      let firstPrompt = "";
      const scanChunk = (chunk: string): void => {
        for (const line of chunk.split("\n")) {
          if (!line) continue;
          const row = object(parseJson(line));
          if (!project) {
            const calls = array(row.tool_calls);
            for (const item of calls) {
              const args = object(object(item).args);
              for (const v of Object.values(args)) {
                if (typeof v !== "string") continue;
                const candidate = repoFromPathText(v);
                if (candidate) {
                  project = candidate;
                  break;
                }
              }
              if (project) break;
            }
          }
          if (!firstPrompt && row.type === "USER_INPUT") {
            const snippet = cleanSnippet(string(row.content));
            if (snippet) firstPrompt = snippet;
          }
        }
      };
      try {
        scanChunk(readWindow(session.path, 64 * 1024, false));
        if (!firstPrompt && session.sizeBytes > 64 * 1024) {
          scanChunk(readWindow(session.path, 256 * 1024, false));
        }
        if (!project && session.sizeBytes > 64 * 1024) {
          scanChunk(readWindow(session.path, 64 * 1024, true));
        }
      } catch {
        // Ignore transiently unreadable files.
      }
      const suffix = project || (firstPrompt ? firstPrompt.slice(0, 28) : session.id.slice(0, 8));
      session.label = prefix + " · " + preview(suffix, LABEL_NAME_MAX);
      if (firstPrompt) session.summary = firstPrompt;
    }
    return;
  }

  let cwd = "";
  let firstPrompt = "";
  try {
    const head = readWindow(session.path, 320 * 1024, false);
    for (const line of head.split("\n")) {
      if (!line) continue;
      const row = object(parseJson(line));
      if (session.kind === "codex" && row.type === "session_meta") {
        // A Codex subagent is its own rollout; its session_meta names the thread that spawned it.
        const spawn = object(object(object(object(row.payload).source).subagent).thread_spawn);
        const parent = string(spawn.parent_thread_id);
        if (parent) session.parentSessionId = preview(parent, 200);
      }
      if (!cwd) {
        cwd = session.kind === "claude"
          ? string(row.cwd)
          : string(object(row.payload).cwd) || string(object(object(object(row.payload).state).agents_md).directory);
      }
      if (!firstPrompt) {
        if (session.kind === "claude" && row.type === "user") {
          const snippet = cleanSnippet(rawContentString(object(row.message).content));
          if (snippet) firstPrompt = snippet;
        } else if (session.kind === "codex" && row.type === "response_item") {
          const payload = object(row.payload);
          if (payload.type === "message" && payload.role === "user") {
            const snippet = cleanSnippet(rawContentString(payload.content));
            if (snippet) firstPrompt = snippet;
          }
        } else if (session.kind === "codex" && row.type === "event_msg") {
          const payload = object(row.payload);
          const item = object(payload.item);
          if (payload.type === "item_completed" && item.type === "UserMessage") {
            const snippet = cleanSnippet(rawContentString(item.content));
            if (snippet) firstPrompt = snippet;
          }
        }
      }
      if (cwd && firstPrompt) break;
    }
  } catch {
    // A transcript can disappear between the directory scan and label lookup.
  }
  const fallback = session.kind === "claude" ? basename(dirname(session.path)) : session.id;
  session.label = agentShortName(sessionAgent(session.kind, session.path, session.agent)) + " · " + preview(cwd ? projectNameFromCwd(cwd) : fallback, LABEL_NAME_MAX);
  if (firstPrompt) session.summary = firstPrompt;
}

function digitsAt(text: string, from: number, count: number): boolean {
  if (from < 0 || from + count > text.length) return false;
  for (let i = from; i < from + count; i++) {
    const c = text.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

/**
 * Every ISO timestamp in `text`, in order: dddd-dd-ddTdd:dd:dd, an optional fraction, then Z or
 * an offset (+dd:dd or +dddd). Finds what the pattern
 * /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/g finds, by looking around
 * each "T". Discovery runs this over the tail of every transcript, where a pattern scan is slow.
 */
export function isoTimestampsIn(text: string): string[] {
  const found: string[] = [];
  let previousEnd = 0;
  for (let t = text.indexOf("T"); t >= 0; t = text.indexOf("T", t + 1)) {
    const start = t - 10;
    if (start < previousEnd) continue;
    if (!digitsAt(text, start, 4) || text[t - 6] !== "-" || !digitsAt(text, t - 5, 2) || text[t - 3] !== "-" || !digitsAt(text, t - 2, 2)) continue;
    if (!digitsAt(text, t + 1, 2) || text[t + 3] !== ":" || !digitsAt(text, t + 4, 2) || text[t + 6] !== ":" || !digitsAt(text, t + 7, 2)) continue;
    let zone = t + 9;
    if (text[zone] === "." && digitsAt(text, zone + 1, 1)) {
      zone += 2;
      while (digitsAt(text, zone, 1)) zone++;
    }
    let end = -1;
    if (text[zone] === "Z") end = zone + 1;
    else if ((text[zone] === "+" || text[zone] === "-") && digitsAt(text, zone + 1, 2)) {
      const minutes = text[zone + 3] === ":" ? zone + 4 : zone + 3;
      if (digitsAt(text, minutes, 2)) end = minutes + 2;
    }
    if (end < 0) continue;
    found.push(text.slice(start, end));
    previousEnd = end;
  }
  return found;
}

const EPOCH_KEYS = ['"timestamp"', '"startedAt"', '"startTime"', '"ts"'];

function skipSpace(text: string, from: number): number {
  let i = from;
  while (i < text.length && /\s/.test(text[i]!)) i++;
  return i;
}

/**
 * Every 13-digit millisecond time stored under a timestamp key in `text`. Finds what the pattern
 * /"(?:timestamp|startedAt|startTime|ts)"\s*:\s*(\d{13})\b/g finds, by searching for each key.
 */
export function epochTimestampsIn(text: string): number[] {
  const found: number[] = [];
  for (const key of EPOCH_KEYS) {
    for (let at = text.indexOf(key); at >= 0; at = text.indexOf(key, at + 1)) {
      let i = skipSpace(text, at + key.length);
      if (text[i] !== ":") continue;
      i = skipSpace(text, i + 1);
      if (!digitsAt(text, i, 13)) continue;
      const next = text.charCodeAt(i + 13);
      // The number must end there: no further digit, letter or underscore.
      if ((next >= 48 && next <= 57) || (next >= 65 && next <= 90) || (next >= 97 && next <= 122) || next === 95) continue;
      found.push(Number(text.slice(i, i + 13)));
    }
  }
  return found;
}

function fileHasTimestampSince(filePath: string, sizeBytes: number, sinceMs: number): boolean {
  if (sizeBytes <= 0) return false;
  const CHUNK = 128 * 1024;
  const MAX_SCAN = 4 * 1024 * 1024;
  let fd = -1;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(Math.min(sizeBytes, CHUNK));
    let end = sizeBytes;
    let scanned = 0;
    while (end > 0 && scanned < MAX_SCAN) {
      const start = Math.max(0, end - CHUNK);
      const len = end - start;
      const bytes = readSync(fd, buf, 0, len, start);
      if (bytes <= 0) break;
      const text = buf.toString("utf8", 0, bytes);
      let sawAnyTs = false;
      for (const stamp of isoTimestampsIn(text)) {
        const ms = Date.parse(stamp);
        if (!Number.isFinite(ms)) continue;
        sawAnyTs = true;
        if (ms >= sinceMs) return true;
      }
      for (const ms of epochTimestampsIn(text)) {
        sawAnyTs = true;
        if (ms >= sinceMs) return true;
      }
      // Append-only transcripts are chronological: once we see timestamps in this tail window and
      // none are >= sinceMs, older chunks cannot be newer. Only step backwards over timestamp-free
      // blobs (such as a >128 KiB trailing tool result).
      if (sawAnyTs) return false;
      scanned += bytes;
      // Overlap slightly so a timestamp straddling the 128 KiB boundary is never split.
      end = start > 0 ? start + 64 : 0;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

const CODEX_SPAWN_PARENT = /"thread_spawn"\s*:\s*\{\s*"parent_thread_id"\s*:\s*"([^"]{1,200})"/;

/**
 * The spawning thread of a Codex subagent rollout, from the first line's `session_meta.source`. Codex writes `source`
 * within the first kilobyte, before the long instructions, so 4 KiB is read; a rollout whose meta puts it later is
 * still recognised when its label is read.
 */
function codexSpawnParent(path: string): string | undefined {
  let head: string;
  try {
    head = readWindow(path, 4 * 1024, false);
  } catch {
    return undefined;
  }
  const nl = head.indexOf("\n");
  const first = nl >= 0 ? head.slice(0, nl) : head;
  if (!first.includes('"session_meta"')) return undefined;
  const m = CODEX_SPAWN_PARENT.exec(first);
  return m && m[1] ? preview(m[1], 200) : undefined;
}

export function discoverLocalSessions(options: DiscoverLocalSessionsOptions = {}): DiscoveredSession[] {
  const home = options.home ?? process.env.HOME ?? homedir();
  const claudeConfig = options.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR;
  const codexHome = options.codexHome ?? process.env.CODEX_HOME;
  const geminiHome = options.geminiHome ?? process.env.GEMINI_HOME;
  const geminiCliHome = options.geminiCliHome ?? process.env.GEMINI_CLI_HOME;
  const seen = new Set<string>();
  const found: DiscoveredSession[] = [];

  function scan(root: string, kind: DiscoveredSession["kind"], depth: number, exactName?: string): void {
    let directory: string;
    try {
      directory = realpathSync(root);
    } catch {
      return;
    }
    if (seen.has(directory)) return;
    seen.add(directory);
    for (const name of entries(directory)) {
      const path = join(directory, name);
      try {
        const stat = statSync(path);
        if (stat.isDirectory() && depth > 0) {
          scan(path, kind, depth - 1, exactName);
          continue;
        }
        if (!stat.isFile()) continue;
        if (exactName) {
          if (name !== exactName) continue;
        } else if (kind === "gemini") {
          if (!name.startsWith("session-") || !name.endsWith(".json")) continue;
        } else {
          const suffix = kind === "vrel" ? ".vrel.json" : ".jsonl";
          if (!name.endsWith(suffix) || (kind === "codex" && !name.startsWith("rollout-"))) continue;
        }
        const canonical = realpathSync(path);
        if (seen.has(canonical)) continue;
        seen.add(canonical);
        const id = exactName === "transcript.jsonl"
          ? basename(dirname(dirname(dirname(canonical)))) || "antigravity"
          : name.replace(/\.(?:vrel\.json|jsonl|json)$/, "");
        const session: DiscoveredSession = {
          id, kind, agent: sessionAgent(kind, canonical), label: "", path: canonical, mtimeMs: stat.mtimeMs, sizeBytes: stat.size,
        };
        if (kind === "claude" && name.startsWith("agent-") && basename(dirname(canonical)) === "subagents") {
          const parent = basename(dirname(dirname(canonical)));
          if (parent) session.parentSessionId = parent;
        } else if (kind === "codex") {
          const parent = codexSpawnParent(canonical);
          if (parent) session.parentSessionId = parent;
        }
        found.push(session);
      } catch {
        // Skip unreadable or concurrently removed entries.
      }
    }
  }

  /**
   * Gemini CLI chats under `<root>/tmp/<project>/chats/`: `session-*.jsonl` (and the legacy `session-*.json`, dropped
   * when Gemini CLI has copied it to a `.jsonl` of the same name on resume), and subagents in `chats/<parent id>/`.
   */
  function scanGeminiCli(tmpRoot: string): void {
    let directory: string;
    try {
      directory = realpathSync(tmpRoot);
    } catch {
      return;
    }
    if (seen.has(directory)) return;
    seen.add(directory);
    for (const project of entries(directory)) {
      const chats = join(directory, project, "chats");
      addGeminiChats(chats, undefined);
      for (const name of entries(chats)) {
        try {
          if (statSync(join(chats, name)).isDirectory()) addGeminiChats(join(chats, name), name);
        } catch {
          // Skip concurrently removed entries.
        }
      }
    }
  }

  function addGeminiChats(directory: string, parent: string | undefined): void {
    const names = entries(directory);
    const present = new Set(names);
    for (const name of names) {
      const jsonl = name.endsWith(".jsonl");
      if (!jsonl && !name.endsWith(".json")) continue;
      if (!jsonl && present.has(name + "l")) continue;
      // Main sessions are always `session-*`; a subagent's file, named by its id, lives in its parent's folder.
      if (parent === undefined && !name.startsWith("session-")) continue;
      const path = join(directory, name);
      try {
        const stat = statSync(path);
        if (!stat.isFile()) continue;
        const canonical = realpathSync(path);
        if (seen.has(canonical)) continue;
        seen.add(canonical);
        const session: DiscoveredSession = {
          id: geminiCliSessionId(canonical) || name.replace(/\.jsonl?$/, ""),
          kind: "gemini", agent: "gemini-cli", label: "", path: canonical, mtimeMs: stat.mtimeMs, sizeBytes: stat.size,
        };
        if (parent) session.parentSessionId = preview(parent, 200);
        found.push(session);
      } catch {
        // Skip unreadable or concurrently removed entries.
      }
    }
  }

  for (const name of entries(home)) {
    if (!name.startsWith(".claude")) continue;
    try {
      if (statSync(resolve(home, name)).isDirectory()) {
        scan(resolve(home, name, "projects"), "claude", 4);
      }
    } catch {
      // Skip unreadable or concurrently removed home entries.
    }
  }
  if (claudeConfig) scan(resolve(claudeConfig, "projects"), "claude", 4);
  scan(resolve(home, ".codex", "sessions"), "codex", 3);
  if (codexHome) scan(resolve(codexHome, "sessions"), "codex", 3);

  // Google Antigravity / Neon (T3 Code provider dirs, Antigravity CLI, Antigravity IDE) & Gemini CLI
  const t3ProvidersDir = resolve(home, ".t3", "userdata", "providers");
  for (const prov of entries(t3ProvidersDir)) {
    if (!prov.startsWith("antigravity")) continue;
    const provPath = resolve(t3ProvidersDir, prov);
    for (const account of entries(provPath)) {
      scan(resolve(provPath, account, "antigravity-acp", "brain"), "gemini", 3, "transcript.jsonl");
    }
  }
  // Gemini CLI keeps its data in $GEMINI_CLI_HOME/.gemini when set, else ~/.gemini; on macOS under its sandbox-exec
  // sandbox, in ~/.cache/.gemini. Each folder is read once (scan and scanGeminiCli skip a folder already seen).
  const gemRoots = [resolve(home, ".gemini")];
  if (geminiCliHome) gemRoots.push(resolve(geminiCliHome, ".gemini"));
  if (process.platform === "darwin") gemRoots.push(resolve(home, ".cache", ".gemini"));
  if (geminiHome) gemRoots.push(resolve(geminiHome));
  for (const gemRoot of gemRoots) {
    scan(resolve(gemRoot, "antigravity", "brain"), "gemini", 3, "transcript.jsonl");
    scan(resolve(gemRoot, "antigravity-cli", "brain"), "gemini", 3, "transcript.jsonl");
    scanGeminiCli(resolve(gemRoot, "tmp"));
  }

  scan(resolve(home, ".vrel", "sessions"), "vrel", 0);
  const sinceMs = options.sinceMs ?? 0;
  const filtered = sinceMs > 0
    ? found.filter((s) => s.mtimeMs >= sinceMs || fileHasTimestampSince(s.path, s.sizeBytes, sinceMs))
    : found;
  filtered.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const limit = options.limit === undefined ? 25 : options.limit;
  const sliced = limit > 0 ? filtered.slice(0, limit) : filtered;
  const chosen = options.select ? options.select(sliced) : sliced;
  return chosen.map((session) => {
    populateSessionMeta(session);
    return session;
  });
}

interface Usage {
  uncachedInputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
  /** Undefined when the provider gave no per-TTL breakdown. */
  cacheWrite5mTokens?: number;
  outputTokens: number;
  thinkingTokens: number;
}

interface LocalTool {
  id: string;
  name: string;
  args: string;
  argsHash?: string;
  started?: number;
  ended?: number;
  result: string;
  failed: boolean;
  /** Length of the whole argument text, for context sizing. */
  argChars: number;
  /** The shell command, when the call ran one: whole, for the expected-exit rule (isAnswerExit). */
  command?: string;
  /** Exit status the transcript recorded for the call, when it recorded one. */
  exitCode?: number;
}

interface Draft {
  id: string;
  model: string;
  started?: number;
  first?: number;
  ended?: number;
  messages: WireMessage[];
  tools: Map<string, LocalTool>;
  usage?: Usage;
  usageCost?: number;
  /** Compaction recorded after the previous model call: its trigger ("auto", "manual") or "". */
  compactedBefore?: string;
  /** This model call is the compaction request itself. */
  compactionRequest?: boolean;
  /** The compaction before this call was automatic, at this many tokens (Claude Code's compactMetadata.preTokens). */
  autoCompactAt?: number;
  /** Prefix parts the client reported as changed for this request. */
  clientChanges?: string[];
  /** The provider's cache-miss reason for this request (Claude Code records Anthropic's cache diagnostics). */
  reportedMiss?: ReportedCacheMiss;
  /** What came in last before this request: a user prompt, or a tool result or task notification. */
  resumedBy?: "user" | "agent";
  version?: string;
  effort?: string;
  /** Reasoning effort the harness re-sent as a configuration item before this call. */
  reconfiguredEffort?: string;
  /** Codex: the step has assistant text or reasoning, tracked even when statsOnly drops the messages so
   * both load modes split and number steps the same way. */
  replied?: boolean;
  assistantText?: boolean;
  /** Sizes of what was appended to the prompt before this request (no text kept). */
  ctxInput: SizeEntry[];
  /** Sizes of this response's visible output. */
  ctxOutput: SizeEntry[];
  /** Claude: system prompt and tool definition sizes recorded for this request. */
  ctxStartup?: SizeEntry[];
}

function timestamp(value: unknown): number | undefined {
  const result = Date.parse(string(value));
  return Number.isFinite(result) ? result : undefined;
}

function draft(id: string, model: string, started: number | undefined): Draft {
  return { id, model, started, messages: [], tools: new Map<string, LocalTool>(), ctxInput: [], ctxOutput: [] };
}

const TRUNCATED_RE = /<truncated (\d+) bytes>/g;

/** Text length with the bytes Antigravity cut out (`<truncated N bytes>`) added back. */
function fullLength(text: string): number {
  let length = text.length;
  if (text.indexOf("<truncated ") < 0) return length;
  TRUNCATED_RE.lastIndex = 0;
  for (let m = TRUNCATED_RE.exec(text); m; m = TRUNCATED_RE.exec(text)) length += Number(m[1]) - m[0].length;
  return length;
}

/** Characters of text and number of images in a message or tool-result content value, without joining it. */
function contentSize(value: unknown, truncated = false): { chars: number; images: number } {
  if (typeof value === "string") return { chars: truncated ? fullLength(value) : value.length, images: 0 };
  let chars = 0;
  let images = 0;
  if (!Array.isArray(value)) {
    if (value === undefined || value === null) return { chars, images };
    return { chars: jsonLength(value), images };
  }
  const list = array(value);
  for (let i = 0; i < list.length; i++) {
    const part = object(list[i]);
    const type = string(part.type);
    if (type === "image" || type === "input_image" || type === "image_url") {
      images += 1;
      continue;
    }
    if (typeof part.text === "string") chars += truncated ? fullLength(part.text) : part.text.length;
    else if (type === "tool_reference" || type === "document" || part.content !== undefined) {
      const inner = contentSize(part.content, truncated);
      chars += inner.chars;
      images += inner.images;
    }
  }
  return { chars, images };
}

/** Length of JSON.stringify(value) for parsed JSON, without building the string (tool schemas are large and frequent). */
function jsonLength(value: unknown): number {
  if (typeof value === "string") return jsonStringLength(value);
  if (typeof value === "number") return Number.isFinite(value) ? String(value).length : 4;
  if (typeof value === "boolean") return value ? 4 : 5;
  if (value === null || value === undefined) return 4;
  if (Array.isArray(value)) {
    const list = array(value);
    let length = 2 + Math.max(0, list.length - 1);
    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      length += entry === undefined ? 4 : jsonLength(entry);
    }
    return length;
  }
  if (typeof value !== "object") return 0;
  const row = object(value);
  let length = 2;
  let fields = 0;
  for (const key in row) {
    const entry = row[key];
    if (entry === undefined || typeof entry === "function") continue;
    length += jsonStringLength(key) + 1 + jsonLength(entry);
    fields += 1;
  }
  return length + Math.max(0, fields - 1);
}

function jsonStringLength(text: string): number {
  let length = text.length + 2;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 34 || c === 92 || c === 8 || c === 9 || c === 10 || c === 12 || c === 13) length += 1;
    else if (c < 32) length += 5;
  }
  return length;
}

function pushSize(list: SizeEntry[], entry: SizeEntry): void {
  const images = entry.images ?? 0;
  if (images > 0 && entry.source !== "image") {
    // Images inside a tool result or message are their own category, named after the tool that returned them.
    list.push({ source: "image", name: entry.name, chars: 0, images, args: undefined });
    if (entry.chars > 0) list.push({ source: entry.source, name: entry.name, chars: entry.chars, images: undefined, args: entry.args });
    return;
  }
  if (entry.chars > 0 || images > 0) list.push(entry);
}

function fileName(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] || path;
}

/** Claude: system prompt and tool definitions (built-in, or grouped by MCP server), from a shape or snapshot record. */
function claudeStartupSizes(system: unknown, tools: unknown): SizeEntry[] {
  const out: SizeEntry[] = [];
  let systemChars = 0;
  for (const part of array(system)) {
    if (typeof part === "string") systemChars += part.length;
    else systemChars += string(object(part).text).length;
  }
  if (systemChars > 0) out.push({ source: "system", chars: systemChars });
  const groups = new Map<string, number>();
  for (const value of array(tools)) {
    const tool = object(value);
    // Deferred tools are sent as a name in a listing, not as a definition.
    if (tool.defer_loading === true) continue;
    const name = string(tool.name);
    const group = toolDefGroup(name);
    groups.set(group, (groups.get(group) ?? 0) + jsonLength(value));
  }
  for (const [group, chars] of groups) out.push({ source: "toolDefs", name: group, chars });
  return out;
}

/** Claude: every tool definition's size by name, deferred ones included, for tools loaded on demand. */
function recordToolDefs(tools: unknown, defs: Map<string, number>): void {
  for (const value of array(tools)) {
    const name = string(object(value).name);
    if (name && !defs.has(name)) defs.set(name, jsonLength(value));
  }
}

/** The tool definition group of a tool name: `built-in`, or the MCP server. */
function toolDefGroup(name: string): string {
  return name.startsWith("mcp__") ? name.split("__")[1] || "mcp" : "built-in";
}

/** Claude attachment rows that carry a rendered form are part of the prompt. */
function claudeAttachmentSizes(row: Row, attachment: Row, list: SizeEntry[]): void {
  let rendered = 0;
  const parts = array(row.rendered);
  for (let i = 0; i < parts.length; i++) {
    const content = object(parts[i]).content;
    rendered += typeof content === "string" ? content.length : contentSize(content).chars;
  }
  if (rendered <= 0) return;
  const kind = string(attachment.type) || "attachment";
  if (kind === "queued_command") {
    list.push({ source: "prompt", chars: rendered });
    return;
  }
  if (kind === "instructions" || kind === "nested_memory") {
    const files = array(attachment.files);
    const sized: Array<{ name: string; path: string; chars: number }> = [];
    let total = 0;
    for (const value of files) {
      const file = object(value);
      const chars = contentSize(file.content).chars;
      if (chars <= 0) continue;
      const path = string(file.path);
      sized.push({ name: fileName(path) || "memory", path, chars });
      total += chars;
    }
    if (sized.length === 0) {
      const path = string(attachment.path);
      list.push({ source: "memory", name: path ? fileName(path) : "memory", chars: rendered, path: path || undefined });
      return;
    }
    // The rendered block wraps every file; split it in proportion to each file's own length.
    for (const file of sized) list.push({ source: "memory", name: file.name, chars: (rendered * file.chars) / total, path: file.path || undefined });
    return;
  }
  list.push({ source: "injected", name: kind, chars: rendered });
}

function addMessage(turn: Draft, message: WireMessage): void {
  if (turn.messages.length < MAX_MESSAGES) turn.messages.push(message);
}

function toolCall(id: string, name: string, args: unknown, started: number | undefined, statsOnly = false): LocalTool {
  // Stats scans keep a short argument plus a hash of the call's signature (callSignature) so long distinct calls
  // never collide, while retries of the same command with different timeout/options still group together.
  const raw = wireText(args);
  const limit = statsOnly ? 300 : MAX_PREVIEW;
  const signature = callSignature(raw) || raw;
  const argsHash = raw.length > limit || signature.length > limit
    ? createHash("sha256").update(signature).digest("hex").slice(0, 16)
    : undefined;
  return {
    id, name: preview(name, 160), args: preview(raw, limit), argsHash, started, result: "", failed: false, argChars: raw.length,
    command: shellCommandOf(raw), exitCode: undefined,
  };
}

function claudeUsage(raw: Row): Usage {
  const cachedTokens = count(raw.cache_read_input_tokens) ?? 0;
  const cacheWriteTokens = count(raw.cache_creation_input_tokens) ?? 0;
  const creation = object(raw.cache_creation);
  return {
    cachedTokens,
    cacheWriteTokens,
    cacheWrite1hTokens: count(creation.ephemeral_1h_input_tokens) ?? 0,
    cacheWrite5mTokens: count(creation.ephemeral_5m_input_tokens),
    uncachedInputTokens: (count(raw.input_tokens) ?? 0) + cacheWriteTokens,
    outputTokens: count(raw.output_tokens) ?? 0,
    thinkingTokens: count(object(raw.output_tokens_details).thinking_tokens) ?? 0,
  };
}

function readClaude(eachLine: EachLine, statsOnly = false): Draft[] {
  const turns = new Map<string, Draft>();
  const calls = new Map<string, LocalTool>();
  const blocks = new Map<string, Map<string, number>>();
  const sizedBlocks = new Map<string, Set<number>>();
  const sizedCalls = new Set<string>();
  let prompt = "";
  let promptAt: number | undefined;
  let compactedBefore: string | undefined;
  let autoCompactAt: number | undefined;
  let clientChanges: string[] | undefined;
  let resumedBy: "user" | "agent" | undefined;
  // Sizes appended since the last request, and the system prompt and tools the next request is sent with.
  let pendingSizes: SizeEntry[] = [];
  const shapes = new Map<string, SizeEntry[]>();
  // Every tool definition the shapes and snapshots list, by name: a tool_reference loads one into the prompt.
  const toolDefs = new Map<string, number>();
  let shape: SizeEntry[] | undefined;
  let snapshot: SizeEntry[] | undefined;
  eachLine((line) => {
    const row = object(parseJson(line));
    const at = timestamp(row.timestamp);
    const message = object(row.message);
    if (row.type === "system" && row.subtype === "compact_boundary") {
      const meta = object(row.compactMetadata);
      compactedBefore = string(meta.trigger);
      autoCompactAt = compactedBefore === "auto" ? count(meta.preTokens) : undefined;
      return;
    }
    if (row.type === "api-request-shape") {
      const body = object(row.shape);
      const sizes = claudeStartupSizes(body.system, body.tools);
      shapes.set(string(row.shapeHash), sizes);
      recordToolDefs(body.tools, toolDefs);
      shape = sizes;
      return;
    }
    if (row.type === "api-request") {
      shape = shapes.get(string(row.shapeHash)) ?? shape;
      return;
    }
    if (row.type === "attachment") {
      const attachment = object(row.attachment);
      if (row.rendered !== undefined) claudeAttachmentSizes(row, attachment, pendingSizes);
      if (attachment.type === "prompt_snapshot" && attachment.tools !== undefined) {
        snapshot = claudeStartupSizes(attachment.systemPrompt, attachment.tools);
        recordToolDefs(attachment.tools, toolDefs);
      }
      if (attachment.type === "thinking_drop") {
        const kinds = object(attachment.clientChange).kinds;
        const list = (Array.isArray(kinds) ? array(kinds).map(string) : string(kinds).split(","))
          .map((kind) => kind.trim()).filter((kind) => kind && kind !== "none");
        if (list.length > 0) clientChanges = list;
      }
      return;
    }
    if (row.type === "user" && row.isCompactSummary === true) {
      compactedBefore ??= "";
      promptAt = at;
      pushSize(pendingSizes, { source: "compaction", chars: contentSize(message.content).chars });
      return;
    }
    if (row.type === "user") {
      const notification = string(object(row.origin).kind) === "task-notification" ||
        (typeof message.content === "string" && message.content.startsWith("<task-notification>"));
      const toolResults = array(message.content).some((entry) => object(entry).type === "tool_result");
      if (notification || toolResults) resumedBy = "agent";
      else if (row.isMeta !== true) resumedBy = "user";
      if (typeof message.content === "string") {
        pushSize(pendingSizes, { source: row.isMeta === true ? "injected" : "prompt", name: row.isMeta === true ? "meta" : undefined, chars: message.content.length });
      } else {
        for (const entry of array(message.content)) {
          const part = object(entry);
          const type = string(part.type);
          if (type === "tool_result") {
            const size = contentSize(part.content);
            const call = calls.get(string(part.tool_use_id));
            pushSize(pendingSizes, { source: "toolResult", name: call?.name || "tool", chars: size.chars, images: size.images || undefined, args: call?.args });
            // A tool_reference (ToolSearch) loads that tool's definition into the prompt; the transcript has no text
            // for it, so it is sized from the definition in the shape or snapshot. A tool the transcript never listed
            // stays unsized, and its tokens end up in the step's unattributed remainder.
            if (Array.isArray(part.content)) {
              for (const ref of array(part.content)) {
                const r = object(ref);
                if (r.type !== "tool_reference") continue;
                const tool = string(r.tool_name);
                const defChars = toolDefs.get(tool);
                if (defChars) pushSize(pendingSizes, { source: "toolDefs", name: toolDefGroup(tool), chars: defChars });
              }
            }
          } else if (type === "image") {
            pushSize(pendingSizes, { source: "image", chars: 0, images: 1 });
          } else if (typeof part.text === "string") {
            pushSize(pendingSizes, { source: row.isMeta === true ? "injected" : "prompt", name: row.isMeta === true ? "meta" : undefined, chars: part.text.length });
          }
        }
      }
      if (statsOnly) {
        if (typeof message.content === "string") {
          if (message.content.length > 0) promptAt = at;
        } else {
          for (const entry of array(message.content)) {
            const part = object(entry);
            if (string(part.text) || string(part.thinking)) {
              promptAt = at;
              break;
            }
          }
        }
      } else {
        const nextPrompt = contentText(message.content);
        if (nextPrompt) {
          prompt = nextPrompt;
          promptAt = at;
        }
      }
      for (const entry of array(message.content)) {
        const block = object(entry);
        if (block.type !== "tool_result") continue;
        const call = calls.get(string(block.tool_use_id));
        if (!call) continue;
        call.ended = at;
        call.failed = block.is_error === true;
        if (!statsOnly || call.failed) call.result = contentText(block.content, call.failed);
        if (call.failed) call.exitCode = exitCodeInOutput(call.result);
        promptAt = at;
      }
      return;
    }
    const id = string(message.id);
    const model = string(message.model);
    if (row.type !== "assistant" || !id || !model || model === "<synthetic>") return;
    let turn = turns.get(id);
    let seen = blocks.get(id);
    let sized = sizedBlocks.get(id);
    if (!turn || !seen || !sized) {
      turn = draft(id, preview(model, 160), promptAt);
      turn.first = at;
      promptAt = undefined;
      turn.compactedBefore = compactedBefore;
      turn.autoCompactAt = autoCompactAt;
      turn.clientChanges = clientChanges;
      turn.resumedBy = resumedBy;
      turn.version = string(row.version) || undefined;
      compactedBefore = undefined;
      autoCompactAt = undefined;
      clientChanges = undefined;
      resumedBy = undefined;
      turn.ctxInput = pendingSizes;
      pendingSizes = [];
      turn.ctxStartup = shape ?? snapshot;
      if (prompt) addMessage(turn, { role: "user", label: "User", content: prompt });
      turns.set(id, turn);
      seen = new Map<string, number>();
      blocks.set(id, seen);
      sized = new Set<number>();
      sizedBlocks.set(id, sized);
    }
    turn.ended = at ?? turn.ended;
    if (message.usage !== undefined && message.usage !== null) turn.usage = claudeUsage(object(message.usage));
    const missReason = object(object(message.diagnostics).cache_miss_reason);
    if (typeof missReason.type === "string" && missReason.type) {
      turn.reportedMiss = { type: missReason.type, missedTokens: count(missReason.cache_missed_input_tokens) };
    }
    const parts = array(message.content);
    for (let i = 0; i < parts.length; i++) {
      const block = object(parts[i]);
      if (block.type === "tool_use") {
        const callId = string(block.id);
        if (callId && !sizedCalls.has(callId)) {
          sizedCalls.add(callId);
          const call = turn.tools.get(callId) ?? toolCall(callId, string(block.name), block.input, at, statsOnly);
          if (!turn.tools.has(callId) && turn.tools.size < MAX_MESSAGES) turn.tools.set(callId, call);
          calls.set(callId, call);
          pushSize(turn.ctxOutput, { source: "toolCall", name: call.name, chars: call.argChars, args: call.args });
        }
        continue;
      }
      const type = string(block.type);
      if (type === "text" || type === "thinking") {
        const length = type === "thinking" ? string(block.thinking).length : string(block.text).length;
        const blockIndex = count(row.apiBlockIndex);
        // A streamed message is written again as it grows; size each block once (numeric keys, no string per row).
        const slot = blockIndex === undefined ? -(length * 4096 + i) - 1 : blockIndex + i;
        const sizeKey = type === "thinking" ? slot * 2 + 1 : slot * 2;
        if (length > 0 && !sized.has(sizeKey)) {
          sized.add(sizeKey);
          turn.ctxOutput.push({ source: type === "thinking" ? "thinking" : "reply", chars: length });
        }
      }
      if (statsOnly) continue;
      const blockText = preview(type === "thinking" ? string(block.thinking) : string(block.text));
      if (!blockText || (type !== "thinking" && type !== "text")) continue;
      const blockIndex = count(row.apiBlockIndex);
      const key = type + ":" + (blockIndex === undefined ? blockText : String(blockIndex + i));
      const stored = seen.get(key);
      const wire: WireMessage = type === "thinking"
        ? { role: "assistant", label: "Thinking", content: "", thinking: blockText }
        : { role: "assistant", label: "Assistant", content: blockText };
      if (stored !== undefined) {
        turn.messages[stored] = wire;
      } else if (turn.messages.length < MAX_MESSAGES) {
        seen.set(key, turn.messages.length);
        addMessage(turn, wire);
      }
    }
  });
  return Array.from(turns.values());
}

function codexUsage(raw: Row, includesReasoning: boolean): Usage {
  const input = count(raw.input_tokens) ?? 0;
  const cachedTokens = Math.min(input, count(raw.cached_input_tokens) ?? 0);
  const uncachedInputTokens = input - cachedTokens;
  const thinkingTokens = count(raw.reasoning_output_tokens) ?? 0;
  return {
    uncachedInputTokens,
    cachedTokens,
    cacheWriteTokens: Math.min(uncachedInputTokens, count(raw.cache_write_input_tokens) ?? 0),
    cacheWrite1hTokens: 0,
    outputTokens: (count(raw.output_tokens) ?? 0) + (includesReasoning ? 0 : thinkingTokens),
    thinkingTokens,
  };
}

function addUsage(turn: Draft, usage: Usage, model: string): void {
  turn.usageCost = (turn.usageCost ?? 0) + estimateTurnCost(model, usage);
  const prior = turn.usage;
  turn.usage = prior ? {
    uncachedInputTokens: prior.uncachedInputTokens + usage.uncachedInputTokens,
    cachedTokens: prior.cachedTokens + usage.cachedTokens,
    cacheWriteTokens: prior.cacheWriteTokens + usage.cacheWriteTokens,
    cacheWrite1hTokens: 0,
    outputTokens: prior.outputTokens + usage.outputTokens,
    thinkingTokens: prior.thinkingTokens + usage.thinkingTokens,
  } : usage;
}

function codexItem(turn: Draft, row: Row, at: number | undefined, aliases: Map<string, LocalTool>, statsOnly = false): void {
  const type = string(row.type);
  if (type === "custom_tool_call" || type === "function_call") {
    const id = string(row.call_id) || string(row.id);
    if (id && !turn.tools.has(id) && turn.tools.size < MAX_MESSAGES) {
      const name = string(row.name);
      const namespace = string(row.namespace);
      const call = toolCall(id, namespace && !name.startsWith("mcp__") ? namespace + "." + name : name, row.arguments ?? row.input, at, statsOnly);
      pushSize(turn.ctxOutput, { source: "toolCall", name: call.name, chars: call.argChars, args: call.args });
      turn.tools.set(id, call);
      aliases.set(id, call);
      const itemId = string(row.id);
      if (itemId) aliases.set(itemId, call);
    }
  } else if (type === "custom_tool_call_output" || type === "function_call_output") {
    const call = aliases.get(string(row.call_id));
    if (call) {
      call.ended ??= at;
      const wasFailed = call.failed;
      const outputFailed = row.is_error === true || codexOutputFailed(row.output);
      if (outputFailed) call.failed = true;
      call.exitCode = codexExitCode(row.output) ?? call.exitCode;
      if (!statsOnly || call.failed) {
        // Preserve an earlier failure's stderr if a later neutral wrapper output arrives.
        if (!(wasFailed && !outputFailed && call.result)) {
          const raw = typeof row.output === "string" ? row.output : wireText(row.output);
          call.result = call.failed ? errorPreview(raw) : preview(raw);
        }
      }
    }
  } else if (type === "message") {
    const role = row.role;
    if (role !== "user" && role !== "assistant") return;
    const content = contentText(row.content);
    if (content && !statsOnly) addMessage(turn, { role, label: role === "user" ? "User" : "Assistant", content });
    if (role === "assistant") pushSize(turn.ctxOutput, { source: "reply", chars: contentSize(row.content).chars });
    if (role === "assistant") {
      turn.first ??= at;
      if (content) turn.replied = turn.assistantText = true;
    }
  } else if (type === "reasoning") {
    const thinking = contentText(row.summary) || contentText(row.content);
    if (thinking) {
      turn.replied = true;
      if (!statsOnly) addMessage(turn, { role: "assistant", label: "Thinking", content: "", thinking });
    }
    turn.first ??= at;
  }
}

function codexItemOutput(item: Row): unknown {
  if (item.result !== undefined && item.result !== null) return item.result;
  if (item.aggregated_output !== undefined && item.aggregated_output !== null) return item.aggregated_output;
  const parts: string[] = [];
  if (typeof item.stdout === "string" && item.stdout.length > 0) parts.push(item.stdout);
  if (typeof item.stderr === "string" && item.stderr.length > 0) parts.push(item.stderr);
  if (parts.length > 0) return parts.join("\n");
  return item.stdout ?? item.stderr ?? undefined;
}

function codexToolTiming(turn: Draft, row: Row, aliases: Map<string, LocalTool>): void {
  const item = object(row.item);
  const callId = string(item.call_id) || string(row.call_id);
  const itemId = string(item.id) || string(row.item_id);
  let tool = aliases.get(callId) ?? aliases.get(itemId);
  if (!tool) {
    // Some runtimes emit independent timed desktop/CLI items with their own IDs.
    const type = string(item.type);
    const id = callId || itemId;
    if (!id || turn.tools.size >= MAX_MESSAGES) return;
    let name = "";
    if (type === "McpToolCall") name = "mcp__" + string(item.server) + "__" + string(item.tool);
    else if (type === "CommandExecution" || type === "FileChange" || type === "ImageView") name = type;
    if (!name) return;
    tool = toolCall(id, name, item.arguments ?? item.command, undefined);
    const output = codexItemOutput(item);
    if (output !== undefined) tool.result = preview(wireText(output));
    turn.tools.set(id, tool);
    aliases.set(id, tool);
  }
  tool.started = count(row.started_at_ms) ?? count(item.started_at_ms) ?? tool.started;
  tool.ended = count(row.completed_at_ms) ?? count(item.completed_at_ms) ?? tool.ended;
  const status = string(item.status);
  const exitCode = signedExitCode(item.exit_code) ?? signedExitCode(row.exit_code);
  if (exitCode !== undefined) tool.exitCode = exitCode;
  if (status === "failed" || status === "declined" || status === "error" || (exitCode !== undefined && exitCode !== 0)) {
    tool.failed = true;
    const output = codexItemOutput(item);
    if (output !== undefined) tool.result = errorPreview(wireText(output));
  }
}

function signedExitCode(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Exit status in a Codex tool output: a JSON `exit_code`, or an "exited with code N" header line. */
function codexExitCode(output: unknown): number | undefined {
  const fromObject = (o: Row): number | undefined =>
    signedExitCode(o.exit_code) ?? signedExitCode(o.exitCode) ?? signedExitCode(object(o.metadata).exit_code);
  if (output && typeof output === "object") return fromObject(object(output));
  if (typeof output !== "string") return undefined;
  const trimmed = output.trim();
  if (trimmed.startsWith("{")) {
    const code = fromObject(object(parseJson(trimmed)));
    if (code !== undefined) return code;
  }
  return exitCodeInOutput(trimmed);
}

/** Exit status from the header lines of a tool result (before any Output:/Stdout: marker), as the agents print it. */
function exitCodeInOutput(text: string): number | undefined {
  const lines = text.split(/\r?\n/, 8);
  for (const raw of lines) {
    const line = raw.trim();
    if (/^(?:final\s+)?(?:output|stdout|stderr)\s*:/i.test(line)) break;
    const m = /^(?:(?:process|command)\s+exited\s+with\s+code|exit\s+code\s*:?)\s*(-?\d+)\b/i.exec(line);
    if (m && m[1] !== undefined) return Number(m[1]);
  }
  return undefined;
}

function codexOutputFailed(output: unknown): boolean {
  const checkObj = (o: Row): boolean => {
    if (o.success === false || o.is_error === true) return true;
    const code = signedExitCode(o.exit_code) ?? signedExitCode(o.exitCode) ?? signedExitCode(object(o.metadata).exit_code);
    return code !== undefined && code !== 0;
  };
  if (output && typeof output === "object") {
    return checkObj(object(output));
  }
  if (typeof output !== "string") return false;
  const trimmed = output.trim();
  if (trimmed.startsWith("{")) {
    const parsed = object(parseJson(trimmed));
    if (checkObj(parsed)) return true;
  }
  // Inspect only header lines before the first Output:/Final output:/Stdout:/Stderr: marker.
  const lines = trimmed.split(/\r?\n/);
  for (let i = 0; i < Math.min(lines.length, 8); i++) {
    const line = lines[i]!.trim();
    if (/^(?:final\s+)?(?:output|stdout|stderr)\s*:/i.test(line)) break;
    const exitMatch = /^(?:(?:process|command)\s+exited\s+with\s+code|exit\s+code\s*:?)\s*(-?\d+)\b/i.exec(line);
    if (exitMatch && exitMatch[1] !== undefined) {
      return Number(exitMatch[1]) !== 0;
    }
    if (/^script\s+failed\b/i.test(line)) return true;
  }
  return false;
}

function readCodex(eachLine: EachLine, statsOnly = false): { drafts: Draft[]; contextWindow?: number } {
  const turns: Draft[] = [];
  const aliases = new Map<string, LocalTool>();
  const toolOwners = new Map<string, Draft>();
  const recorded = new Set<string>();
  let turn: Draft | undefined;
  let taskId = "";
  let stepIndex = 0;
  let stepHasRecord = false;
  let model = "";
  let contextWindow: number | undefined;
  let lastTotal = "";
  let stepStartAt: number | undefined;
  let pendingUser: WireMessage | undefined;
  let lineOffset = 0;
  let effort = "";
  let compactedBefore: string | undefined;
  let reconfiguredEffort: string | undefined;
  let pendingSizes: SizeEntry[] = [];
  let resumedBy: "user" | "agent" | undefined;

  function flushTurn(): void {
    if (!turn) return;
    if (turn.usage || turn.tools.size || turn.replied || turn.messages.some((message) => message.role === "assistant")) {
      turns.push(turn);
    }
    turn = undefined;
    stepHasRecord = false;
  }

  function ensureStep(at: number | undefined, explicitId?: string): Draft {
    if (!turn) {
      stepIndex += 1;
      // The response id when the transcript records one; otherwise the byte offset of the step's first record, which
      // is the same in a read of the whole file and in a window read from its end.
      const baseId = explicitId || `codex@${lineOffset}`;
      turn = draft(baseId, model, stepStartAt ?? at);
      turn.effort = effort;
      turn.compactedBefore = compactedBefore;
      turn.reconfiguredEffort = reconfiguredEffort;
      turn.resumedBy = resumedBy;
      compactedBefore = undefined;
      reconfiguredEffort = undefined;
      resumedBy = undefined;
      turn.ctxInput = pendingSizes;
      pendingSizes = [];
      if (pendingUser) {
        addMessage(turn, pendingUser);
        pendingUser = undefined;
      }
    }
    if (model && !turn.model) turn.model = model;
    return turn;
  }

  eachLine((line, offset) => {
    const row = object(parseJson(line));
    const payload = object(row.payload);
    const type = row.type === "event_msg" ? payload.type : row.type;
    const at = timestamp(row.timestamp);
    const id = string(payload.turn_id);
    lineOffset = offset;

    if (type === "task_started" || type === "turn_context") {
      if (type === "task_started" || (id && taskId && id !== taskId)) {
        flushTurn();
        taskId = id || taskId;
        stepIndex = 0;
        stepStartAt = at;
      } else {
        taskId = id || taskId;
        stepStartAt ??= at;
      }
      model = string(payload.model) || model;
      effort = string(payload.effort) || effort;
      if (turn && model) turn.model = model;
    } else if (type === "thread_settings_applied") {
      const settings = object(payload.thread_settings);
      model = string(settings.model) || model;
      effort = string(settings.reasoning_effort) || effort;
    } else if (type === "compacted") {
      if (turn && !turn.usage) turn.compactedBefore = "";
      else compactedBefore = "";
    } else if (type === "task_complete" || type === "turn_aborted") {
      if (turn) {
        const duration = count(payload.duration_ms);
        const ttft = count(payload.time_to_first_token_ms);
        if (stepIndex === 1 && duration !== undefined && turn.started !== undefined) {
          turn.ended = turn.started + duration;
        } else if (at !== undefined && (turn.ended === undefined || at > turn.ended)) {
          turn.ended = at;
        }
        if (stepIndex === 1 && ttft !== undefined && turn.started !== undefined && turn.first === undefined) {
          turn.first = turn.started + ttft;
        }
      }
      flushTurn();
      stepStartAt = at;
    } else if (type === "item_completed") {
      const item = object(payload.item);
      const callId = string(item.call_id) || string(payload.call_id);
      const itemId = string(item.id) || string(payload.item_id);
      const owner = toolOwners.get(callId) ?? toolOwners.get(itemId) ?? turn;
      if (owner) {
        codexToolTiming(owner, payload, aliases);
        const tool = aliases.get(callId) ?? aliases.get(itemId);
        if (tool?.ended !== undefined && (owner.ended === undefined || tool.ended > owner.ended)) {
          owner.ended = tool.ended;
        }
        if (tool?.ended !== undefined) stepStartAt = tool.ended;
      }
    } else if (type === "response_item") {
      const itemType = string(payload.type);
      if (itemType === "configuration_update" && payload.reasoning !== undefined) {
        const value = string(object(payload.reasoning).effort) || effort;
        if (turn && !turn.usage) turn.reconfiguredEffort = value;
        else reconfiguredEffort = value;
        // The reconfiguration holds for the following steps too, so they are compared against it.
        effort = value;
      } else if (itemType === "custom_tool_call_output" || itemType === "function_call_output") {
        const callId = string(payload.call_id);
        const sized = aliases.get(callId);
        const size = contentSize(payload.output);
        pushSize(pendingSizes, { source: "toolResult", name: sized?.name || "tool", chars: size.chars, images: size.images || undefined, args: sized?.args });
        resumedBy = "agent";
        const owner = toolOwners.get(callId) ?? turn;
        if (owner) {
          codexItem(owner, payload, at, aliases, statsOnly);
          if (at !== undefined && (owner.ended === undefined || at > owner.ended)) owner.ended = at;
        }
        if (at !== undefined) stepStartAt = at;
      } else if (itemType === "message" && (payload.role === "developer" || payload.role === "system")) {
        const size = contentSize(payload.content);
        pushSize(pendingSizes, { source: "injected", name: "developer", chars: size.chars, images: size.images || undefined });
      } else if (itemType === "message" && payload.role === "user") {
        const size = contentSize(payload.content);
        const head = (typeof payload.content === "string" ? payload.content : rawContentString(array(payload.content).slice(0, 1))).trimStart().slice(0, 40);
        const harness = head.startsWith("# AGENTS.md instructions") ? "agents_md" : head.startsWith("<environment_context>") ? "environment" : "";
        if (harness === "agents_md") pushSize(pendingSizes, { source: "memory", name: "AGENTS.md", chars: size.chars });
        else if (harness) pushSize(pendingSizes, { source: "injected", name: harness, chars: size.chars });
        else pushSize(pendingSizes, { source: "prompt", chars: size.chars, images: size.images || undefined });
        if (!harness) resumedBy = "user";
        if (!statsOnly) {
          const content = contentText(payload.content);
          if (content) pendingUser = { role: "user", label: "User", content };
        }
        if (at !== undefined) stepStartAt = at;
      } else if (itemType === "message" && payload.role === "assistant") {
        // Attach final assistant reply to the just-priced step if it has no assistant text yet.
        const hasAssistantText = Boolean(turn?.assistantText || turn?.messages.some((m) => m.role === "assistant" && m.content));
        if (turn?.usage && hasAssistantText) flushTurn();
        const active = ensureStep(at);
        codexItem(active, payload, at, aliases, statsOnly);
        if (at !== undefined) active.ended = Math.max(active.ended ?? at, at);
      } else if (itemType === "reasoning" || itemType === "custom_tool_call" || itemType === "function_call") {
        // A new reasoning or tool call after usage was already recorded starts the next inference step.
        if (turn?.usage) flushTurn();
        const active = ensureStep(at);
        const beforeSize = active.tools.size;
        codexItem(active, payload, at, aliases, statsOnly);
        if (active.tools.size > beforeSize) {
          const callId = string(payload.call_id);
          const itemId = string(payload.id);
          if (callId) toolOwners.set(callId, active);
          if (itemId) toolOwners.set(itemId, active);
        }
        if (at !== undefined) active.ended = Math.max(active.ended ?? at, at);
      }
    } else if (type === "token_usage_record") {
      const usage = payload.usage ?? payload.last_token_usage ?? row.usage;
      if (!usage && !payload.turn_token_usage) return;
      const responseId = string(payload.response_id);
      if (responseId && recorded.has(responseId)) return;
      if (responseId) recorded.add(responseId);
      model = string(payload.model) || model;
      if (turn?.usage) flushTurn();
      const active = ensureStep(at, responseId || undefined);
      if (responseId) active.id = responseId;
      active.model = model || active.model;
      if (usage) addUsage(active, codexUsage(object(usage), true), active.model);
      else {
        active.usage = undefined;
        active.usageCost = undefined;
        addUsage(active, codexUsage(object(payload.turn_token_usage), true), active.model);
      }
      stepHasRecord = true;
      if (at !== undefined) {
        active.ended = Math.max(active.ended ?? at, at);
        stepStartAt = at;
      }
    } else if (type === "token_count") {
      const info = object(payload.info);
      const win = count(info.model_context_window);
      if (win && win > 0) contextWindow = win;
      const usage = info.last_token_usage ?? payload.last_token_usage;
      if (!usage) return;
      const total = info.total_token_usage ? wireText(info.total_token_usage) : "";
      if (total && total === lastTotal) return;
      lastTotal = total;
      // Ignore duplicate legacy token_count when token_usage_record already priced this step.
      if (stepHasRecord) return;
      if (turn?.usage) flushTurn();
      const active = ensureStep(at);
      addUsage(active, codexUsage(object(usage), info.last_usage_includes_reasoning !== false), active.model);
      if (at !== undefined) {
        active.ended = Math.max(active.ended ?? at, at);
        stepStartAt = at;
      }
    }
  });
  flushTurn();
  return { drafts: turns, contextWindow };
}

function readAntigravity(eachLine: EachLine, statsOnly = false): Draft[] {
  const turns: Draft[] = [];
  let activeTurn: Draft | undefined;
  let pendingTools: LocalTool[] = [];
  let pendingUser = "";
  let promptAt: number | undefined;
  // Empty until the transcript names a model; a turn before that is reported as an unknown model, not a guess.
  let lastModel = "";
  let afterCheckpoint = false;
  let pendingSizes: SizeEntry[] = [];
  let resumedBy: "user" | "agent" | undefined;

  eachLine((line, offset) => {
    const row = object(parseJson(line));
    const type = string(row.type);
    const at = timestamp(row.created_at);
    // The step index Antigravity records; without one, the record's byte offset, so ids match in any read of the file.
    const recorded = count(row.step_index);
    const stepKey = recorded !== undefined ? "-" + String(recorded) : "@" + String(offset);

    if (type === "SYSTEM_MESSAGE") {
      pushSize(pendingSizes, { source: "injected", name: "system_message", chars: fullLength(string(row.content)) });
      return;
    }

    if (type === "USER_INPUT") {
      resumedBy = "user";
      pushSize(pendingSizes, { source: "prompt", chars: fullLength(string(row.content)), images: array(row.media).length || undefined });
      if (!statsOnly) {
        pendingUser = preview(extractUserPrompt(string(row.content)));
      }
      promptAt = at;
      return;
    }

    if (type === "PLANNER_RESPONSE") {
      if (
        activeTurn &&
        activeTurn.ended === undefined &&
        at !== undefined &&
        activeTurn.started !== undefined &&
        at >= activeTurn.started &&
        at - activeTurn.started <= 120_000
      ) {
        activeTurn.ended = at;
      }
      const model = preview(string(row.model) || lastModel, 160);
      if (model) lastModel = model;
      const start = at ?? promptAt;
      const turn = draft("step" + stepKey, model, start);
      turn.resumedBy = resumedBy;
      resumedBy = undefined;
      turn.ctxInput = pendingSizes;
      pendingSizes = [];
      pushSize(turn.ctxOutput, { source: "thinking", chars: fullLength(string(row.thinking)) });
      pushSize(turn.ctxOutput, { source: "reply", chars: fullLength(string(row.content)) });
      if (afterCheckpoint) turn.compactedBefore = "";
      afterCheckpoint = false;
      if (!statsOnly && pendingUser) {
        addMessage(turn, { role: "user", label: "User", content: pendingUser });
      }
      pendingUser = "";
      promptAt = undefined;

      const inputTokens = count(row.input_tokens);
      const cachedTokens = count(row.cache_read_tokens);
      const outputTokens = count(row.output_tokens);
      if (inputTokens !== undefined || cachedTokens !== undefined || outputTokens !== undefined) {
        turn.usage = {
          uncachedInputTokens: inputTokens ?? 0,
          cachedTokens: cachedTokens ?? 0,
          cacheWriteTokens: 0,
          cacheWrite1hTokens: 0,
          outputTokens: outputTokens ?? 0,
          thinkingTokens: 0,
        };
      }

      if (!statsOnly) {
        const thinking = preview(string(row.thinking));
        if (thinking) addMessage(turn, { role: "assistant", label: "Thinking", content: "", thinking });
        const content = preview(string(row.content));
        if (content) addMessage(turn, { role: "assistant", label: "Assistant", content });
      }

      pendingTools = [];
      const calls = array(row.tool_calls);
      for (let i = 0; i < calls.length; i++) {
        const c = object(calls[i]);
        const name = string(c.name);
        if (!name || turn.tools.size >= MAX_MESSAGES) continue;
        const callId = `${turn.id}:tool:${i}`;
        const call = toolCall(callId, name, c.args, undefined, statsOnly);
        pushSize(turn.ctxOutput, { source: "toolCall", name, chars: typeof c.args === "string" ? fullLength(c.args) : call.argChars, args: call.args });
        turn.tools.set(callId, call);
        pendingTools.push(call);
      }

      turns.push(turn);
      activeTurn = turn;
      return;
    }

    // A tool result: GENERIC for most tools, and its own row type for a command, a web search or an agency tool. Each
    // takes the next call of the response in order; a command's row records its exit code.
    if (type === "GENERIC" || type === "RUN_COMMAND" || type === "SEARCH_WEB" || type === "AGENCY_TOOL_CALL") {
      const content = string(row.content);
      const head = content.slice(0, 180);
      const mCreated = /^Created At:\s*(.+)$/m.exec(head);
      const mCompleted = /^Completed At:\s*(.+)$/m.exec(head);
      const createdAt = (mCreated && mCreated[1] ? timestamp(mCreated[1].trim()) : undefined) ?? at;
      const completedAt = (mCompleted && mCompleted[1] ? timestamp(mCompleted[1].trim()) : undefined) ?? createdAt;

      const call = pendingTools.shift();
      resumedBy = "agent";
      pushSize(pendingSizes, { source: "toolResult", name: call?.name || "tool", chars: fullLength(content), images: array(row.media).length || undefined, args: call?.args });
      if (call) {
        call.started = createdAt;
        call.ended = completedAt;
        const exit = /Command exited with code (-?\d+)/.exec(content.slice(0, 240));
        const recordedExit = typeof row.exit_code === "number" && Number.isInteger(row.exit_code) ? row.exit_code : undefined;
        if (recordedExit !== undefined) call.exitCode = recordedExit;
        else if (exit && exit[1] !== undefined) call.exitCode = Number(exit[1]);
        call.failed = Boolean(row.error) || string(row.status) === "ERROR" || (call.exitCode !== undefined && call.exitCode !== 0);
        if (!statsOnly || call.failed) {
          const body = content.replace(/^(?:Created At:[^\n]*\n)?(?:Completed At:[^\n]*\n)?/, "");
          call.result = preview(body);
        }
      }
      if (activeTurn) {
        if (createdAt !== undefined && activeTurn.first === undefined) {
          activeTurn.first = createdAt;
        }
        const endAt = completedAt ?? createdAt;
        if (endAt !== undefined && (activeTurn.ended === undefined || endAt > activeTurn.ended)) {
          activeTurn.ended = endAt;
        }
      }
      return;
    }

    if (type === "CHECKPOINT") {
      const inputTokens = count(row.input_tokens);
      const cachedTokens = count(row.cache_read_tokens);
      const outputTokens = count(row.output_tokens);
      if (inputTokens !== undefined || cachedTokens !== undefined || outputTokens !== undefined) {
        const cp = draft("checkpoint" + stepKey, lastModel, at);
        cp.ctxInput = pendingSizes;
        pendingSizes = [];
        pushSize(cp.ctxOutput, { source: "reply", chars: fullLength(string(row.content)) });
        cp.ended = at;
        cp.compactionRequest = true;
        afterCheckpoint = true;
        cp.usage = {
          uncachedInputTokens: inputTokens ?? 0,
          cachedTokens: cachedTokens ?? 0,
          cacheWriteTokens: 0,
          cacheWrite1hTokens: 0,
          outputTokens: outputTokens ?? 0,
          thinkingTokens: 0,
        };
        if (!statsOnly) {
          addMessage(cp, { role: "assistant", label: "Compaction Checkpoint", content: preview(string(row.content)) });
        }
        turns.push(cp);
        activeTurn = cp;
        pendingTools = [];
      }
    }
  });

  return turns;
}

/** One message of a Gemini CLI chat in the order it first appeared, or a compaction (`$patch` that removed messages). */
interface GeminiEntry {
  /** The last copy written under this id, with later `$patch` updates applied. */
  msg: Row;
  /** The first copy: what the message held when it was sent (a later patch may mask a large tool output). */
  first: Row;
  /** A `$patch` removed messages before this one appeared: the history was rewritten (compaction or `/compress`). */
  compactedBefore: boolean;
  /** Content a `$patch` set after the last copy (kept apart, so no transcript object is copied or mutated). */
  content?: unknown;
  /** Tool results a `$patch` set after the last copy, by call id. */
  results?: Map<string, unknown>;
}

/**
 * Whether a Gemini CLI chat file is the JSON Lines format written since Gemini CLI moved to streaming records in April
 * 2026: its first line is the header (`sessionId` and `projectHash`, no `messages`). The legacy format is one JSON
 * document whose first line is `{` (or, written compact, a single line that carries `messages`).
 */
function isGeminiCliJsonl(path: string): boolean {
  const head = readWindow(path, 64 * 1024, false);
  let start = 0;
  while (start < head.length && /\s/.test(head[start]!)) start++;
  const nl = head.indexOf("\n", start);
  const line = (nl < 0 ? head.slice(start) : head.slice(start, nl)).trim();
  if (line === "{" || line === "") return false;
  const row = object(parseJson(line));
  return typeof row.sessionId === "string" && typeof row.projectHash === "string" && !Array.isArray(row.messages);
}

/**
 * Gemini CLI's JSONL chat: a header, then message records (the same `id` written again each time the message changes),
 * `$set` metadata (whose `messages` replaces the list), `$patch` (content and tool-result updates, `removeIds`,
 * `orderIds`) and `$rewindTo`. Every model message ever written is kept, in order of first appearance: removal,
 * reordering and rewinds change what the CLI shows, but each of those requests was sent and its tokens count.
 */
function readGeminiCliJsonl(eachLine: EachLine): { entries: GeminiEntry[]; callStarts: Map<string, number> } {
  const byId = new Map<string, GeminiEntry>();
  const entries: GeminiEntry[] = [];
  // When each tool call first appeared (the scheduled copy); the last copy's timestamp is when it finished.
  const callStarts = new Map<string, number>();
  let compacted = false;
  const remember = (msg: Row): void => {
    const id = string(msg.id);
    if (!id) return;
    for (const value of array(msg.toolCalls)) {
      const call = object(value);
      const callId = string(call.id);
      const at = timestamp(call.timestamp);
      if (callId && at !== undefined && !callStarts.has(callId)) callStarts.set(callId, at);
    }
    const known = byId.get(id);
    if (known) {
      known.msg = msg;
      known.content = undefined;
      known.results = undefined;
      return;
    }
    const entry: GeminiEntry = { msg, first: msg, compactedBefore: compacted };
    compacted = false;
    byId.set(id, entry);
    entries.push(entry);
  };
  const patch = (update: Row): void => {
    const entry = byId.get(string(update.id));
    if (!entry) return;
    if (update.content !== undefined) entry.content = update.content;
    for (const value of array(update.toolCalls)) {
      const changed = object(value);
      const callId = string(changed.id);
      if (!callId || changed.result === undefined) continue;
      if (!entry.results) entry.results = new Map<string, unknown>();
      entry.results.set(callId, changed.result);
    }
  };
  eachLine((line) => {
    const row = object(parseJson(line));
    if (typeof row.$rewindTo === "string") return;
    const p = row.$patch;
    if (p !== null && typeof p === "object" && !Array.isArray(p)) {
      const change = object(p);
      if (typeof change.id === "string") patch(change);
      for (const update of array(change.updates)) patch(object(update));
      if (array(change.removeIds).length > 0) compacted = true;
      return;
    }
    const set = row.$set;
    if (set !== null && typeof set === "object" && !Array.isArray(set)) {
      for (const msg of array(object(set).messages)) remember(object(msg));
      return;
    }
    if (typeof row.id === "string") remember(row);
  });
  return { entries, callStarts };
}

const GEMINI_FINISHED = new Set(["success", "error", "cancelled"]);

/** The text a Gemini CLI tool call returned: `response.output`, or the error, or what the CLI displayed. */
function geminiCallText(call: Row, result: unknown): { output: string; error: string } {
  let output = "";
  let error = "";
  for (const part of array(result)) {
    const response = object(object(object(part).functionResponse).response);
    if (!error && typeof response.error === "string") error = response.error;
    if (!output && typeof response.output === "string") output = response.output;
  }
  const display = typeof call.resultDisplay === "string" ? call.resultDisplay : "";
  return { output, error: error || display };
}

const GEMINI_EXIT_CODE = /^Exit Code: (-?\d+)$/m;

function readGeminiCli(path: string, eachLine: EachLine, statsOnly = false, unlimited = false): { drafts: Draft[]; jsonl: boolean } {
  if (isGeminiCliJsonl(path)) {
    const { entries, callStarts } = readGeminiCliJsonl(eachLine);
    return { drafts: geminiCliDrafts(entries, callStarts, statsOnly), jsonl: true };
  }
  const raw = unlimited ? readFileSync(path, "utf8") : readWindow(path, MAX_TRANSCRIPT_BYTES, false);
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid Gemini CLI session JSON");
  }
  const entries: GeminiEntry[] = array(object(parsed).messages).map((value) => {
    const msg = object(value);
    return { msg, first: msg, compactedBefore: false };
  });
  return { drafts: geminiCliDrafts(entries, undefined, statsOnly), jsonl: false };
}

/**
 * Turns from Gemini CLI messages. `callStarts` is set for the JSONL format, which records each tool result twice (in
 * the model message's tool call and as a `user` message of `functionResponse` parts): there the result is sized once,
 * from the user message, and a model message with neither a model nor token usage is the CLI's own placeholder, not a
 * request. The legacy format keeps its sizes from the tool call, and every model message is a turn, as before.
 */
function geminiCliDrafts(entries: GeminiEntry[], callStarts: Map<string, number> | undefined, statsOnly: boolean): Draft[] {
  const jsonl = callStarts !== undefined;
  const turns: Draft[] = [];
  const callArgs = new Map<string, string>();
  let pendingUser = "";
  let promptAt: number | undefined;
  let seq = 0;
  let pendingSizes: SizeEntry[] = [];
  let resumedBy: "user" | "agent" | undefined;
  let compactedBefore = false;

  for (const entry of entries) {
    const msg = entry.msg;
    const content = entry.content !== undefined ? entry.content : msg.content;
    const type = string(msg.type);
    const at = timestamp(msg.timestamp);
    if (entry.compactedBefore) compactedBefore = true;
    if (type === "user") {
      if (jsonl && isToolResultContent(entry.first.content)) {
        // A tool result sent back to the model: no prompt, no prompt time, sized once as the tool's output.
        resumedBy = "agent";
        for (const part of array(entry.first.content)) {
          const response = object(object(part).functionResponse);
          const name = string(response.name) || "tool";
          pushSize(pendingSizes, { source: "toolResult", name, chars: jsonLength(response.response), args: callArgs.get(string(response.id)) });
        }
        continue;
      }
      resumedBy = "user";
      const size = contentSize(entry.first.content);
      pushSize(pendingSizes, { source: "prompt", chars: size.chars, images: size.images || undefined });
      if (!statsOnly) pendingUser = contentText(content);
      promptAt = timestamp(entry.first.timestamp) ?? at;
      continue;
    }
    if (type !== "gemini") continue;
    const tok = object(msg.tokens);
    const recorded = msg.tokens !== null && typeof msg.tokens === "object";
    if (jsonl && !recorded && !string(msg.model)) continue;
    seq += 1;
    // No model recorded is an unknown model (UNKNOWN_MODEL in loadLocalSession), not a guess.
    const model = preview(string(msg.model), 160);
    const turn = draft(string(msg.id) || `gemini-${seq}`, model, promptAt ?? at);
    turn.ctxInput = pendingSizes;
    pendingSizes = [];
    if (jsonl) {
      turn.resumedBy = resumedBy;
      if (compactedBefore) turn.compactedBefore = "";
    }
    resumedBy = undefined;
    compactedBefore = false;
    pushSize(turn.ctxOutput, { source: "reply", chars: contentSize(content).chars });
    for (const th of array(msg.thoughts)) {
      const tObj = object(th);
      pushSize(turn.ctxOutput, { source: "thinking", chars: string(tObj.description).length + string(tObj.subject).length });
    }
    turn.first = at;
    turn.ended = at;
    if (!statsOnly && pendingUser) {
      addMessage(turn, { role: "user", label: "User", content: pendingUser });
    }
    pendingUser = "";
    promptAt = undefined;

    const input = count(tok.input) ?? 0;
    const cached = Math.min(input, count(tok.cached) ?? 0);
    const output = count(tok.output) ?? 0;
    const thoughts = count(tok.thoughts) ?? 0;
    // toolUsePromptTokenCount is input on top of promptTokenCount: the API's totalTokenCount is prompt + candidates +
    // tool use + thoughts, and Gemini CLI's own converter sums it the same way.
    const toolPrompt = count(tok.tool) ?? 0;
    if (input > 0 || cached > 0 || output > 0 || thoughts > 0 || toolPrompt > 0) {
      turn.usage = {
        uncachedInputTokens: Math.max(0, input - cached) + toolPrompt,
        cachedTokens: cached,
        cacheWriteTokens: 0,
        cacheWrite1hTokens: 0,
        outputTokens: output + thoughts,
        thinkingTokens: thoughts,
      };
    }

    if (!statsOnly) {
      for (const th of array(msg.thoughts)) {
        const tObj = object(th);
        const text = preview(string(tObj.description) || string(tObj.subject));
        if (text) addMessage(turn, { role: "assistant", label: "Thinking", content: "", thinking: text });
      }
      const text = contentText(content);
      if (text) addMessage(turn, { role: "assistant", label: "Assistant", content: text });
    }

    for (const tc of array(msg.toolCalls)) {
      const c = object(tc);
      const id = string(c.id) || `${turn.id}:tool:${turn.tools.size}`;
      const name = string(c.name);
      if (!name || turn.tools.size >= MAX_MESSAGES) continue;
      const status = string(c.status);
      const result = entry.results?.get(id) ?? c.result;
      const last = timestamp(c.timestamp);
      // JSONL: the call started when it was first written (scheduled); the last copy's timestamp is its completion.
      const started = jsonl ? callStarts.get(id) ?? last ?? at : last ?? at;
      const call = toolCall(id, name, c.args, started, statsOnly);
      callArgs.set(id, call.args);
      pushSize(turn.ctxOutput, { source: "toolCall", name, chars: call.argChars, args: call.args });
      if (!jsonl && result !== undefined) pushSize(pendingSizes, { source: "toolResult", name, chars: typeof result === "string" ? result.length : jsonLength(result), args: call.args });
      if (jsonl) call.ended = GEMINI_FINISHED.has(status) ? last ?? call.started : undefined;
      else call.ended = timestamp(c.completedAt) ?? call.started;
      const text = geminiCallText(c, result);
      // A shell command that exits non-zero is a successful tool call whose output ends with `Exit Code: N`.
      const exit = GEMINI_EXIT_CODE.exec(text.output);
      if (exit && exit[1] !== undefined) call.exitCode = Number(exit[1]);
      call.failed = status === "error" || Boolean(c.error) || (call.exitCode !== undefined && call.exitCode !== 0);
      if (status === "cancelled") {
        // The user (or an abort) stopped the call: not a failure of the tool, and kept apart from one.
        if (!statsOnly) call.result = preview("Cancelled" + (text.error ? ": " + text.error : ""));
      } else if (call.failed) {
        const detail = status === "error" || Boolean(c.error) ? text.error || text.output : text.output || text.error;
        call.result = errorPreview(detail || (result !== undefined && result !== null ? wireText(result) : ""));
      } else if (!statsOnly && result !== undefined && result !== null) {
        call.result = preview(text.output || text.error || wireText(result));
      }
      turn.tools.set(id, call);
    }

    turns.push(turn);
  }
  return turns;
}

function toolSpan(call: LocalTool, parentId: string, start: number): Span {
  const kind = call.name.startsWith("mcp__") || call.name.startsWith("mcp_") ? "mcp" : "tool";
  const started = call.started ?? start;
  return {
    id: call.id,
    parentId,
    name: call.name,
    service: kind,
    kind,
    status: call.failed ? "error" : call.ended === undefined ? "streaming" : "ok",
    startMs: Math.max(0, started - start),
    durationMs: Math.max(0, (call.ended ?? started) - started),
    detail: call.result,
    attributes: [
      ...(call.argsHash ? [{ key: "vrel.args_hash", value: call.argsHash }] : []),
      ...(call.exitCode !== undefined ? [{ key: "tool.exit_code", value: String(call.exitCode) }] : []),
    ],
  };
}

/** Readable log lines for one transcript turn: each tool call with its command, each failure, each bust. */
function transcriptLogs(turn: Turn, source: string): LogEntry[] {
  const logs: LogEntry[] = [];
  const push = (level: LogEntry["level"], message: string, durationMs?: number, suffix = ""): void => {
    const line = `T${turn.index}  ${message}`;
    logs.push({ id: `${turn.id}:log${suffix}`, timestamp: turn.timestamp, level, source, turnId: turn.id, durationMs, message: line, line });
  };
  if (turn.autopsy?.status === "bust") {
    push("WARN", `cache bust: ${turn.autopsy.rootCause} (-${turn.autopsy.wastedTokens} tok)`, undefined, ":bust");
  }
  const errors = turnErrors(turn);
  const calls = toolCallsForTurn(turn);
  for (const call of calls) {
    const failed = errors.find((e) => e.spanIndex === call.spanIndex);
    const arg = call.arg ? ` ${call.arg}` : "";
    if (failed) push("ERR", `${call.display} failed: ${failed.snippet}${arg ? `  ← ${call.arg}` : ""}`, call.durationMs, `:${call.spanIndex}`);
    else push("INFO", `${call.display}${arg}`, call.durationMs, `:${call.spanIndex}`);
  }
  if (calls.length === 0) {
    const reply = turnReply(turn);
    if (reply) push("INFO", `reply: ${oneLine(reply, 160)}`, turn.durationMs, ":reply");
  }
  return logs;
}

export function loadLocalSession(session: DiscoveredSession, options: LoadLocalSessionOptions = {}): VrelStore {
  if (session.kind === "vrel") return loadBundle(session.path);
  const anthropic = session.kind === "claude";
  const gemini = session.kind === "gemini";
  const statsOnly = options.statsOnly === true;
  const maxTurns = options.maxTurns === undefined ? MAX_TURNS : options.maxTurns;
  const eachLine: EachLine = (cb) => {
    if (statsOnly && maxTurns === 0) forEachFileLine(session.path, cb);
    else forEachTailLine(session.path, MAX_TRANSCRIPT_BYTES, cb);
  };
  // Gemini CLI and Antigravity share kind "gemini"; where the file was found tells them apart (sessionAgent).
  const geminiCli = gemini && sessionAgent(session.kind, session.path, session.agent) === "gemini-cli";
  // The legacy Gemini CLI document is read from its start as a whole, never as a window from the end.
  let legacyGemini = false;
  let drafts: Draft[];
  let contextWindow: number | undefined;
  if (anthropic) {
    drafts = readClaude(eachLine, statsOnly);
  } else if (geminiCli) {
    const read = readGeminiCli(session.path, eachLine, statsOnly, statsOnly && maxTurns === 0);
    drafts = read.drafts;
    legacyGemini = !read.jsonl;
  } else if (gemini) {
    drafts = readAntigravity(eachLine, statsOnly);
  } else {
    const codexResult = readCodex(eachLine, statsOnly);
    drafts = codexResult.drafts;
    contextWindow = codexResult.contextWindow;
  }
  const first = maxTurns > 0 ? Math.max(0, drafts.length - maxTurns) : 0;
  const windowed = !(statsOnly && maxTurns === 0) && !legacyGemini &&
    statSync(session.path).size > MAX_TRANSCRIPT_BYTES;
  // Context blocks are computed over every request read, before the most-recent-turns cut, so the first kept
  // turn is never mistaken for a session start.
  const provider = anthropic ? "anthropic" : gemini ? "gemini" : "openai";
  const steps: ContextStep[] = drafts.map((entry) => ({
    total: entry.usage ? entry.usage.cachedTokens + entry.usage.uncachedInputTokens : 0,
    outputTokens: entry.usage?.outputTokens ?? 0,
    thinkingTokens: entry.usage?.thinkingTokens ?? 0,
    input: entry.ctxInput,
    output: entry.ctxOutput,
    startup: entry.ctxStartup,
    compactedBefore: entry.compactedBefore !== undefined,
    model: entry.model,
  }));
  const blocks = computeContextSteps(steps, provider, { sessionStart: !windowed });
  const store: VrelStore = {
    mode: "live", provenance: "transcript", contextWindow,
    truncatedTurns: first > 0 ? first : undefined,
    ...(windowed ? { olderBytesSkipped: true } : {}),
    sessionName: session.label, proxyPort: 0,
    turns: [], logs: [], latencySamplesMs: [], p95SamplesMs: [],
  };
  let prior: Turn | undefined;
  let priorDraft: Draft | undefined;
  // Priced turns so far, newest last: the measured TTL comes from the most recent one that wrote cache.
  const priced: Turn[] = [];
  // Models that take turns in one session (an orchestrator and its worker, a side model) each keep their own provider
  // cache, so a model that runs again is compared with its own last call, not with the other model's.
  const lastOfModel = new Map<string, { turn: Turn; draft: Draft; history: Turn[] }>();
  let compactionAt = -1;
  let compactionTrigger = "";
  // Baselines are built from the first draft read, not from the most-recent-turns cut: with models taking turns, a
  // model's own last call can lie well before the first kept turn.
  for (let i = 0; i < drafts.length; i++) {
    const entry = drafts[i]!;
    const usage = entry.usage ?? claudeUsage({});
    const model = entry.model || UNKNOWN_MODEL;
    const start = entry.started ?? entry.first ?? entry.ended ?? 0;
    const durationMs = Math.max(0, (entry.ended ?? entry.first ?? start) - start);
    const ttftMs = Math.max(0, (entry.first ?? start) - start);
    const rootId = entry.id + ":llm";
    const attributes = entry.usage && (anthropic || usage.cacheWriteTokens > 0)
      ? [{ key: "usage.cache_write_tokens", value: String(usage.cacheWriteTokens) }]
      : [];
    if (usage.cacheWrite1hTokens > 0) attributes.push({ key: "usage.cache_write_1h_tokens", value: String(usage.cacheWrite1hTokens) });
    if (usage.cacheWrite5mTokens) attributes.push({ key: "usage.cache_write_5m_tokens", value: String(usage.cacheWrite5mTokens) });
    const spans: Span[] = [{
      id: rootId, name: model, service: session.kind, kind: "llm", status: "ok",
      startMs: 0, durationMs, detail: "", attributes,
    }];
    if (entry.started !== undefined && entry.first !== undefined) spans[0]!.ttftMs = ttftMs;
    const failedCalls: WireMessage[] = [];
    for (const call of entry.tools.values()) {
      // An exit that answers the command's question (no match, not found, a reader closed the pipe) is not a failure.
      if (call.failed && call.command !== undefined && call.exitCode !== undefined &&
        isAnswerExit(call.command, call.exitCode, call.result)) {
        call.failed = false;
      }
      spans.push(toolSpan(call, rootId, start));
      const message: WireMessage = {
        role: "tool", label: call.name, content: "", toolName: call.name, toolArgs: call.args, toolResult: call.result, toolCallId: call.id,
      };
      if (!statsOnly) entry.messages.push(message);
      else if (call.failed) failedCalls.push(message);
    }
    const ctx = blocks[i];
    const turn: Turn = {
      id: entry.id, index: i + 1, timestamp: new Date(start).toISOString(), startedAtMs: entry.started,
      provider: anthropic ? "anthropic" : gemini ? "gemini" : "openai", model, method: "POST",
      path: anthropic ? "/v1/messages" : gemini ? "/v1beta/models/" + model + ":generateContent" : "/v1/responses",
      statusCode: 200, durationMs, ttftMs,
      costUsd: entry.usageCost ?? estimateTurnCost(model, usage),
      context: {
        systemTokens: 0, toolsTokens: 0, mcpTokens: 0, cachedTokens: usage.cachedTokens,
        uncachedInputTokens: usage.uncachedInputTokens, thinkingTokens: usage.thinkingTokens, outputTokens: usage.outputTokens,
      },
      systemPromptHash: "", systemPromptPreview: "", toolSchemas: [], messages: statsOnly ? failedCalls : entry.messages, spans,
      requestHeaders: [], responseHeaders: [], rawRequestJson: "", rawResponseJson: "",
      // Every key in one literal, in declaration order: scriptc fixes one key order per type (AGENTS.md rule 8).
      autopsy: undefined, contextAdded: ctx?.added, growthTokens: ctx?.growth, contextChainStart: ctx?.chainStart ? true : undefined,
      contextRescale: ctx?.rescale, autoCompactAt: entry.autoCompactAt, contextThread: ctx?.thread ? ctx.thread : undefined,
    };
    if (entry.usage) {
      const own = lastOfModel.get(model);
      const returning = own !== undefined && prior !== undefined && prior.model !== model &&
        isKnownModel(prior.model) && isKnownModel(model);
      // A model's first call after another model's continues the cached conversation (a mid-thread switch) unless the
      // context breakdown found it starts a new chain: a much smaller prompt is a worker's or side model's own
      // conversation (continuesAfterModelChange), so it has no baseline. Asking computeContextSteps keeps the two
      // modules in agreement.
      const firstOfModel = own === undefined && prior !== undefined && prior.model !== model &&
        isKnownModel(prior.model) && isKnownModel(model) && entry.compactedBefore === undefined && ctx?.chainStart === true;
      const baseline = returning ? own.turn : firstOfModel ? undefined : prior;
      const baselineDraft = returning ? own.draft : firstOfModel ? undefined : priorDraft;
      const otherModels: string[] = [];
      if (returning) {
        let k = priced.length - 1;
        while (k > 0 && priced[k] !== own.turn) k--;
        for (k += 1; k < priced.length; k++) {
          const m = priced[k]!.model;
          if (m !== model && !otherModels.includes(m)) otherModels.push(m);
        }
      }
      // A compaction while the other model ran replaced the history this model's cache was built on.
      const compactedBefore = entry.compactedBefore ??
        (returning && compactionAt > own.turn.index ? compactionTrigger : undefined);
      const evidence: AutopsyEvidence = {
        cacheTtlMs: measuredCacheTtlMs(returning ? own.history : priced),
        // The 5-minute subagent cache is a Claude Code setting; a Codex subagent keeps its provider's usual cache.
        subagent: anthropic && session.parentSessionId !== undefined,
        retentionFloorMs: providerRetentionFloorMs(turn.provider, model),
        compactedBefore,
        compactionRequest: entry.compactionRequest,
        clientChanges: entry.clientChanges,
        reportedMiss: entry.reportedMiss,
        otherModels: returning ? otherModels : undefined,
        resumedBy: entry.resumedBy,
      };
      if (baselineDraft?.version && entry.version && baselineDraft.version !== entry.version) {
        evidence.versionChange = [baselineDraft.version, entry.version];
      }
      // Only an actual change of value is evidence; Codex re-sends the same effort as a configuration item routinely.
      const fromEffort = baselineDraft?.reconfiguredEffort || baselineDraft?.effort || "";
      const toEffort = entry.reconfiguredEffort || entry.effort || "";
      if (fromEffort && toEffort && fromEffort !== toEffort) evidence.effortChange = [fromEffort, toEffort];
      turn.autopsy = analyzeCacheAutopsy(baseline, turn, usage.cacheWriteTokens, usage.cacheWrite1hTokens, evidence);
      if (firstOfModel && turn.autopsy.status === "cold" && evidence.compactedBefore === undefined) {
        turn.autopsy.rootCause = `First call of ${model}: a new conversation, under half the size of the previous request (${prior!.model})`;
        turn.autopsy.matchedSections = ["A model's first call with a smaller prompt starts its own conversation"];
      }
      if (entry.compactedBefore !== undefined) {
        compactionAt = turn.index;
        compactionTrigger = entry.compactedBefore;
      }
      prior = turn;
      priorDraft = entry;
      priced.push(turn);
      const history = own?.history ?? [];
      history.push(turn);
      lastOfModel.set(model, { turn, draft: entry, history });
    }
    if (i < first) continue;
    store.turns.push(turn);
    if (!statsOnly) {
      if (spans[0]!.ttftMs !== undefined) store.latencySamplesMs.push(ttftMs);
      if (entry.ended !== undefined && (entry.started !== undefined || durationMs > 0)) store.p95SamplesMs.push(durationMs);
      for (const log of transcriptLogs(turn, session.kind)) store.logs.push(log);
    }
  }
  return store;
}

/**
 * Largest transcript for which a stats-only pass over the whole file stays under about 300 ms. Measured in December
 * 2026 on real Claude Code and Codex transcripts: 320 to 760 MB/s with the file in the page cache, 411 ms for 182 MB.
 */
export const CONTEXT_FULL_PASS_MAX_BYTES = 80 * 1024 * 1024;

/**
 * The whole session's turns from a stats-only pass, for a window that was read from the end of a large transcript
 * (`store.olderBytesSkipped`): pass them with the window's turns to mergeContextHistory, then buildContextReport.
 * Undefined above CONTEXT_FULL_PASS_MAX_BYTES or for bundles; the report then carries `earlierTokens` instead.
 * Cache the result by file identity: on reloads, the window's own turns explain everything appended since.
 */
export function loadContextHistory(session: DiscoveredSession): Turn[] | undefined {
  if (session.kind === "vrel") return undefined;
  try {
    if (statSync(session.path).size > CONTEXT_FULL_PASS_MAX_BYTES) return undefined;
    return loadLocalSession(session, { maxTurns: 0, statsOnly: true }).turns;
  } catch {
    return undefined;
  }
}

export function watchLocalSession(
  session: DiscoveredSession, onReload: (store: VrelStore) => void,
): { close(): void } {
  let mtimeMs = session.mtimeMs;
  let sizeBytes = session.sizeBytes;
  const timer = setInterval(() => {
    let updated: VrelStore;
    try {
      const stat = statSync(session.path);
      if (stat.mtimeMs === mtimeMs && stat.size === sizeBytes) return;
      updated = loadLocalSession(session);
      mtimeMs = stat.mtimeMs;
      sizeBytes = stat.size;
    } catch {
      return; // Retry a temporarily missing file or a bundle still being written.
    }
    onReload(updated);
  }, 1000);
  return { close: () => clearInterval(timer) };
}
