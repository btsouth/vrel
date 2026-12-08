import { redactSecrets } from "./bundle.ts";
import { isKnownModel } from "./cache-diff.ts";
import type { BustCause, CacheAutopsy, ContextSource, Span, Turn, VrelStore } from "./types.ts";
import type { ContextReport } from "./context.ts";

/** Collapses whitespace, redacts secrets, and bounds a string to one display line. */
export function oneLine(raw: string, max = 160): string {
  const flat = redactSecrets(raw).replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, Math.max(1, max - 1))}…`;
}

export function fmtMs(ms: number): string {
  if (ms >= 3_600_000) {
    const hrs = Math.floor(ms / 3_600_000);
    const mins = Math.round((ms % 3_600_000) / 60_000);
    return mins === 60 ? `${hrs + 1}h0m` : `${hrs}h${mins}m`;
  }
  if (ms >= 60_000) {
    const mins = Math.floor(ms / 60_000);
    const secs = Math.round((ms % 60_000) / 1000);
    return secs === 60 ? `${mins + 1}m0s` : `${mins}m${secs}s`;
  }
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

/** The one token formatter for every surface: 2.23B, 187.3M, 118k, 1.2k, 640. At most five cells below 10M. */
export function fmtTokens(n: number): string {
  const sign = n < 0 ? "-" : "";
  const v = Math.abs(n);
  if (v >= 999_950_000) return `${sign}${(v / 1_000_000_000).toFixed(2)}B`;
  if (v >= 999_500) return `${sign}${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 9_950) return `${sign}${Math.round(v / 1_000)}k`;
  if (v >= 1_000) return `${sign}${(v / 1_000).toFixed(1)}k`;
  return `${sign}${Math.round(v)}`;
}

/** A count with thousands separators: 1,136. */
export function fmtCount(n: number): string {
  const digits = String(Math.round(Math.abs(n)));
  let out = "";
  for (let i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ",";
    out += digits[i]!;
  }
  return n < 0 ? `-${out}` : out;
}

const PATH_KEYS = [
  "file_path", "filePath", "AbsolutePath", "TargetFile", "target_file", "notebook_path", "Path", "path", "file", "File",
];
const ARG_KEYS = [
  "command", "cmd", "CommandLine", "commandLine", "script",
  ...PATH_KEYS,
  "query", "Query", "url", "Url", "URL", "pattern", "Pattern", "SearchPath", "sql", "description", "prompt", "title", "name",
];

/** Shortens MCP tool names (`mcp__github__get_pr`, `mcp_t3-code_delegate_task`) to the tool itself. */
export function shortToolName(name: string): string {
  if (name.startsWith("mcp__")) {
    const parts = name.split("__");
    return parts[parts.length - 1] || name;
  }
  if (name.startsWith("mcp_")) {
    const rest = name.slice(4);
    const cut = rest.indexOf("_");
    return cut > 0 && cut < rest.length - 1 ? rest.slice(cut + 1) : rest;
  }
  return name;
}

function unwrapQuoted(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith("\"")) return value;
  if (trimmed.length >= 2 && trimmed.endsWith("\"")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  // A JSON-encoded string cut off by a preview limit: drop the opening quote and unescape.
  return trimmed.slice(1).replace(/\\n/g, "\n").replace(/\\"/g, "\"").replace(/…$/, "");
}

function shortenPath(value: string): string {
  const clean = value.trim();
  if (!clean.includes("/")) return clean;
  const parts = clean.split("/").filter((p) => p.length > 0);
  if (parts.length <= 3) return clean;
  return parts.slice(-3).join("/");
}

const SHELL_NOISE = /^(set -[a-z]+( -o pipefail)?|set -euo pipefail|#!.*|export [A-Z_]+=.*)$/;

const SHELL_PREFIX = /^(?:cd\s+(?:"[^"]*"|'[^']*'|\S+)|[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)|export\s+[A-Za-z_][A-Za-z0-9_]*=\S*|set\s+-[a-z]+)\s*(?:&&|;)\s*/;

function shellCommand(value: string): string {
  const lines = value.split("\n").map((l) => l.trim()).filter((l) => l.length > 0 && !SHELL_NOISE.test(l));
  let first = lines[0] ?? value.trim();
  // `S=/tmp/x; cd /some/repo && real command` -> `real command`
  for (let i = 0; i < 6; i++) {
    const m = SHELL_PREFIX.exec(first);
    if (!m || m[0].length >= first.length) break;
    first = first.slice(m[0].length);
  }
  return lines.length > 1 ? `${first} …` : first;
}

/** Codex `exec` passes JavaScript that calls tools: pull out the shell command or the tool it called. */
function jsToolCall(raw: string): ToolArg | undefined {
  const cmd = /\b(cmd|command)\s*:\s*(\[\s*)?(["'`])((?:\\.|(?!\3)[\s\S])*)/.exec(raw);
  if (cmd && cmd[4] !== undefined && cmd[4].trim()) {
    return { key: "command", value: cmd[4].replace(/\\n/g, "\n").replace(/\\(["'`])/g, "$1"), isPath: false };
  }
  const call = /tools\.([A-Za-z0-9_]+)\s*\(/.exec(raw);
  if (call && call[1]) return { key: "call", value: call[1], isPath: false };
  return undefined;
}

function pickFromValue(value: unknown): string {
  if (typeof value === "string") return unwrapQuoted(value);
  if (Array.isArray(value)) {
    const strings = value.filter((v): v is string => typeof v === "string");
    return strings.length > 0 ? strings[strings.length - 1]! : "";
  }
  return "";
}

export interface ToolArg {
  key: string;
  value: string;
  isPath: boolean;
}

/** Pulls the single most useful argument (command, file, query, url, pattern) out of raw tool args. */
export function extractToolArg(rawArgs: string): ToolArg | undefined {
  const raw = rawArgs.trim();
  if (!raw || raw === "{}") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (Array.isArray(parsed)) {
    const v = pickFromValue(parsed);
    return v ? { key: "command", value: v, isPath: false } : undefined;
  }
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    for (const key of ARG_KEYS) {
      if (!(key in obj)) continue;
      const v = pickFromValue(obj[key]);
      if (v.trim()) return { key, value: v, isPath: PATH_KEYS.includes(key) };
    }
    for (const [key, value] of Object.entries(obj)) {
      const v = pickFromValue(value);
      if (v.trim()) return { key, value: v, isPath: false };
    }
    return undefined;
  }
  if (typeof parsed === "string") return parsed.trim() ? { key: "input", value: parsed, isPath: false } : undefined;
  // Truncated or non-JSON args (previews end with "…", Codex exec passes JS): scan for a known key.
  for (const key of ARG_KEYS) {
    // The pattern needs the quoted key, and a plain search for it is far cheaper than the pattern.
    if (!raw.includes(`"${key}"`)) continue;
    const re = new RegExp(`"${key}"\\s*:\\s*(\\[\\s*)?"((?:[^"\\\\]|\\\\.)*)`);
    const m = re.exec(raw);
    if (m && m[2] !== undefined) {
      let v = m[2];
      try {
        v = JSON.parse(`"${v}"`) as string;
      } catch {
        v = v.replace(/\\n/g, "\n").replace(/\\"/g, "\"");
      }
      v = unwrapQuoted(v);
      if (v.trim()) return { key, value: v, isPath: PATH_KEYS.includes(key) };
    }
  }
  const js = jsToolCall(raw);
  if (js) return js;
  if (raw.startsWith("{") || raw.startsWith("[")) return undefined;
  const firstCode = raw.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("//")) ?? raw;
  return { key: "input", value: firstCode, isPath: false };
}

const COMMAND_KEYS = new Set(["command", "cmd", "CommandLine", "commandLine", "script"]);

/**
 * What makes two tool calls "the same call" for retry detection. For shell tools it is the command itself, so a retry
 * with a different timeout, description or working directory still matches. For every other tool it is the whole
 * argument text: two edits of one file with different contents are different calls, not a retry.
 */
export function callSignature(rawArgs: string): string {
  const arg = extractToolArg(rawArgs);
  return arg && COMMAND_KEYS.has(arg.key) ? arg.value.trim() : rawArgs.trim();
}

/** The shell command a tool call ran, when its primary argument is a command. */
export function shellCommandOf(rawArgs: string): string | undefined {
  const arg = extractToolArg(rawArgs);
  return arg && COMMAND_KEYS.has(arg.key) ? arg.value : undefined;
}

interface ShellSplit {
  /** Top-level simple commands, in order. */
  segments: string[];
  /** The operator after each segment but the last: `;`, `&&`, `||`, `|`, `&` or a newline (`\n`, also after a comment). */
  seps: string[];
  /** A top-level `|` joined two commands. */
  piped: boolean;
}

/** Splits a command line on `;`, `&&`, `||`, `|`, `&` and newlines outside quotes, `$(...)`, `(...)` and backticks. */
function splitShell(command: string): ShellSplit | undefined {
  const segments: string[] = [];
  const seps: string[] = [];
  let piped = false;
  let depth = 0;
  let quote = "";
  let start = 0;
  // Records the operator that ended a segment. An empty segment (`make &&` then a newline) keeps the earlier operator,
  // as the shell does.
  const push = (end: number, sep = ""): void => {
    const seg = command.slice(start, end).trim();
    if (seg) {
      segments.push(seg);
      seps.push(sep);
    }
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === "\\" && quote === "\"") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "'" || ch === "\"" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth > 0) continue;
    // A here-document's body is not command text; give up rather than read it as commands.
    if (ch === "<" && command[i + 1] === "<" && command[i + 2] !== "<") return undefined;
    if (ch === "#" && (i === 0 || /\s/.test(command[i - 1]!))) {
      const nl = command.indexOf("\n", i);
      push(i, "\n");
      i = nl < 0 ? command.length : nl;
      start = i + 1;
      continue;
    }
    if (ch === "\n" || ch === ";" || ch === "&" || ch === "|") {
      const pair = command[i + 1] === ch && (ch === "&" || ch === "|");
      if (ch === "|" && !pair) piped = true;
      if (ch === "&" && (command[i - 1] === ">" || command[i + 1] === ">")) continue;
      if (ch === "|" && command[i - 1] === ">") continue;
      push(i, pair ? ch + ch : ch);
      if (pair) i++;
      start = i + 1;
    }
  }
  if (quote || depth > 0) return undefined;
  push(command.length);
  seps.pop();
  return { segments, seps, piped };
}

/** Words of one simple command with quotes removed. Undefined when the quoting is not plain. */
function shellWords(segment: string): string[] | undefined {
  const words: string[] = [];
  let i = 0;
  while (i < segment.length) {
    while (i < segment.length && /\s/.test(segment[i]!)) i++;
    if (i >= segment.length) break;
    let word = "";
    while (i < segment.length && !/\s/.test(segment[i]!)) {
      const ch = segment[i]!;
      if (ch === "'") {
        const close = segment.indexOf("'", i + 1);
        if (close < 0) return undefined;
        word += segment.slice(i + 1, close);
        i = close + 1;
      } else if (ch === "\"") {
        let j = i + 1;
        while (j < segment.length && segment[j] !== "\"") {
          if (segment[j] === "\\" && j + 1 < segment.length) {
            const next = segment[j + 1]!;
            word += next === "\"" || next === "\\" || next === "$" || next === "`" ? next : "\\" + next;
            j += 2;
          } else {
            word += segment[j]!;
            j++;
          }
        }
        if (j >= segment.length) return undefined;
        i = j + 1;
      } else if (ch === "\\" && i + 1 < segment.length) {
        word += segment[i + 1]!;
        i += 2;
      } else {
        word += ch;
        i++;
      }
    }
    words.push(word);
  }
  return words;
}

/** Commands whose exit 1 is an answer ("no match", "not found", "false", "files differ") rather than an error. */
const PROBE_PROGRAMS = new Set(["grep", "egrep", "fgrep", "rg", "which", "test", "[", "[[", "diff", "cmp", "pgrep"]);
const WRAPPER_WORDS = new Set(["sudo", "time", "env", "nice", "nohup"]);

/** The program a simple command runs and its arguments, past wrappers and variable assignments. */
function programOf(segment: string): { program: string; rest: string[] } | undefined {
  const words = shellWords(segment);
  if (!words || words.length === 0) return undefined;
  let w = 0;
  while (w < words.length && (WRAPPER_WORDS.has(words[w]!) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[w]!))) w++;
  return { program: (words[w] ?? "").replace(/^.*\//, ""), rest: words.slice(w + 1) };
}

function isProbeOrCd(segment: string): boolean {
  const p = programOf(segment);
  if (!p) return false;
  return p.program === "cd" || PROBE_PROGRAMS.has(p.program) || (p.program === "command" && (p.rest[0] === "-v" || p.rest[0] === "-V"));
}

/**
 * The program that decides the exit status of `command`, looking through `ssh host '...'` and `bash -c '...'`.
 * Undefined when an earlier command could have failed silently and ended the line with its own status: the last
 * pipeline is joined to earlier commands by `&&` or `||` and one of those is not a probe or a `cd`
 * (`make && grep -q ok build.log` stops at a failing make with make's exit status).
 */
function exitDecider(command: string, depth = 0): { program: string; piped: boolean } | undefined {
  const split = splitShell(command);
  if (!split || split.segments.length === 0) return undefined;
  let k = split.segments.length - 1;
  while (k > 0 && split.seps[k - 1] === "|") k--;
  if (k > 0 && (split.seps[k - 1] === "&&" || split.seps[k - 1] === "||")) {
    for (let j = k - 1; j >= 0; j--) {
      if (!isProbeOrCd(split.segments[j]!)) return undefined;
      if (j > 0 && (split.seps[j - 1] === ";" || split.seps[j - 1] === "\n" || split.seps[j - 1] === "&")) break;
    }
  }
  const decided = programOf(split.segments[split.segments.length - 1]!);
  if (!decided) return undefined;
  const { program, rest } = decided;
  // ssh exits with the remote command's status, and `sh -c` with its script's; look inside when the command is the last word.
  const wraps = program === "ssh" || ((program === "bash" || program === "sh" || program === "zsh") && rest.some((x) => /^-[a-z]*c[a-z]*$/.test(x)));
  if (wraps && depth < 3 && rest.length > 0) {
    const inner = exitDecider(rest[rest.length - 1]!, depth + 1);
    return inner ? { program: inner.program, piped: inner.piped || split.piped } : undefined;
  }
  if (program === "command" && (rest[0] === "-v" || rest[0] === "-V")) return { program: "command -v", piped: split.piped };
  return { program, piped: split.piped };
}

/**
 * Check runners: tests, builds, linters and type checks, the agent's own feedback loop. A failure of one of these is
 * counted apart from other tool failures. Decided from the command line alone, never from the output:
 * - npm, pnpm, yarn, bun: test, t, build, lint, typecheck, check, or `run <script>` with one of those names (with an
 *   optional `:suffix`, e.g. `test:unit`); `npx`, `bunx`, `pnpm exec`, `pnpm dlx`, `yarn dlx` before a runner below.
 * - vitest, jest, mocha, pytest, tsc, eslint, ruff, mypy, pyright, ctest, `prettier --check`, `playwright test`,
 *   `python -m pytest|mypy|ruff`.
 * - cargo test, build, check, clippy, nextest; go test, build, vet; node --test; deno test, check, lint; make;
 *   `cmake --build`.
 * Every top-level command on the line must be a runner or a `cd`, with `head`, `tail` or `tee` allowed after a pipe.
 * A command run through `bash -c`, `ssh`, a script file or anything else vrel cannot read with confidence is not a
 * check.
 */
const CHECK_SCRIPT = /^(?:test|t|build|lint|typecheck|type-check|check)(?::[\w.-]+)?$/;
const CHECK_PROGRAMS = new Set(["vitest", "jest", "mocha", "pytest", "tsc", "eslint", "ruff", "mypy", "pyright", "ctest", "make"]);
const CHECK_SUBCOMMANDS: Record<string, readonly string[]> = {
  cargo: ["test", "build", "check", "clippy", "nextest"],
  go: ["test", "build", "vet"],
  deno: ["test", "check", "lint"],
};
const PIPE_READERS = new Set(["head", "tail", "tee"]);

function isCheckRunner(program: string, args: readonly string[], depth = 0): boolean {
  const first = args.find((a) => !a.startsWith("-")) ?? "";
  if (program === "npm" || program === "pnpm" || program === "yarn" || program === "bun") {
    if ((program === "pnpm" && (first === "exec" || first === "dlx")) || (program === "yarn" && first === "dlx")) {
      const at = args.indexOf(first);
      return depth < 2 && args.length > at + 1 && isCheckRunner(args[at + 1]!, args.slice(at + 2), depth + 1);
    }
    if (first === "run" || first === "run-script") {
      const script = args.slice(args.indexOf(first) + 1).find((a) => !a.startsWith("-")) ?? "";
      return CHECK_SCRIPT.test(script);
    }
    return CHECK_SCRIPT.test(first);
  }
  if (program === "npx" || program === "bunx") {
    const at = args.findIndex((a) => !a.startsWith("-"));
    return depth < 2 && at >= 0 && isCheckRunner(args[at]!.replace(/@[^/]*$/, ""), args.slice(at + 1), depth + 1);
  }
  if (CHECK_PROGRAMS.has(program)) return true;
  if (program === "prettier") return args.includes("--check");
  if (program === "playwright") return first === "test";
  if (program === "node") return args[0] === "--test";
  if (program === "cmake") return args[0] === "--build";
  if (/^python3?$/.test(program)) return args[0] === "-m" && ["pytest", "mypy", "ruff"].includes(args[1] ?? "");
  const subs = CHECK_SUBCOMMANDS[program];
  return subs !== undefined && subs.includes(first);
}

/** True when a command line is a check run (a test, build, linter or type check); see the runner list above. */
export function isCheckCommand(command: string): boolean {
  const split = splitShell(command);
  if (!split || split.segments.length === 0) return false;
  let runner = false;
  for (let i = 0; i < split.segments.length; i++) {
    const p = programOf(split.segments[i]!);
    if (!p || !p.program) return false;
    if (p.program === "cd") continue;
    if (i > 0 && split.seps[i - 1] === "|" && PIPE_READERS.has(p.program)) continue;
    if (!isCheckRunner(p.program, p.rest)) return false;
    runner = true;
  }
  return runner;
}

const EXIT_HEADER = /^(?:exit code:? ?-?\d+\.?|(?:command|process) exited with code -?\d+\.?|command output:?|output:?|wall time.*|chunk id.*|original token count.*)$/i;

/**
 * True when a non-zero exit is the command's answer, not a failure. Deliberately small:
 * - 141 (SIGPIPE) from a command line with a pipe: a reader such as `head` stopped reading on purpose.
 * - 1 from grep, egrep, fgrep, rg, which, test, `[`, `[[`, diff, cmp, pgrep or `command -v` as the command that sets
 *   the exit status (the last one on the line, also inside `ssh host '...'` or `bash -c '...'`), with no error text
 *   in the output. A combined stdout and stderr can't be split, so any error-looking line keeps it a failure.
 * A command with a here-document, unbalanced quotes or `!` is never excused, nor one whose last pipeline follows `&&` or
 * `||` after a command that is not a probe or a `cd`: that command may have failed with no output and ended the line.
 */
export function isAnswerExit(command: string, exitCode: number, output: string): boolean {
  if (exitCode !== 1 && exitCode !== 141) return false;
  const decider = exitDecider(command);
  if (!decider) return false;
  if (exitCode === 141) return decider.piped;
  if (!PROBE_PROGRAMS.has(decider.program) && decider.program !== "command -v") return false;
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !EXIT_HEADER.test(line));
  return !lines.some((line) => ERRORISH.test(line) || WRAPPER_ERROR.test(line));
}

// A wrapper that runs the probe speaks only when it fails: `sudo: a password is required`, `bash: line 1: …`.
const WRAPPER_ERROR = /^(?:sudo|doas|ssh|bash|sh|zsh|dash|env|timeout|nohup|nice|xargs|stdbuf):\s/;

/** One-line human preview of a tool's primary argument, redacted. */
export function primaryArg(rawArgs: string, max = 160): string {
  const arg = extractToolArg(rawArgs);
  if (!arg) return "";
  const shellish = arg.key === "command" || arg.key === "cmd" || arg.key === "CommandLine" || arg.key === "commandLine" ||
    arg.key === "script" || arg.key === "input";
  const value = arg.isPath ? shortenPath(arg.value) : shellish ? shellCommand(arg.value) : arg.value;
  return oneLine(value, max);
}

const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const TAG_RE = /<\/?[a-z_]+(?:_error|_result|error|stderr|stdout)?>/gi;
const ERRORISH = /error|fail|not found|no such|denied|cannot|can't|could not|exception|panic|traceback|invalid|refused|timed? ?out|missing|unexpected|undefined|abort|fatal|not exist/i;
const HEADERISH = /^(command output:?|output:?|stderr:?|stdout:?|script (completed|failed)\.?|wall time .*|exit code:? ?\d*\.?|command exited with code \d+\.?|process exited with code \d+\.?)$/i;

/** Distills raw tool output or an error detail into one actionable line: `exit 1: missing semicolon`. */
export function errorSnippet(raw: string, max = 140): string {
  const text = redactSecrets(raw).replace(ANSI_RE, "").replace(TAG_RE, " ");
  const lines = text.split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim()).filter((l) => l.length > 0);
  if (lines.length === 0) return "";
  const exitMatch = /(?:exit(?:ed)?(?: with)?(?: code| status)?|exit code|returned)\s*:?\s*(-?\d+)/i.exec(text.slice(0, 600));
  const exitCode = exitMatch && exitMatch[1] && exitMatch[1] !== "0" ? exitMatch[1] : "";
  const body = lines.filter((l) => !HEADERISH.test(l));
  // Prefer a real diagnostic line over stack frames, passing test lines, or section headings.
  const score = (l: string): number => {
    if (/^(?:[✔✓]\s|PASS\b|ok\s+\S|at\s|\^+$|~+|File ")/.test(l)) return -1;
    if (/^(?:[✖✗✕]\s*)?(?:failing tests|failures|failed tests|test failures)\s*:?$/i.test(l)) return 1;
    if (/\b[A-Za-z]*(Error|Exception)\b\s*[:[]|\berror(\[[A-Z0-9]+\])?:|\bERROR\b|fatal:|panicked at|command not found|No such file|does not exist|not found|ENOENT|ECONNREFUSED|deadlock detected/i.test(l)) return 4;
    if (/^[✖✗✕]\s|\bFAILED\b|--- FAIL:/.test(l)) return 3;
    if (/fail|denied|cannot|can't|could not|refused|timed? ?out|invalid|missing|unexpected|abort/i.test(l)) return 2;
    return ERRORISH.test(l) ? 1 : 0;
  };
  let errLine = body.find((l) => score(l) >= 0) ?? body[0] ?? lines[0]!;
  let best = -1;
  for (const l of body) {
    const sc = score(l);
    if (sc > best) {
      best = sc;
      errLine = l;
    }
    if (sc === 4) break;
  }
  if (best <= 0) errLine = body.find((l) => score(l) >= 0) ?? body[0] ?? lines[0]!;
  const composed = exitCode && !new RegExp(`exit(?:ed)?.{0,12}${exitCode}`, "i").test(errLine)
    ? `exit ${exitCode}: ${errLine}`
    : errLine;
  return oneLine(composed, max);
}

export interface ToolCallView {
  name: string;
  display: string;
  args: string;
  arg: string;
  result: string;
  failed: boolean;
  status: Span["status"] | "requested";
  durationMs?: number;
  spanIndex: number;
}

/**
 * Pairs a turn's tool spans with the transcript messages that carry their arguments and output.
 * Matching prefers an exact call id, then identical output text, then call order among unused
 * same-name calls whose output does not contradict the span, so a failed span never borrows a
 * sibling call's successful output.
 */
export function toolCallsForTurn(turn: Turn): ToolCallView[] {
  const msgs = turn.messages
    .map((m, i) => ({ m, i }))
    .filter(({ m }) => Boolean(m.toolName));
  const used = new Set<number>();
  const out: ToolCallView[] = [];

  const spanCountByName = new Map<string, number>();
  for (const s of turn.spans) {
    if (s.kind !== "llm") spanCountByName.set(s.name, (spanCountByName.get(s.name) ?? 0) + 1);
  }
  const msgCountByName = new Map<string, number>();
  for (const { m } of msgs) {
    if (m.toolName) msgCountByName.set(m.toolName, (msgCountByName.get(m.toolName) ?? 0) + 1);
  }

  const take = (span: Span): (typeof msgs)[number] | undefined => {
    const byId = msgs.find(({ m, i }) => !used.has(i) && m.toolCallId !== undefined && m.toolCallId === span.id);
    if (byId) return byId;
    if (span.detail) {
      const byText = msgs.find(({ m, i }) => !used.has(i) && m.toolName === span.name && m.toolResult === span.detail);
      if (byText) return byText;
    }
    return msgs.find(({ m, i }) => {
      if (used.has(i) || m.toolName !== span.name || m.toolCallId !== undefined) return false;
      if (span.status === "error") {
        if (!span.detail) {
          return (spanCountByName.get(span.name) ?? 0) === 1 && (msgCountByName.get(span.name) ?? 0) === 1 && !m.toolResult;
        }
        return !m.toolResult || m.toolResult === span.detail;
      }
      return !span.detail || !m.toolResult || m.toolResult === span.detail;
    });
  };

  for (let si = 0; si < turn.spans.length; si++) {
    const span = turn.spans[si]!;
    if (span.kind === "llm") continue;
    const hit = take(span);
    if (hit) used.add(hit.i);
    const args = hit?.m.toolArgs ?? "";
    const result = span.status === "error" ? (span.detail || hit?.m.toolResult || "") : (hit?.m.toolResult || span.detail || "");
    out.push({
      name: span.name,
      display: shortToolName(span.name),
      args: redactSecrets(args),
      arg: primaryArg(args),
      result: redactSecrets(result),
      failed: span.status === "error",
      status: span.status,
      durationMs: span.durationMs,
      spanIndex: si,
    });
  }
  for (const { m, i } of msgs) {
    if (used.has(i)) continue;
    const args = m.toolArgs ?? "";
    out.push({
      name: m.toolName!,
      display: shortToolName(m.toolName!),
      args: redactSecrets(args),
      arg: primaryArg(args),
      result: redactSecrets(m.toolResult ?? ""),
      failed: false,
      status: "requested",
      spanIndex: -1,
    });
  }
  return out;
}

export function turnHasError(turn: Turn): boolean {
  return turn.statusCode >= 400 || turn.spans.some((s) => s.status === "error");
}

export interface TurnError {
  tool: string;
  display: string;
  arg: string;
  args: string;
  snippet: string;
  output: string;
  spanIndex: number;
  /** What makes two calls "the same call": the same key detectRetryLoops compares. Not redacted; never print it. */
  key: string;
}

/**
 * The identity of one call, shared by retry loops and failure grouping: the transcript's recorded argument hash where
 * there is one, else the command (or the whole argument text), else the primary argument, else the tool name.
 */
function callKey(turn: Turn, spanIndex: number, args: string, arg: string, name: string): string {
  const spanHash = spanIndex >= 0 ? turn.spans[spanIndex]?.attributes.find((a) => a.key === "vrel.args_hash")?.value : undefined;
  return spanHash ? `#${spanHash}` : (callSignature(args) || arg || name);
}

/** Every failure in a turn, each matched to the exact failing span's own args and output. */
export function turnErrors(turn: Turn): TurnError[] {
  const calls = toolCallsForTurn(turn);
  const out: TurnError[] = [];
  for (let si = 0; si < turn.spans.length; si++) {
    const span = turn.spans[si]!;
    if (span.status !== "error") continue;
    const call = calls.find((c) => c.spanIndex === si);
    const output = redactSecrets(call?.result || span.detail || "");
    out.push({
      tool: span.name,
      display: shortToolName(span.name),
      arg: call?.arg ?? "",
      args: call?.args ?? "",
      snippet: errorSnippet(output) || `${shortToolName(span.name)} failed`,
      output,
      spanIndex: si,
      key: callKey(turn, si, call?.args ?? "", call?.arg ?? "", span.name),
    });
  }
  if (out.length === 0 && turn.statusCode >= 400) {
    const body = turn.rawResponseJson ? errorSnippet(turn.rawResponseJson) : "";
    out.push({
      tool: `HTTP ${turn.statusCode}`,
      display: `HTTP ${turn.statusCode}`,
      arg: `${turn.method} ${turn.path}`,
      args: "",
      snippet: body || `${turn.method} ${turn.path} returned ${turn.statusCode}`,
      output: redactSecrets(turn.rawResponseJson),
      spanIndex: 0,
      key: `${turn.method} ${turn.path}`,
    });
  }
  return out;
}

export type { BustCause } from "./types.ts";

/**
 * The structured cause of a bust. Bundles exported before `cause` existed fall back to matching the
 * root-cause text, which covers both the old and the current wording.
 */
export function classifyBustCause(input: CacheAutopsy | string | undefined): BustCause {
  if (input && typeof input === "object" && input.cause) return input.cause;
  const rootCause = typeof input === "string" ? input : input?.rootCause ?? "";
  const lower = rootCause.toLowerCase();
  if (lower.startsWith("model changed")) return "modelSwitch";
  if (lower.startsWith("this model's cache was gone")) return "modelHandoff";
  if (lower.startsWith("mcp/tool") || lower.startsWith("tool count") || lower.startsWith("tool schema") || lower.startsWith("tool choice")) return "toolSchema";
  if (lower.startsWith("system prompt")) return "systemPrompt";
  if (lower.startsWith("request message")) return "messageEdit";
  if (lower.startsWith("compaction request")) return "compaction";
  if (lower.startsWith("cli version changed")) return "cliUpgrade";
  if (lower.startsWith("reasoning effort changed") || lower.startsWith("reasoning settings")) return "effortChange";
  if (lower.startsWith("cache expired after")) return /\(1h /.test(lower) ? "ttl" : "ttl5m";
  if (lower.startsWith("prefix unchanged on the wire") || lower.startsWith("model, system prompt, tools")) return "evicted";
  if ((lower.startsWith("idle ") || lower.startsWith("provider cache likely expired")) && lower.includes("likely expired")) return "idle";
  // Wording used before TTLs were measured: an idle gap of 5m or more with no change seen.
  if (lower.startsWith("cache ttl expired")) return "idle";
  return "other";
}

export const BUST_CAUSE_TITLE: Record<BustCause, string> = {
  modelSwitch: "Model switched mid-thread",
  modelHandoff: "This model's cache was gone when it ran again",
  toolSchema: "MCP/tool schema changed",
  systemPrompt: "System prompt changed",
  messageEdit: "Message history changed",
  compaction: "Compaction missed the cache",
  cliUpgrade: "CLI upgraded mid-thread",
  effortChange: "Reasoning settings changed",
  ttl: "1h cache expired after a pause",
  ttl5m: "5m cache expired after a pause",
  idle: "Cache likely expired after a pause",
  evicted: "Uncached despite an identical request",
  other: "Cause not in the transcript",
};

/** True whether the user was away or the agent was waiting on a job; the turn's evidence says which. */
const PAUSE_FIX = "After a pause longer than the cache lifetime the whole context is re-sent once. Before a long wait, compacting or continuing from a handoff means less is re-sent.";

/**
 * What to do about a bust whose cause the transcript does not record depends on the agent: only some can be rerun with
 * the request captured. Keyed by the turn's provider; the doctor joins the texts of the agents its busts came from.
 */
const UNKNOWN_CAUSE_FIX: Record<"anthropic" | "openai" | "gemini", string> = {
  anthropic: "For Claude Code, rerun under vrel claude to capture the request diff.",
  openai: "For Codex, a wire capture (vrel codex) needs API-key auth; a ChatGPT login is read from the transcript only.",
  // https://ai.google.dev/gemini-api/docs/caching (now served at https://aistudio.google.com/docs/caching, read
  // 2026-12-06): implicit caching "is opportunistic and offers no guaranteed retention window or cost savings", and
  // "the server evicts entries based on capacity and request routing".
  gemini: "For Antigravity and Gemini CLI, Google's implicit caching is opportunistic: it guarantees no retention window, and entries are evicted by capacity and request routing, so a drop with no recorded change may have no cause on the client side.",
};

/**
 * The fix for one bust: the cause's fix, except that a subagent's 5-minute cache has its own setting and an unknown
 * cause depends on the agent (`provider`, the turn's).
 */
export function bustFix(autopsy: CacheAutopsy | undefined, provider?: Turn["provider"]): string {
  const cause = classifyBustCause(autopsy);
  if (cause === "ttl5m" && autopsy?.rootCause.includes("5m subagent cache")) {
    return 'For Claude Code subagents, set subagentPromptCacheTtl to "1h" to keep the cache through pauses up to an hour (1h cache writes count as 2x input).';
  }
  if (cause === "toolSchema" && /^tool choice/i.test(autopsy?.rootCause ?? "")) {
    return "Keep tool choice the same through a thread: changing it re-sends the conversation that was cached.";
  }
  if (cause === "other" && (provider === "anthropic" || provider === "openai" || provider === "gemini")) {
    return `${UNKNOWN_CAUSE_LEAD} ${UNKNOWN_CAUSE_FIX[provider]}`;
  }
  return BUST_CAUSE_FIX[cause];
}

const UNKNOWN_CAUSE_LEAD = "The transcript doesn't record what changed.";

/** The fix for unknown-cause busts across the given providers, in a fixed order. */
export function unknownCauseFix(providers: ReadonlySet<Turn["provider"]>): string {
  const parts: string[] = [];
  for (const p of ["anthropic", "openai", "gemini"] as const) if (providers.has(p)) parts.push(UNKNOWN_CAUSE_FIX[p]);
  return parts.length > 0 ? `${UNKNOWN_CAUSE_LEAD} ${parts.join(" ")}` : BUST_CAUSE_FIX.other;
}

export const BUST_CAUSE_FIX: Record<BustCause, string> = {
  modelSwitch: "Each model keeps its own cache: keep one model per thread, and start a new thread to change models.",
  modelHandoff: "Each model keeps its own provider cache. If this repeats, one option is to give the other model its own thread or session so each cache is used back to back; the transcript does not show why this one lapsed.",
  toolSchema: "Tools come first in the cached prompt, so any change re-sends all of it. Add or disable MCP servers and tools between sessions, not mid-task.",
  systemPrompt: "Keep timestamps and volatile state out of the system prompt.",
  messageEdit: "Earlier messages were rewritten mid-thread; for Claude Code, rerun under vrel claude to see which one.",
  compaction: "The compaction request re-read the whole context uncached; start new threads before context fills.",
  cliUpgrade: "A new CLI version changes the system prompt and tools; upgrade between tasks, not mid-thread.",
  effortChange: "Changing reasoning effort or thinking settings mid-thread re-sends the context; keep one setting per thread.",
  ttl: PAUSE_FIX,
  ttl5m: 'For Claude Code, set promptCacheTtl to "1h" to keep the cache through pauses up to an hour (1h cache writes count as 2x input).',
  idle: `The transcript records no cache lifetime, so expiry is vrel's estimate from the gap. ${PAUSE_FIX}`,
  evicted: "Nothing vrel compares changed, so this is likely provider-side eviction. Fields vrel does not compare are not ruled out; diff the raw requests in an export if it repeats.",
  other: "The transcript doesn't record what changed. For Claude Code, rerun under vrel claude to capture the request diff.",
};

/**
 * What to do about a heavy block of context, by source (and tool or kind). One table for doctor, inspect and the TUI.
 */
export function contextFix(source: ContextSource, name?: string): string {
  const tool = name ? shortToolName(name) : "";
  if (source === "toolResult") {
    if (/^(?:Read|read_file|view_file|FileRead)$/.test(tool)) {
      return "Read only the range you need (an offset and a limit, or a search first) instead of whole files; every later request carries what was read.";
    }
    return "Limit the output before it enters the thread: pipe it through head or tail, narrow the search, or run it in a subagent so only the result comes back.";
  }
  if (source === "toolCall") {
    if (/^(?:Bash|exec_command|shell|run_command|CommandExecution)$/.test(tool)) {
      return "Put long scripts in a file and run the file; every later request carries the arguments of every call.";
    }
    return "Every later request carries long tool arguments; write large content to a file once instead of passing it around.";
  }
  if (source === "memory") return "Everything in memory files is sent on every request: trim them to what every task needs and move the rest into files the agent reads on demand.";
  if (source === "toolDefs") return "Disable MCP servers and skills this project does not use; their definitions are sent on every request.";
  if (source === "injected" && (name === "file" || name === "edited_text_file")) {
    return "Every request carries the files the harness attached: point the agent at the part you need, and start a fresh thread once they stop mattering.";
  }
  if (source === "injected") return "Every request carries harness context: disable skills, MCP servers and hooks this project does not use.";
  if (source === "startup" || source === "system") {
    return "Every request carries start-up context: disable MCP servers and skills this project does not use, and trim memory files.";
  }
  if (source === "prompt" || source === "image") return "Large pastes stay in the thread: save them to a file and point the agent at it.";
  return "Start a fresh thread for new work; `vrel handoff` prints a redacted brief to start it with.";
}

/** How vrel knows: the evidence behind each cause, for `doctor --json` findings. */
export const BUST_CAUSE_EVIDENCE: Record<BustCause, string> = {
  modelSwitch: "The model differs from the previous request's on the same conversation (recorded in the transcript or reported by the API's cache diagnostics).",
  modelHandoff: "Models took turns. Compared with this model's own last call, its cache read dropped when it ran again, and another model ran in between. Another model's calls do not evict this model's cache, and the transcript does not show why it lapsed; `vrel inspect <id>` (cacheBusts[].rootCause) names, for each bust, the models that ran in between and the gap since this model's own call.",
  toolSchema: "The tool list, or the captured request's tool choice, differs from the previous request's (captured on the wire, reported by the client, or reported by the API's cache diagnostics).",
  systemPrompt: "The system prompt differs from the previous request's (captured on the wire, reported by the client, or reported by the API's cache diagnostics).",
  messageEdit: "An earlier message in the request differs from what was sent before (captured on the wire, reported by the client, or reported by the API's cache diagnostics).",
  compaction: "The turn is the compaction request itself, as recorded in the transcript.",
  cliUpgrade: "The CLI version recorded in the transcript changed between the two turns.",
  effortChange: "The reasoning effort or thinking settings differ between the two turns, as recorded in the transcript or the captured request.",
  ttl: "The gap since the previous call was at least the 1-hour lifetime of the last cache write. Whether a user prompt or the agent (a tool result or notification) ended each gap is in `vrel inspect <id>`: cacheBusts[].rootCause, for the session ids in this finding's sessions[].",
  ttl5m: "The gap since the previous call was at least the 5-minute lifetime of the last cache write. Whether a user prompt or the agent (a tool result or notification) ended each gap is in `vrel inspect <id>`: cacheBusts[].rootCause, for the session ids in this finding's sessions[].",
  idle: "The turn followed a gap at least as long as vrel's heuristic floor for the provider (5m, or 30m for OpenAI GPT-5.6 and later). The transcript records no cache lifetime and the floor is not a guaranteed provider lifetime, so expiry is likely, not certain.",
  evicted: "Model, system prompt, tools, messages, reasoning settings and tool choice were identical on the wire; the provider served it uncached. Other request fields were not compared.",
  other: "Cache reads dropped and nothing recorded in the transcript explains it.",
};

function shortModel(model: string): string {
  return model.length > 22 ? `${model.slice(0, 21)}…` : model;
}

/** Heading above a bust's root cause: the short label, or the kind of bust where the label is the root cause itself. */
export function bustHeading(turn: Turn, prev?: Turn): string {
  const label = bustLabel(turn, prev);
  return turn.autopsy && label === turn.autopsy.rootCause ? BUST_CAUSE_TITLE[classifyBustCause(turn.autopsy)] : label;
}

/** Short human label for a bust: `Model switched a -> b`, `Cache expired after a 1h 12m gap (1h cache)`. */
export function bustLabel(turn: Turn, prev?: Turn): string {
  const a = turn.autopsy;
  if (!a) return "";
  const cause = classifyBustCause(a);
  switch (cause) {
    case "modelSwitch": {
      const m = /\((.+) -> (.+)\)/.exec(a.rootCause);
      return m ? `Model switched ${shortModel(m[1]!)} -> ${shortModel(m[2]!)}` : "Model switched";
    }
    case "toolSchema":
      if (/order mutated|reorder/i.test(a.rootCause)) return "MCP tools reordered";
      if (/count/i.test(a.rootCause)) return "Tool list changed";
      if (/^tool choice/i.test(a.rootCause)) return "Tool choice changed";
      return "Tool schema changed";
    case "ttl":
    case "ttl5m":
    case "cliUpgrade":
    case "effortChange":
      return a.rootCause;
    case "idle": {
      if (a.rootCause.startsWith("Idle ") || a.rootCause.startsWith("Provider cache likely expired")) return a.rootCause;
      const prevEnd = prev ? (prev.startedAtMs ?? 0) + prev.durationMs : 0;
      const gap = prev && turn.startedAtMs && prevEnd > 0 ? turn.startedAtMs - prevEnd : 0;
      return gap > 0 ? `Cache likely expired after a ${fmtMs(gap)} gap` : "Cache likely expired";
    }
    case "modelHandoff": {
      const between = /: (.+) ran in between/.exec(a.rootCause);
      return between ? `Cache gone after ${shortModel(between[1]!)} ran` : BUST_CAUSE_TITLE.modelHandoff;
    }
    case "other": {
      const gap = /after a (\S+(?: \S+)?) gap/.exec(a.rootCause) ?? /after (\S+(?: \S+)?) idle/.exec(a.rootCause);
      return gap ? `Cache dropped after a ${gap[1]} gap (cause unknown)` : "Cache dropped (cause unknown)";
    }
    default:
      return BUST_CAUSE_TITLE[cause];
  }
}

function lastMessageText(turn: Turn, role: "user" | "assistant"): string {
  for (let i = turn.messages.length - 1; i >= 0; i--) {
    const m = turn.messages[i]!;
    if (m.role === role && !m.toolName && m.content.trim()) return m.content;
  }
  return "";
}

/** Strips agent-harness wrappers so a prompt reads as what the person asked. */
export function cleanPrompt(raw: string): string {
  let body = raw;
  const userReq = /<user_request>\s*([\s\S]*?)\s*<\/user_request>/i.exec(body);
  if (userReq && userReq[1]) body = userReq[1];
  if (/^\s*Context handoff\s*\(/i.test(body)) {
    const idx = body.lastIndexOf("\nUser message:\n");
    if (idx >= 0) body = body.slice(idx + "\nUser message:\n".length);
  }
  let text = body.replace(/<[a-z_-]+>[\s\S]*?<\/[a-z_-]+>/gi, " ").replace(/^\[[^\]\n]{0,200}\]\s*/, "");
  text = text.replace(/\s+/g, " ").trim();
  return text || raw.replace(/\s+/g, " ").trim();
}

export function turnPrompt(turn: Turn): string {
  return lastMessageText(turn, "user");
}

export function turnReply(turn: Turn): string {
  return lastMessageText(turn, "assistant");
}

export interface TurnSummary {
  icon: string;
  tone: "error" | "bust" | "hit" | "cold";
  text: string;
}

/** What actually happened in a turn, in one line: the failure, the bust, the command run, or the reply. */
export function summarizeTurn(turn: Turn, prev?: Turn): TurnSummary {
  const errs = turnErrors(turn);
  if (errs.length > 0) {
    const e = errs[0]!;
    return { icon: "✕", tone: "error", text: oneLine(`${e.display}: ${e.snippet}`) };
  }
  const calls = toolCallsForTurn(turn);
  const tone: TurnSummary["tone"] = turn.autopsy?.status === "bust" ? "bust" : turn.autopsy?.status === "hit" ? "hit" : "cold";
  const icon = tone === "bust" ? "⚡" : tone === "hit" ? "●" : "○";
  if (tone === "bust") {
    const to = /-> (.+)\)$/.exec(turn.autopsy?.rootCause ?? "");
    const label = classifyBustCause(turn.autopsy) === "modelSwitch" && to ? `Model switch -> ${to[1]}` : bustLabel(turn, prev);
    const call = calls[0];
    const tail = call ? ` · ${call.display}${call.arg ? ` ${call.arg}` : ""}` : "";
    return { icon, tone, text: oneLine(`${label}${tail}`) };
  }
  if (calls.length > 0) {
    const c = calls[0]!;
    const more = calls.length > 1 ? ` (+${calls.length - 1})` : "";
    return { icon, tone, text: oneLine(c.arg ? `${c.display}: ${c.arg}${more}` : `${c.display}${more}`) };
  }
  const reply = turnReply(turn);
  if (reply) return { icon, tone, text: oneLine(reply) };
  const thinking = turn.messages.find((m) => m.thinking)?.thinking ?? "";
  if (thinking) return { icon, tone, text: oneLine(`thinking: ${thinking}`) };
  const prompt = turnPrompt(turn);
  if (prompt) return { icon, tone, text: oneLine(`prompt: ${cleanPrompt(prompt)}`) };
  const llm = turn.spans.find((s) => s.kind === "llm");
  if (llm?.detail) return { icon, tone, text: oneLine(llm.detail) };
  return { icon, tone, text: oneLine(`${turn.method} ${turn.path} · ${fmtTokens(turn.context.outputTokens)} out`) };
}

export interface RetryLoop {
  tool: string;
  display: string;
  /** Failed runs of this one call that were part of a loop (at least RETRY_LOOP_MIN failures in a row). */
  failures: number;
  /** Every call of this tool, failed or not. */
  calls: number;
  /** The longest run of this call failing back to back. */
  maxStreak: number;
  /** The call that looped (its primary argument). */
  topArg: string;
  /** Same as `failures`: a loop is one call. Kept for the JSON shape. */
  topArgFailures: number;
  latestTurnIndex: number;
  latestTurnNumber: number;
  latestSnippet: string;
  /** The call's identity (as TurnError.key). Not redacted; used only to tell loops apart, never printed. */
  signature: string;
}

/** The same call failing this many times in a row is a loop; twice is a retry. */
export const RETRY_LOOP_MIN = 3;

/**
 * Finds retry loops: one call (tool plus `callSignature`) failing at least RETRY_LOOP_MIN times back to back, with no
 * other call of that tool in between. Each loop is one call; a tool that fails often on different calls is not a loop,
 * and those failures are counted as errors, not here.
 */
export function detectRetryLoops(store: VrelStore): RetryLoop[] {
  const runs = new Map<string, { key: string; streak: number }>();
  const loops = new Map<string, RetryLoop>();
  const calls = new Map<string, number>();
  for (let ti = 0; ti < store.turns.length; ti++) {
    const turn = store.turns[ti]!;
    for (const call of toolCallsForTurn(turn)) {
      if (call.status === "requested") continue;
      calls.set(call.name, (calls.get(call.name) ?? 0) + 1);
      const run = runs.get(call.name) ?? { key: "", streak: 0 };
      runs.set(call.name, run);
      if (!call.failed) {
        run.key = "";
        run.streak = 0;
        continue;
      }
      const key = callKey(turn, call.spanIndex, call.args, call.arg, call.name);
      run.streak = run.key === key ? run.streak + 1 : 1;
      run.key = key;
      if (run.streak < RETRY_LOOP_MIN) continue;
      const id = `${call.name}\u0000${key}`;
      let loop = loops.get(id);
      if (!loop) {
        loop = {
          tool: call.name, display: call.display, failures: 0, calls: 0, maxStreak: 0, topArg: call.arg.slice(0, 80), topArgFailures: 0,
          latestTurnIndex: -1, latestTurnNumber: 0, latestSnippet: "", signature: key,
        };
        loops.set(id, loop);
      }
      // The run's earlier failures are counted when it becomes a loop.
      loop.failures += run.streak === RETRY_LOOP_MIN ? RETRY_LOOP_MIN : 1;
      loop.topArgFailures = loop.failures;
      loop.maxStreak = Math.max(loop.maxStreak, run.streak);
      loop.latestTurnIndex = ti;
      loop.latestTurnNumber = turn.index;
      loop.latestSnippet = errorSnippet(call.result) || `${call.display} failed`;
    }
  }
  const out = Array.from(loops.values());
  for (const loop of out) loop.calls = calls.get(loop.tool) ?? 0;
  out.sort((a, b) => b.failures - a.failures || b.maxStreak - a.maxStreak);
  return out;
}

export type EventKind = "tool" | "error" | "bust" | "prompt" | "reply" | "log";

export interface SessionEvent {
  id: string;
  kind: EventKind;
  turnIndex: number;
  turnNumber: number;
  spanIndex: number;
  label: string;
  text: string;
  durationMs?: number;
  level: "ok" | "error" | "warn" | "info";
}

const NOISE_LOG = /^\S+ · \d+ output tokens$/;

/**
 * A readable, chronological stream of what happened: prompts, every tool call with its command,
 * every failure with its error, every cache bust with its cost, and proxy or OTel warnings.
 */
export function buildSessionEvents(store: VrelStore): SessionEvent[] {
  const events: SessionEvent[] = [];
  const turnPos = new Map<string, number>();
  let lastPrompt = "";
  const logsByTurn = new Map<string, VrelStore["logs"]>();
  const looseLogs: VrelStore["logs"] = [];
  if (store.provenance !== "transcript") {
    for (const log of store.logs) {
      if (log.level !== "WARN" && log.level !== "ERR") continue;
      if (NOISE_LOG.test(log.message)) continue;
      if (log.source === "vrel.cache" || /^CACHE BUST/.test(log.message)) continue;
      if (log.turnId) {
        const list = logsByTurn.get(log.turnId) ?? [];
        list.push(log);
        logsByTurn.set(log.turnId, list);
      } else {
        looseLogs.push(log);
      }
    }
  }
  for (let ti = 0; ti < store.turns.length; ti++) {
    const turn = store.turns[ti]!;
    turnPos.set(turn.id, ti);
    const base = { turnIndex: ti, turnNumber: turn.index };
    const prompt = turnPrompt(turn);
    if (prompt && prompt !== lastPrompt) {
      events.push({ ...base, id: `${turn.id}:prompt`, kind: "prompt", spanIndex: -1, label: "Prompt", text: oneLine(cleanPrompt(prompt), 220), level: "info" });
      lastPrompt = prompt;
    }
    if (turn.autopsy?.status === "bust") {
      const a = turn.autopsy;
      events.push({
        ...base, id: `${turn.id}:bust`, kind: "bust", spanIndex: -1, label: "BUST",
        text: oneLine(`${bustLabel(turn, store.turns[ti - 1])} (${fmtTokens(a.wastedTokens)} tok re-sent)`, 220), level: "warn",
      });
    }
    const errs = turnErrors(turn);
    const calls = toolCallsForTurn(turn);
    const hasCodexCmdExec = turn.spans.some((s) => s.name === "CommandExecution");
    for (let si = 0; si < turn.spans.length; si++) {
      const span = turn.spans[si]!;
      if (span.kind === "llm") {
        if (span.status === "error") {
          const e = errs.find((x) => x.spanIndex === si);
          events.push({
            ...base, id: `${turn.id}:${si}`, kind: "error", spanIndex: si, label: shortToolName(span.name),
            text: e?.snippet ?? oneLine(span.detail || "failed"), durationMs: span.durationMs, level: "error",
          });
        }
        continue;
      }
      if (hasCodexCmdExec && span.name === "exec" && span.status !== "error") continue;
      const call = calls.find((c) => c.spanIndex === si);
      if (span.status === "error") {
        const e = errs.find((x) => x.spanIndex === si);
        const snippet = e?.snippet ?? "failed";
        const text = e?.arg ? `${snippet}  ← ${e.arg}` : snippet;
        events.push({
          ...base, id: `${turn.id}:${si}`, kind: "error", spanIndex: si, label: shortToolName(span.name),
          text: oneLine(text, 220), durationMs: span.durationMs, level: "error",
        });
      } else {
        const text = call?.arg || oneLine(span.detail, 160) || "";
        events.push({
          ...base, id: `${turn.id}:${si}`, kind: "tool", spanIndex: si, label: shortToolName(span.name),
          text, durationMs: span.status === "streaming" ? undefined : span.durationMs, level: span.status === "warn" ? "warn" : "ok",
        });
      }
    }
    for (const call of calls) {
      if (call.status !== "requested") continue;
      events.push({
        ...base, id: `${turn.id}:req:${call.name}:${events.length}`, kind: "tool", spanIndex: -1, label: call.display,
        text: call.arg || "(requested)", level: "ok",
      });
    }
    if (errs.length > 0 && !turn.spans.some((s) => s.status === "error")) {
      const e = errs[0]!;
      events.push({ ...base, id: `${turn.id}:http`, kind: "error", spanIndex: 0, label: e.display, text: e.snippet, level: "error" });
    }
    const reply = turnReply(turn);
    if (reply && calls.length === 0) {
      events.push({ ...base, id: `${turn.id}:reply`, kind: "reply", spanIndex: -1, label: "Reply", text: oneLine(reply, 220), durationMs: turn.durationMs, level: "info" });
    }
    for (const log of logsByTurn.get(turn.id) ?? []) {
      const dup = log.level === "ERR" && turn.spans.some((s) => {
        if (s.status !== "error") return false;
        const baseName = s.name.replace(/\s*\([^)]*\)$/, "");
        return log.message.includes(s.name) || (baseName.length >= 4 && log.message.includes(baseName));
      });
      if (dup) continue;
      events.push({
        ...base, id: log.id, kind: "log", spanIndex: -1, label: log.source,
        text: oneLine(log.message, 220), durationMs: log.durationMs, level: log.level === "ERR" ? "error" : "warn",
      });
    }
  }
  for (const log of looseLogs) {
    events.push({
      id: log.id, kind: "log", turnIndex: -1, turnNumber: 0, spanIndex: -1, label: log.source,
      text: oneLine(log.message, 220), durationMs: log.durationMs, level: log.level === "ERR" ? "error" : "warn",
    });
  }
  return events;
}

const EDIT_TOOLS = /edit|write|replace|patch|create|multi_edit|str_replace|apply/i;
const SHELL_URL_RE = /\b[A-Za-z][A-Za-z0-9+.-]{0,15}:\/\/[^\s'"`)]+/g;
const KNOWN_FILE_EXT = "(?:json|tsx?|jsx?|mjs|cjs|py|go|rs|toml|ya?ml|md|sql|sh|css|html|xml|lock|c|cc|cpp|h|hpp|java|rb|php|swift|kt|vue|svelte|prisma|proto|tf|csv|txt)";
const QUOTED_VALID_SLASH_PATH = /^(?:\/|\.\.?\/)?(?:[^"'\\\r\n/]+\/)+[^"'\\\r\n/]+\.[A-Za-z][A-Za-z0-9]{0,7}$/;
const QUOTED_VALID_BARE_FILE = new RegExp(`^[^"'\\\\\\r\\n/]+\\.${KNOWN_FILE_EXT}$`);
const SHELL_SLASH_PATH = /(?:^|[\s'"(=:,])((?:\/|\.\.?\/)?(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z][A-Za-z0-9]{0,7})(?=$|[\s'"`:;,)=])/g;
const SHELL_BARE_FILE = new RegExp(`(?:^|[\\s'"(=:,])([A-Za-z0-9._-]+\\.${KNOWN_FILE_EXT})(?=$|[\\s'"\`:;,)=])`, "g");
const TEXT_FLAG_PREV_RE = /^(?:-[a-zA-Z]*m|--message|--title|--body|--subject|--notes|-e|--regexp|--pattern|--format|--pretty|--grep|--author|--label)$/;
const TEXT_FLAG_EQ_RE = /^--(?:message|title|body|subject|notes|regexp|pattern|format|pretty|grep|author|label)=/;
const TEXT_ONLY_CMDS = new Set(["echo", "printf"]);
const PATTERN_FIRST_CMDS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack", "sed", "awk", "jq"]);

interface ShellToken {
  text: string;
  quoted: boolean;
  quoteInner: string;
  start: number;
  end: number;
  flagEqPrefix: string;
}

function tokenizeShellSegment(seg: string, baseOffset: number): ShellToken[] {
  const tokens: ShellToken[] = [];
  let i = 0;
  while (i < seg.length) {
    while (i < seg.length && /\s/.test(seg[i]!)) i++;
    if (i >= seg.length) break;
    const start = i;
    const ch = seg[i]!;
    if (ch === '"' || ch === "'") {
      const close = seg.indexOf(ch, i + 1);
      if (close < 0) break;
      tokens.push({
        text: seg.slice(i, close + 1),
        quoted: true,
        quoteInner: seg.slice(i + 1, close),
        start: baseOffset + start,
        end: baseOffset + close + 1,
        flagEqPrefix: "",
      });
      i = close + 1;
      continue;
    }
    // Unquoted token, possibly ending in --flag="..." or --flag='...'
    let eqQuoteIdx = -1;
    let qChar = "";
    while (i < seg.length && !/\s/.test(seg[i]!)) {
      if ((seg[i] === '"' || seg[i] === "'") && i > start && seg[i - 1] === "=") {
        eqQuoteIdx = i;
        qChar = seg[i]!;
        const close = seg.indexOf(qChar, i + 1);
        i = close >= 0 ? close + 1 : seg.length;
        break;
      }
      i++;
    }
    if (eqQuoteIdx >= 0 && seg[i - 1] === qChar) {
      tokens.push({
        text: seg.slice(start, i),
        quoted: true,
        quoteInner: seg.slice(eqQuoteIdx + 1, i - 1),
        start: baseOffset + start,
        end: baseOffset + i,
        flagEqPrefix: seg.slice(start, eqQuoteIdx),
      });
    } else {
      tokens.push({
        text: seg.slice(start, i),
        quoted: false,
        quoteInner: "",
        start: baseOffset + start,
        end: baseOffset + i,
        flagEqPrefix: "",
      });
    }
  }
  return tokens;
}

function isStructuralQuotedPath(candidate: string): boolean {
  if (!candidate || candidate.length > 160) return false;
  if (/[;&|$><\r\n]/.test(candidate)) return false;
  if (candidate.includes("/")) {
    if (!QUOTED_VALID_SLASH_PATH.test(candidate)) return false;
    if (/\.[A-Za-z0-9]{1,8}\s+/.test(candidate)) return false;
    return true;
  }
  return QUOTED_VALID_BARE_FILE.test(candidate);
}

/** Files the session read or changed, newest first, from tool path arguments and shell commands. */
export function filesTouched(store: VrelStore, limit = 15): Array<{ path: string; actions: string[] }> {
  const map = new Map<string, string[]>();
  const order: string[] = [];
  const record = (rawPath: string, action: string): void => {
    const path = redactSecrets(rawPath.trim());
    if (!path || path.startsWith("http://") || path.startsWith("https://")) return;
    if (path.startsWith("/dev/") || path.startsWith("/proc/") || path.startsWith("/sys/")) return;
    let actions = map.get(path);
    if (!actions) {
      actions = [];
      map.set(path, actions);
      order.push(path);
    }
    if (!actions.includes(action)) actions.push(action);
  };
  for (let ti = store.turns.length - 1; ti >= 0; ti--) {
    for (const call of toolCallsForTurn(store.turns[ti]!)) {
      const arg = extractToolArg(call.args);
      if (!arg) continue;
      if (arg.isPath) {
        record(arg.value, EDIT_TOOLS.test(call.name) ? "edited" : "read");
        continue;
      }
      // Also pull source paths from shell commands (e.g. Codex CommandExecution / Bash).
      // Cap scanned length so huge live-proxy tool payloads stay strictly linear-time, and strip URLs first.
      let scrubbed = arg.value.slice(0, 4096).replace(SHELL_URL_RE, " ");
      const matchedSpans: Array<[number, number]> = [];
      const sepRe = /&&|\|\||[;|\n]/g;
      let segStart = 0;
      let sepMatch: RegExpExecArray | null;
      const segments: Array<{ text: string; offset: number }> = [];
      while ((sepMatch = sepRe.exec(scrubbed)) !== null) {
        segments.push({ text: scrubbed.slice(segStart, sepMatch.index), offset: segStart });
        segStart = sepMatch.index + sepMatch[0].length;
      }
      segments.push({ text: scrubbed.slice(segStart), offset: segStart });

      for (const seg of segments) {
        const tokens = tokenizeShellSegment(seg.text, seg.offset);
        if (tokens.length === 0) continue;
        // Skip leading env assignments (FOO=bar) to find the command verb
        let cmdIdx = 0;
        while (cmdIdx < tokens.length && !tokens[cmdIdx]!.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[cmdIdx]!.text)) cmdIdx++;
        const cmdVerb = (tokens[cmdIdx]?.text ?? "").split("/").pop()?.toLowerCase() ?? "";
        if (TEXT_ONLY_CMDS.has(cmdVerb)) continue;
        let positionalCount = 0;
        for (let ti2 = cmdIdx + 1; ti2 < tokens.length; ti2++) {
          const tok = tokens[ti2]!;
          const prev = tokens[ti2 - 1]!;
          const isFlag = !tok.quoted && tok.text.startsWith("-");
          const takesPrevArg = !prev.quoted && TEXT_FLAG_PREV_RE.test(prev.text);
          const isEqTextFlag = tok.flagEqPrefix.length > 0 && TEXT_FLAG_EQ_RE.test(tok.flagEqPrefix);
          if (!isFlag && !takesPrevArg && !tok.flagEqPrefix) positionalCount++;
          if (!tok.quoted) continue;
          if (takesPrevArg || isEqTextFlag) continue;
          if (PATTERN_FIRST_CMDS.has(cmdVerb) && positionalCount === 1) continue;
          const candidate = tok.quoteInner.trim();
          if (isStructuralQuotedPath(candidate)) {
            record(candidate, "referenced");
            matchedSpans.push([tok.start, tok.end]);
          }
        }
      }
      // Blank out matched quoted file paths so their trailing tokens aren't double-recorded as bare filenames.
      if (matchedSpans.length > 0) {
        let out = "";
        let pos = 0;
        for (const [s, e] of matchedSpans) {
          out += scrubbed.slice(pos, s) + " ";
          pos = e;
        }
        scrubbed = out + scrubbed.slice(pos);
      }
      let m: RegExpExecArray | null;
      SHELL_SLASH_PATH.lastIndex = 0;
      while ((m = SHELL_SLASH_PATH.exec(scrubbed)) !== null) {
        record(m[1]!, "referenced");
      }
      SHELL_BARE_FILE.lastIndex = 0;
      while ((m = SHELL_BARE_FILE.exec(scrubbed)) !== null) {
        record(m[1]!, "referenced");
      }
    }
  }
  return order.slice(0, limit).map((path) => ({ path, actions: (map.get(path) ?? []).slice() }));
}

export interface HandoffContext {
  contextFillRatio: number;
  latestContextTokens: number;
  contextWindow: number;
  avgCacheHitRatio: number;
  totalCostUsd: number;
  unpricedTurns: number;
  /** Where the context went, for the line naming the heaviest items still in the window. */
  context?: ContextReport;
}

/** A redacted markdown brief for continuing this work in a fresh thread. */
/**
 * Maps the detailed window's turn numbers onto the whole session's. They differ only when the window skipped the
 * start of a very large transcript; the last turn is the same in both loads.
 */
export function turnNumberOffset(window: Turn[], all: Turn[]): number {
  const last = window[window.length - 1];
  if (!last || all.length === 0) return 0;
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i]!.id === last.id) return all[i]!.index - last.index;
  }
  return all[all.length - 1]!.index - last.index;
}

/**
 * `store` is the loaded window (full messages); `totals` is the whole session when the caller loaded it, for the
 * turn count, token total and cache section. Files, failures, prompts and the last reply come from the window.
 */
export function buildHandoff(store: VrelStore, ctx: HandoffContext, totals: VrelStore = store): string {
  const lines: string[] = [];
  const turns = store.turns;
  let firstPrompt = "";
  let latestPrompt = "";
  for (const t of turns) {
    const p = turnPrompt(t);
    if (p && !firstPrompt) firstPrompt = p;
    if (p) latestPrompt = p;
  }
  // Redact the whole text before cutting it, so a secret straddling the cut cannot leave its prefix behind.
  const clip = (s: string, n: number): string => {
    const safe = redactSecrets(s);
    return safe.length > n ? `${safe.slice(0, n - 1)}…` : safe;
  };
  const all = totals.turns;
  const totalTurns = all.length + (totals.truncatedTurns ?? 0);
  // Without a whole-session load, a transcript read from its tail has more turns than were counted.
  const unknownStart = totals === store && store.olderBytesSkipped === true;
  const partial = turns.length < totalTurns || unknownStart;
  const offset = totals === store ? 0 : turnNumberOffset(turns, all);
  lines.push(`# Fresh-thread handoff: ${store.sessionName}`);
  lines.push("");
  lines.push("## Task");
  lines.push(firstPrompt ? clip(cleanPrompt(firstPrompt), 1200) : "(first prompt not captured in this transcript window)");
  if (latestPrompt && latestPrompt !== firstPrompt) {
    lines.push("");
    lines.push("## Latest request");
    lines.push(clip(cleanPrompt(latestPrompt), 800));
  }
  lines.push("");
  lines.push("## State");
  const models = Array.from(new Set(all.map((t) => t.model).filter(isKnownModel)));
  const totalTokens = all.reduce((a, t) => a + t.context.cachedTokens + t.context.uncachedInputTokens + t.context.outputTokens, 0);
  const countText = unknownStart ? `More than ${totalTurns} turns` : `${totalTurns} turns`;
  const tokenScope = unknownStart ? ` in the last ${turns.length}` : "";
  lines.push(`- ${countText} on ${models.slice(0, 3).join(", ") || "unknown model"}, ${fmtTokens(totalTokens)} tokens${tokenScope}`);
  const fill = ctx.contextWindow > 0
    ? `${Math.round(ctx.contextFillRatio * 100)}% full (${fmtTokens(ctx.latestContextTokens)} of ${fmtTokens(ctx.contextWindow)})`
    : `${fmtTokens(ctx.latestContextTokens)}, window size unknown`;
  lines.push(`- Context ${fill}, cache hit ${(ctx.avgCacheHitRatio * 100).toFixed(0)}%`);
  const heavy = (ctx.context?.heaviest ?? []).filter((item) => item.inWindow).sort((a, b) => b.tokens - a.tokens).slice(0, 2);
  if (heavy.length > 0) {
    const named = heavy.map((item) => {
      // context.ts imports this module, so the title is spelled out here rather than imported from there.
      const tool = shortToolName(item.name ?? "tool");
      const what = item.source === "toolResult" ? `${tool} output` : item.source === "toolCall" ? `${tool} call`
        : item.source === "memory" ? `memory file ${item.name ?? ""}`.trim() : item.name ? `${item.source} ${item.name}` : item.source;
      return `${what} ${fmtTokens(item.tokens)} (T${item.turn}${item.label ? ` ${clip(item.label, 60)}` : ""})`;
    });
    lines.push(`- Heaviest items still in context (estimated): ${named.join(", ")}; a fresh thread starts without them`);
  }
  if (partial) lines.push(`- Prompts, files touched, failing commands and the last reply below cover the last ${turns.length} turns`);
  const files = filesTouched(store);
  if (files.length > 0) {
    lines.push("");
    lines.push("## Files touched");
    for (const f of files) lines.push(`- ${f.path} (${f.actions.join(", ")})`);
  }
  const failures: Array<{ turn: Turn; err: TurnError }> = [];
  for (const t of turns) for (const err of turnErrors(t)) failures.push({ turn: t, err });
  if (failures.length > 0) {
    lines.push("");
    lines.push(`## Failing commands (${failures.length}, latest first)`);
    for (const { turn, err } of failures.slice(-5).reverse()) {
      lines.push(`- T${turn.index + offset} ${err.display}${err.arg ? ` \`${err.arg}\`` : ""}: ${err.snippet}`);
      const out = err.output.split("\n").slice(0, 12).join("\n").trim();
      if (out) {
        lines.push("```");
        lines.push(clip(out, 1500));
        lines.push("```");
      }
    }
  }
  const busts = all.filter((t) => t.autopsy?.status === "bust");
  if (busts.length > 0) {
    lines.push("");
    lines.push(unknownStart ? `## Cache (last ${turns.length} turns)` : "## Cache");
    const wasted = busts.reduce((a, t) => a + (t.autopsy?.wastedTokens ?? 0), 0);
    lines.push(`- ${busts.length} cache bust${busts.length === 1 ? "" : "s"}, ${fmtTokens(wasted)} cached tokens re-sent uncached`);
    for (const t of busts.slice(-3)) lines.push(`- T${t.index}: ${t.autopsy!.rootCause}`);
  }
  const lastReply = [...turns].reverse().map(turnReply).find((r) => r.length > 0);
  if (lastReply) {
    lines.push("");
    lines.push("## Last assistant reply");
    lines.push(clip(lastReply.trim(), 1200));
  }
  lines.push("");
  lines.push("## Next step");
  const lastTurnFailed = turns.length > 0 && turnHasError(turns[turns.length - 1]!);
  lines.push(lastTurnFailed
    ? "Review the latest failure above before re-running, fix the root cause, then continue the task."
    : "Continue the task from the latest request and state above.");
  return redactSecrets(lines.join("\n"));
}
