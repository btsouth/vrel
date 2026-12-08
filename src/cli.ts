import { createReadStream, mkdirSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { runApp } from "tui";
import { agentServer } from "tui/agent";
import { agentAllows } from "./agent-policy.ts";
import { exportBundle, loadBundle, redactSecrets } from "./bundle.ts";
import { createDemoStore } from "./demo-data.ts";
import { planLaunch } from "./launch.ts";
import { createLineObserver, runMcpWrapper } from "./mcp-wrap.ts";
import { parseJson } from "./sse-parser.ts";
import { replayTurn, startVrelProxy } from "./proxy.ts";
import { boundedLabel, discoverLocalSessions, loadContextHistory, loadLocalSession, sessionAgent, watchLocalSession, type DiscoveredSession } from "./sessions.ts";
import {
  collectCrossSessionStats,
  collectDoctorReport,
  collectFleetRows,
  computeSessionAnalytics,
  countDiscovered,
  formatDoctorReport,
  formatStatsReport,
  pickFleetSessions,
  toShareDoctorReport,
  toShareStats,
  type FleetCacheEntry,
  type FleetDiscovery,
  type FleetSessionRow,
} from "./stats.ts";
import { buildHandoff } from "./insight.ts";
import { buildInspectReport, CliError, demoSession, loadSessionTotals, formatInspectText, resolveSession, SCHEMA_VERSION, sessionParentId, type ResolvedSession } from "./inspect.ts";
import type { Turn, VrelStore } from "./types.ts";
import { createVrelUi, type SessionChoice } from "./ui/app.ts";

const VERSION = "0.1.1";

const EXIT_CODES = "Exit codes: 0 success, 1 runtime failure (e.g. session not found), 2 usage error.";

function printHelp(): void {
  console.log(`vrel ${VERSION} | the debugger for coding agent sessions

Everyday commands:
  vrel                      Open Fleet across recent local agent sessions
  vrel doctor [--days 7]    Cache-bust causes, failing commands, retry loops,
                            and where the context went
  vrel stats [--days 7]     Tokens, cache hit rate, and tool hotspots across sessions
                            Flags: --all, --share (anonymous), --json
  vrel demo                 Built-in demo trace (turn 5 cache bust)

For agents and scripts (no TTY needed; JSON goes to stdout, progress to stderr):
  vrel doctor --json        Diagnosis across recent sessions
  vrel stats --json         Token and cache totals across sessions
  vrel sessions             List local sessions with ids, as JSON
  vrel inspect latest       One session as JSON: busts, failures, loops, context
  vrel handoff latest       Redacted markdown brief to continue in a fresh thread
  JSON output carries "schemaVersion": 1. With --json, errors print
  {"schemaVersion":1,"error":{"code","message","hint"}} on stdout and the
  same message as text on stderr. Dollar estimates appear only with --usd.
  ${EXIT_CODES}

Live wire capture & advanced:
  vrel claude [args...]     Run Claude Code through local reverse proxy
  vrel codex [args...]      Run Codex CLI through local reverse proxy (API-key auth)
  vrel serve [--port 4319]  Start live reverse proxy + OTLP receiver + TUI
  vrel mcp                  MCP server that lets an agent drive a running vrel TUI
  vrel mcp -- <cmd...>      Wrap MCP stdio server and send spans to VREL_URL
  vrel open <file>          Open a portable .vrel.json trace bundle
  vrel replay <file> [turn] Replay a captured turn against the upstream API
  vrel opencode / gemini    Experimental agent wrappers
  vrel help <command>       Help for one command (same as vrel <command> --help)
  vrel --version            Print version

Local only: no account, no telemetry, nothing uploaded. https://vrel.dev`);
}

interface CommandHelp {
  purpose: string;
  usage: string;
  flags: Array<[string, string]>;
  examples: string[];
  notes?: string[];
}

const REPORT_FLAGS: Array<[string, string]> = [
  ["--days N", "Look back N days (default 7; 0 means all time)"],
  ["--all", "Every session regardless of age (same as --days 0)"],
  ["--json", "Print JSON (schemaVersion 1) instead of the text report"],
  ["--share", "Anonymize project names and paths so the output can be shared"],
  ["--usd", "Include estimated API-equivalent cost in USD. Without it, JSON has no *Usd field and no unpricedTurns"],
];

const WRAPPER_HELP = (name: string, product: string): CommandHelp => ({
  purpose: `Run ${product} through vrel's local reverse proxy and save the captured turns as a .vrel.json bundle.`,
  usage: `vrel ${name} [--port N] [${name} args...]`,
  flags: [["--port N", "Proxy port (default: a free port)"]],
  examples: [`vrel ${name}`, `vrel ${name} --port 4319`, `vrel ${name} --help   (passed through to ${name})`],
  notes: [
    `Every other argument, including --help, goes to ${name} unchanged. vrel exits with ${name}'s exit code.`,
    "Bundles are saved to ~/.vrel/sessions (or to the file path in $VREL_EXPORT).",
    ...(name === "claude"
      ? ["Works with a Claude subscription login or an API key."]
      : ["Capture needs API-key auth. A ChatGPT or Google account login does not route through the proxy; vrel still reads those sessions from their transcripts."]),
  ],
});

const COMMAND_HELP: Record<string, CommandHelp> = {
  doctor: {
    purpose: "Find cache-bust causes, failing commands, retry loops, and where the context went across recent local sessions.",
    usage: "vrel doctor [--days N | --all] [--json] [--share] [--usd]",
    flags: REPORT_FLAGS,
    examples: ["vrel doctor", "vrel doctor --days 1 --json", "vrel doctor --all --share"],
    notes: [
      "JSON: generatedAt, days, since (window start, ISO; null for all time), findings[] (id, kind, severity, title, evidence, impact, fix, sessions), bustCauses, failures, retryLoops, contextPressureCount, contextPressure, and context. Live sessions grow, so two runs can differ; generatedAt says when this one was made. duplicateRequestsSkipped counts requests a forked or copied transcript repeats from another session in the scan (same provider message or response id); each is counted once.",
      "Context pressure counts only sessions whose context window is known: recorded in the transcript (Codex), proven for a Claude model by a prompt above 200k (the 1M window) or an automatic compaction at or below 200k (the 200k window) in that same session, or the model's own when it has one size (1M for Opus 4.7 and later, Sonnet 5 and later, Haiku 5.5 and Fable). One session never decides another's window. An Opus 4.6 or Sonnet 4.6 session that shows neither, and Gemini and Antigravity sessions (their transcripts record no window), are never counted.",
      "findings[] order (stable): severity (error, then warn), then impact.basis (resent, carried, count), then impact.tokens, then impact.count, both descending, then id. Every id is unique in a report and stable between runs on the same data; vrel inspect gives a finding in one session the same id.",
      "impact: count; tokens; basis: \"resent\" (uncached input sent again after a cache bust), \"carried\" (tokens times the later requests that carried them, mostly read from cache; not comparable with resent), or \"count\" (no token figure); sessions (every session the finding covers; sessions[] lists at most the top few: by tokens for busts and context items, by size for start-up, the latest failure of each top call for tool failures, fullest first for context pressure); cachedTokens and uncachedTokens for carried findings (estimated per request from its own cache share).",
      "Failures: errorCount failed of toolCallCount tool calls (toolErrorRate); checkErrorCount of them ran a test, build, linter or type check, decided from the command name only, and otherErrorCount the rest. failures[].calls[] (call, failures, sessions, example {sessionId, turn, error}): the tool's most repeated failing calls, at most 5, grouped by the same call identity retry loops use; call and error are redacted and clipped. retryLoops[] (id, tool, call, failures, maxStreak): one call failing at least 3 times in a row; maxStreak is its longest run.",
      "context: inputTokens; input[] (source, name, path, tokens, measured): every input token by what was being read, summing to inputTokens, one row per memory file with its path where the transcript records it (the 12 largest; the rest merged by name); startup[] (agent, sessions, excludedSessions, medianTokens, parts, split, shareOfInput, carryTokens, carryCachedTokens): what a session sends before the first prompt, as the median over main sessions whose first request is in the window and that started fresh (subagents, resumed sessions and sessions begun earlier are excludedSessions; memory files merged in parts); heaviest[] (source, name, path, tokens, turn, label, requests, carryTokens, carryCachedTokens, sessionId): single items by tokens times the requests that carried them; unattributedTokens. --share never shows a path, a call or an error text.",
      "Sources: startup, system, toolDefs, memory, injected, prompt, reply, thinking, toolCall, toolResult, image, compaction, other. Each request's growth is measured from usage; the split inside a request is estimated from text length (about ±15%). measured is true only for a size taken from a recorded token count on its own or for a block that was at least 90% of its step. Context sizes are tokens only, never dollars.",
      "Finding kinds: cacheBust, retryLoop, toolFailure, contextPressure, contextItem (id context-item.<source>.<name>), startupContext (id startup-context.<agent>).",
    ],
  },
  stats: {
    purpose: "Token use, cache hit rate, model mix, and tool hotspots across recent local sessions.",
    usage: "vrel stats [--days N | --all] [--json] [--share] [--usd]",
    flags: REPORT_FLAGS,
    examples: ["vrel stats", "vrel stats --days 30 --json", "vrel stats --all --share"],
    notes: [
      "JSON: generatedAt, days, since (window start, ISO; null for all time), then the totals. Live sessions grow, so two runs can differ. duplicateRequestsSkipped counts requests a forked or copied transcript repeats from another session; each is counted once. projects[] and models[] are the top six by tokens.",
      "--share names a model only when the whole name is a public one; any other name is custom-model.",
    ],
  },
  sessions: {
    purpose: "List discovered local Claude Code, Codex, Gemini, and vrel sessions, newest first, as JSON.",
    usage: "vrel sessions [--limit N] [--json]",
    flags: [
      ["--limit N", "List at most N sessions (default 40; 0 lists all)"],
      ["--json", "JSON output (the default; accepted for symmetry)"],
    ],
    examples: ["vrel sessions", "vrel sessions --limit 5", "vrel sessions --limit 0 --json"],
    notes: [
      'Output: {"schemaVersion":1,"generatedAt","scope","found":[...],"listed":N,"sessions":[...]}; each session has id, kind, agent, label, sizeBytes, modified, path (and parentSessionId when known).',
      'agent names the tool that wrote the transcript: "claude-code", "codex", "antigravity" (Antigravity IDE and CLI) or "gemini-cli"; null for a .vrel.json bundle. kind is the transcript family: "claude", "codex", "gemini" (Antigravity and Gemini CLI) or "vrel".',
      "found[] counts every session on disk per tool at any age (all time, not the 7-day window of doctor and stats; scope says so), with subagent transcripts counted apart, however many are listed; listed is the length of sessions[].",
      "Pass an id (or a unique prefix) to vrel inspect or vrel handoff.",
    ],
  },
  inspect: {
    purpose: "Inspect one session headlessly: tokens, context, cache busts, failures, retry loops, files touched, findings, and per-turn summaries.",
    usage: "vrel inspect [latest | <id> | <id-prefix> | <path> | demo] [flags]",
    flags: [
      ["--turns N", "List the N most recent turns in turns[] (default 50; 0 lists none, as --no-turns). Turns that findings[] or context.heaviest[] refer to are listed too, marked referenced: true"],
      ["--no-turns", "Leave out turns[]"],
      ["--usd", "Include estApiCostUsd (estimated API-equivalent cost); left out by default"],
      ["--full", "Every failure with its full (redacted) output instead of clipped recent ones"],
      ["--text", "Short human summary instead of JSON"],
      ["--json", "JSON output (the default)"],
    ],
    examples: ["vrel inspect latest", "vrel inspect 3f2a91 --no-turns", "vrel inspect ~/.vrel/sessions/claude-x.vrel.json --full", "vrel inspect latest --text"],
    notes: [
      "<path> is a transcript (.jsonl/.json) or a .vrel.json bundle. With no target it inspects the latest session, and fails with no_sessions (exit 1) when there are none. 'demo' inspects the demo trace; its report has the same keys plus session.demo: true. A wire-capture bundle keeps its most recent 200 requests; session.droppedTurns says how many earlier ones it let go (they are in no total).",
      "toolCalls: calls, failed, failureRate, checkFailures (failed tests, builds, linters and type checks, decided from the command name only), otherFailures. Each failures[] entry has check. A retry loop is one call failing at least 3 times in a row.",
      "Totals, cache busts, failures, retry loops and findings cover every turn of the session. turns[] and filesTouched cover the most recent loaded turns; the scope object says what each part covers.",
      "context: latest, peak, window (the context window when the transcript records it, this session proves it or the model has only one size, else null), windowSource (recorded, session, model, or null), fillRatio (null when window is null), and where the context went: composition[] (the latest request by source, name and path), input[] (every input token by what was being read), inputTokens, heaviest[] (turn, label, path, tokens, requests, carryTokens, carryCachedTokens, inWindow, fix), startup (tokens, split, freshStart, parts, carryTokens, carryCachedTokens), unattributedTokens, earlierTokens. A memory file whose path the transcript records has its own row with path. Each turns[] entry has growthTokens (what its prompt gained since the previous request; not newTokens) and added[] (source, name, path, tokens, measured, label), which sum to it.",
      "heaviest[].tokens is the block's size when it entered; composition[] sums everything of that source, name and path in the latest request (every copy, after any model-switch rescale), so the two differ when a file was attached more than once, the model changed, or the item is no longer in the window (inWindow false).",
      "findings[] have the ids vrel doctor gives the same finding. scope.turns says which turns turns[] holds and scope.moreTurns how to get the rest.",
      'session.agent names the tool that wrote the transcript ("claude-code", "codex", "antigravity", "gemini-cli"; null for a bundle or the demo); session.kind is the transcript family as in vrel sessions.',
      "Ids and prefixes come from 'vrel sessions'; an ambiguous prefix is a usage error that names how many sessions match and lists the newest 10.",
      "Transcript text is redacted for secrets. Long strings are clipped and say so (outputTruncated, turnsOmitted, failuresOmitted).",
    ],
  },
  handoff: {
    purpose: "Print a redacted markdown brief for continuing a session in a fresh thread (what the TUI's c key copies).",
    usage: "vrel handoff <latest | id | id-prefix | path> [--json]",
    flags: [["--json", "Wrap it as {\"schemaVersion\":1,\"session\",\"markdown\"}"]],
    examples: ["vrel handoff latest", "vrel handoff 3f2a91 > handoff.md", "vrel handoff latest --json"],
  },
  demo: {
    purpose: "Open the TUI on a built-in demo trace (turn 5 cache bust). Needs an interactive terminal.",
    usage: "vrel demo",
    flags: [],
    examples: ["vrel demo", "vrel inspect demo   (headless JSON of the same trace)"],
  },
  open: {
    purpose: "Open a portable .vrel.json trace bundle in the TUI. Needs an interactive terminal.",
    usage: "vrel open <file.vrel.json>",
    flags: [],
    examples: ["vrel open ~/.vrel/sessions/claude-20260101T000000000Z.vrel.json", "vrel inspect <file.vrel.json>   (headless)"],
  },
  serve: {
    purpose: "Start the live reverse proxy and OTLP receiver with the TUI. Needs an interactive terminal.",
    usage: "vrel serve [--port N]",
    flags: [["--port N", "Port to listen on (default 4319)"]],
    examples: ["vrel serve", "vrel serve --port 5000", "ANTHROPIC_BASE_URL=http://127.0.0.1:4319/anthropic claude"],
  },
  mcp: {
    purpose: "Either serve an MCP server that lets an agent drive a running vrel TUI, or wrap an MCP stdio server to record its spans.",
    usage: "vrel mcp\n       vrel mcp -- <cmd> [args...]",
    flags: [],
    examples: ["claude mcp add vrel -- vrel mcp", "vrel mcp -- npx -y @modelcontextprotocol/server-filesystem .", "VREL_URL=http://127.0.0.1:4319/v1/mcp-event vrel mcp -- ./my-server"],
    notes: [
      "vrel mcp alone speaks MCP on stdin/stdout with snapshot and act tools; start 'vrel' in a terminal for it to drive.",
      "Everything after -- is passed to the wrapped server unchanged; vrel exits with its exit code.",
    ],
  },
  replay: {
    purpose: "Replay a captured turn from a .vrel.json bundle against the upstream API and print both as JSON.",
    usage: "vrel replay <file.vrel.json> [turn]",
    flags: [],
    examples: ["vrel replay session.vrel.json", "vrel replay session.vrel.json 5"],
    notes: ["Exits 1 when the replayed request fails."],
  },
  tail: {
    purpose: "Read newline-delimited JSON from a file or stdin and print each valid JSON line compactly.",
    usage: "vrel tail [file | -]",
    flags: [],
    examples: ["vrel tail events.jsonl", "cat events.jsonl | vrel tail"],
  },
  claude: WRAPPER_HELP("claude", "Claude Code"),
  codex: WRAPPER_HELP("codex", "Codex CLI"),
  gemini: WRAPPER_HELP("gemini", "Gemini CLI"),
  opencode: WRAPPER_HELP("opencode", "opencode"),
};

const HELP_WIDTH = 84;

/** Word-wraps to HELP_WIDTH; continuation lines get `indent`. */
function wrap(text: string, first: string, indent: string): string[] {
  const out: string[] = [];
  let line = first;
  let empty = true;
  for (const word of text.split(" ")) {
    if (!empty && line.length + 1 + word.length > HELP_WIDTH) {
      out.push(line);
      line = indent + word;
    } else {
      line += empty ? word : ` ${word}`;
    }
    empty = false;
  }
  out.push(line);
  return out;
}

function formatCommandHelp(name: string, help: CommandHelp): string {
  const lines = [...wrap(help.purpose, `vrel ${name}: `, "  "), "", `Usage: ${help.usage}`];
  const flags: Array<[string, string]> = [...help.flags, ["-h, --help", "Show this help"]];
  const width = Math.max(...flags.map(([f]) => f.length)) + 2;
  lines.push("", "Flags:");
  for (const [flag, text] of flags) lines.push(...wrap(text, `  ${flag.padEnd(width)}`, " ".repeat(width + 2)));
  lines.push("", "Examples:");
  for (const example of help.examples) lines.push(`  ${example}`);
  if (help.notes && help.notes.length > 0) {
    lines.push("");
    for (const note of help.notes) lines.push(...wrap(note, "", "  "));
  }
  lines.push("", EXIT_CODES);
  return lines.join("\n");
}

function wantsHelp(rest: string[]): boolean {
  return rest.includes("--help") || rest.includes("-h");
}

type FlagKind = "bool" | "value";

interface ParsedArgs {
  flags: Map<string, string>;
  positionals: string[];
}

function usageError(cmd: string, message: string, code = "usage_error"): CliError {
  return new CliError(code, message, `Run 'vrel ${cmd} --help' for usage.`, 2);
}

/** Strict parsing for vrel's own commands: unknown flags and stray arguments are usage errors. */
function parseArgs(cmd: string, rest: string[], spec: Record<string, FlagKind>, maxPositionals: number): ParsedArgs {
  const flags = new Map<string, string>();
  const positionals: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg.startsWith("-") && arg !== "-") {
      const eq = arg.indexOf("=");
      const name = eq >= 0 ? arg.slice(0, eq) : arg;
      const kind = spec[name];
      if (kind === undefined) throw usageError(cmd, `Unknown flag for vrel ${cmd}: ${name}`, "unknown_flag");
      if (kind === "bool") {
        if (eq >= 0) throw usageError(cmd, `Flag ${name} takes no value`, "bad_flag_value");
        flags.set(name, "true");
        continue;
      }
      const value = eq >= 0 ? arg.slice(eq + 1) : rest[i + 1];
      if (value === undefined || (eq < 0 && value.startsWith("--"))) throw usageError(cmd, `Flag ${name} needs a value`, "missing_flag_value");
      if (eq < 0) i += 1;
      // Keeping the last of two values would silently ignore one of them.
      if (flags.has(name)) throw usageError(cmd, `Flag ${name} was given more than once`, "repeated_flag");
      flags.set(name, value);
      continue;
    }
    if (positionals.length >= maxPositionals) throw usageError(cmd, `Unexpected argument for vrel ${cmd}: ${arg}`, "unexpected_argument");
    positionals.push(arg);
  }
  return { flags, positionals };
}

function intFlag(cmd: string, parsed: ParsedArgs, name: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const raw = parsed.flags.get(name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isInteger(n) || n < min || n > max) {
    throw usageError(cmd, `Flag ${name} needs an integer from ${min}${max < Number.MAX_SAFE_INTEGER ? ` to ${max}` : " up"}, got '${raw}'`, "bad_flag_value");
  }
  return n;
}

/** Dollar estimates and the turns they could not price: present in JSON only with --usd. */
const USD_KEY = /Usd$|^unpricedTurns$|^unpriced$/;

/** `usd` false drops every USD_KEY field at any depth, so tokens are the only figures an agent sees by default. */
function printJson(value: unknown, usd = true): void {
  console.log(usd ? JSON.stringify(value, null, 2) : JSON.stringify(value, (key, v: unknown) => (USD_KEY.test(key) ? undefined : v), 2));
}

let jsonErrors = false;

function parsePort(args: string[], fallback: number): number {
  const idx = args.indexOf("--port");
  if (idx >= 0 && args[idx + 1]) {
    const n = Number(args[idx + 1]);
    if (Number.isInteger(n) && n >= 0 && n <= 65535) return n;
  }
  return fallback;
}

function createEmptyLiveStore(port: number, sessionName: string): VrelStore {
  return {
    mode: "live",
    provenance: "wire",
    sessionName,
    proxyPort: port,
    turns: [],
    logs: [],
    latencySamplesMs: [],
    p95SamplesMs: [],
  };
}

function externalUpstream(value: string | undefined, ownPort: number): string | undefined {
  if (!value) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const isLoopback = host === "localhost" || /^127(?:\.\d{1,3}){3}$/.test(host) || host === "[::1]";
  const parsedPort = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  if (isLoopback && ownPort > 0 && parsedPort === ownPort) return undefined;
  return value;
}

// The TUI's input-capture state, once it runs, so the MCP policy can refuse keys a modal or field would take.
let uiCapturingInput: () => boolean = () => false;

// One policy for both sides: the TUI listens with it, and `vrel mcp` serves the tools it gates.
const agent = agentServer({ name: "vrel", allow: (action) => agentAllows(action, () => uiCapturingInput()) });

// What to set by hand when the agent runs beside `vrel serve` instead of under a wrapper command.
const WINDOWS_BASE_URL_HINT: Record<string, string> = {
  claude: "ANTHROPIC_BASE_URL=http://127.0.0.1:4319/anthropic",
  codex: "OPENAI_BASE_URL=http://127.0.0.1:4319/openai/v1",
  opencode: "ANTHROPIC_BASE_URL=http://127.0.0.1:4319/anthropic or OPENAI_BASE_URL=http://127.0.0.1:4319/openai/v1",
  gemini: "GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:4319/gemini",
};

async function runWrappedAgent(cmdName: string, extraArgs: string[], port: number): Promise<void> {
  // Decided before the proxy starts: on Windows this finds the agent on PATH and reads an npm launcher.
  const launch = planLaunch(cmdName, extraArgs);
  if (launch.error) {
    console.error(`[vrel] cannot start '${cmdName}': ${launch.error}`);
    console.error(`[vrel] To capture it anyway, run 'vrel serve' and start ${cmdName} with ${WINDOWS_BASE_URL_HINT[cmdName] ?? "its base URL"} set.`);
    process.exitCode = 1;
    return;
  }
  const store = createEmptyLiveStore(port, cmdName);
  const proxy = await startVrelProxy({
    port, store,
    upstreamAnthropic: externalUpstream(process.env.ANTHROPIC_BASE_URL, port),
    upstreamOpenAI: externalUpstream(process.env.OPENAI_BASE_URL, port),
    upstreamGemini: externalUpstream(process.env.GEMINI_API_BASE_URL ?? process.env.GOOGLE_GEMINI_BASE_URL, port),
  });
  const base = `http://127.0.0.1:${proxy.port}`;
  const env: Record<string, string> = {
    ANTHROPIC_BASE_URL: `${base}/anthropic`,
    OPENAI_BASE_URL: `${base}/openai/v1`,
    GEMINI_API_BASE_URL: `${base}/gemini`,
    GOOGLE_GEMINI_BASE_URL: `${base}/gemini`,
    VREL_URL: process.env.VREL_URL ?? `${base}/v1/mcp-event`,
  };

  if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT === undefined) {
    env.OTEL_EXPORTER_OTLP_ENDPOINT = base;
    env.OTEL_EXPORTER_OTLP_PROTOCOL = "http/json";
  }
  console.error(`[vrel] proxy active at ${base} · wrapping ${cmdName}`);

  // The inherited environment includes credentials and client-specific settings.
  const savedEnv: Record<string, string | undefined> = {};
  for (const key of Object.keys(env)) {
    savedEnv[key] = process.env[key];
    process.env[key] = env[key];
  }
  const child = spawn(launch.command, launch.args, { stdio: "inherit" });
  for (const key of Object.keys(savedEnv)) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const interrupt = () => { child.kill("SIGINT"); };
  const terminate = () => { child.kill("SIGTERM"); };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  const exitCode = await new Promise<number>((resolve) => {
    child.on("exit", (code, signal) => resolve(code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1)));
    child.on("error", (err) => {
      console.error(`[vrel] failed to launch '${cmdName}': ${err.message}`);
      if (process.platform === "win32") {
        console.error(`[vrel] To capture it anyway, run 'vrel serve' and start ${cmdName} with ${WINDOWS_BASE_URL_HINT[cmdName] ?? "its base URL"} set.`);
      }
      resolve(1);
    });
  });

  process.exitCode = exitCode;
  try {
    await proxy.close();
    if (store.turns.length === 0) {
      console.error("[vrel] no turns captured");
      if (cmdName === "codex") {
        console.error("[vrel] Codex signed in with ChatGPT does not route through the proxy; wire capture needs API-key auth.");
        console.error("[vrel] The session transcript is still readable: run 'vrel' or 'vrel inspect latest'.");
      }
      return;
    }
    let file = process.env.VREL_EXPORT;
    if (!file) {
      const directory = join(homedir(), ".vrel", "sessions");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const stamp = new Date().toISOString().replace(/[-:.]/g, "");
      file = join(directory, `${cmdName}-${stamp}.vrel.json`);
    }
    exportBundle(store, file);
    const dropped = store.droppedTurns ? `; ${store.droppedTurns} earlier turn(s) were not kept, the capture holds the last ${store.turns.length}` : "";
    console.error(`[vrel] saved ${store.turns.length} turn(s) to ${file}${dropped}  (open with: vrel open ${file})`);
  } catch (error) {
    console.error(`[vrel] could not save session: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}

const TUI_COMMANDS = new Set(["auto", "open", "serve", "demo"]);
const PASSTHROUGH_COMMANDS = new Set(["claude", "codex", "opencode", "gemini"]);

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? "auto";
  const rest = args.slice(1);

  if (cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }
  if (cmd === "help") {
    const topic = rest[0];
    if (topic === undefined) {
      printHelp();
      return;
    }
    const help = COMMAND_HELP[topic];
    if (!help) throw new CliError("unknown_command", `No help for unknown command: ${topic}`, "Run 'vrel --help' for the command list.", 2);
    console.log(formatCommandHelp(topic, help));
    return;
  }
  if (cmd === "-v" || cmd === "--version") {
    if (rest.includes("--json")) console.log(JSON.stringify({ schemaVersion: SCHEMA_VERSION, version: VERSION }));
    else console.log(`vrel ${VERSION}`);
    return;
  }

  if (!PASSTHROUGH_COMMANDS.has(cmd)) {
    const ownArgs = cmd === "mcp" && rest[0] === "--" ? [] : rest;
    jsonErrors = ownArgs.includes("--json") || ((cmd === "inspect" || cmd === "sessions") && !ownArgs.includes("--text"));
    const help = COMMAND_HELP[cmd];
    if (help && wantsHelp(ownArgs)) {
      console.log(formatCommandHelp(cmd, help));
      return;
    }
  }

  if (cmd === "stats" || cmd === "doctor") {
    const parsed = parseArgs(cmd, rest, { "--days": "value", "--all": "bool", "--json": "bool", "--share": "bool", "--usd": "bool" }, 0);
    const asJson = parsed.flags.has("--json");
    const days = intFlag(cmd, parsed, "--days", parsed.flags.has("--all") ? 0 : 7, 0);
    const asShare = parsed.flags.has("--share");
    const asUsd = parsed.flags.has("--usd");
    const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
    const showProgress = !asJson && Boolean(process.stderr.isTTY);
    const onProgress = showProgress
      ? (done: number, total: number): void => {
          process.stderr.write(`\rScanning local sessions… ${done}/${total}`);
        }
      : undefined;
    if (cmd === "doctor") {
      const report = collectDoctorReport({ days, onProgress });
      if (showProgress) process.stderr.write("\r\x1b[K");
      if (asJson) printJson({ schemaVersion: SCHEMA_VERSION, ...(asShare ? toShareDoctorReport(report) : report) }, asUsd);
      else console.log(formatDoctorReport(report, useColor, asShare, asUsd));
      return;
    }
    const stats = collectCrossSessionStats({ days, onProgress });
    if (showProgress) process.stderr.write("\r\x1b[K");
    if (asJson) printJson({ schemaVersion: SCHEMA_VERSION, ...(asShare ? toShareStats(stats) : stats) }, asUsd);
    else console.log(formatStatsReport(stats, useColor, asShare, asUsd));
    return;
  }

  if (cmd === "sessions") {
    const parsed = parseArgs(cmd, rest, { "--json": "bool", "--limit": "value" }, 0);
    const limit = intFlag(cmd, parsed, "--limit", 40, 0);
    // Count everything on disk, as Fleet's card does, and read labels only for the sessions listed.
    let discovery: FleetDiscovery = { found: [] };
    const found = discoverLocalSessions({
      limit: 0,
      select: (all) => {
        discovery = countDiscovered(all);
        return limit > 0 ? all.slice(0, limit) : all;
      },
    });
    printJson({
      schemaVersion: SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      // found[] is every session on disk at any age; sessions[] is the newest, up to --limit. No time window applies.
      scope: { found: "all time: every session on disk, any age", sessions: limit > 0 ? `newest ${limit}` : "all, newest first" },
      found: discovery.found.map((f) => ({
        kind: f.agent === "vrel" || f.agent === "demo" ? f.agent : f.agent === "claude-code" ? "claude" : f.agent === "codex" ? "codex" : "gemini",
        agent: f.agent === "vrel" || f.agent === "demo" ? null : f.agent,
        sessions: f.sessions,
        subagents: f.subagents,
      })),
      listed: found.length,
      sessions: found.map((s) => {
        const entry: Record<string, unknown> = {
          id: s.id,
          kind: s.kind,
          agent: sessionAgent(s.kind, s.path, s.agent) ?? null,
          label: boundedLabel(s.label),
          sizeBytes: s.sizeBytes,
          modified: new Date(s.mtimeMs).toISOString(),
          path: s.path,
        };
        const parent = sessionParentId(s);
        if (parent) entry.parentSessionId = parent;
        return entry;
      }),
    });
    return;
  }

  if (cmd === "mcp") {
    if (rest.length === 0) {
      if (process.platform === "win32") {
        throw new CliError("mcp_unavailable", "Driving the TUI over MCP is not available on Windows yet.",
          "The headless commands work everywhere: 'vrel doctor --json', 'vrel inspect latest'.");
      }
      if (!agent.serve()) throw new CliError("mcp_unavailable", "Could not start the vrel MCP server.");
      return;
    }
    if (rest[0] !== "--" || !rest[1]) throw usageError(cmd, "Usage: vrel mcp  |  vrel mcp -- <cmd> [args...]");
    const launch = planLaunch(rest[1], rest.slice(2));
    if (launch.error) throw new CliError("launch_failed", `Cannot start '${rest[1]}': ${launch.error}`);
    // The server is reported under the name it was asked for, not the path it resolved to.
    if (process.env.VREL_MCP_NAME === undefined) process.env.VREL_MCP_NAME = rest[1];
    const code = await runMcpWrapper(launch.command, launch.args);
    process.exitCode = code;
    return;
  }

  if (cmd === "replay") {
    const parsed = parseArgs(cmd, rest, {}, 2);
    const file = parsed.positionals[0];
    if (!file) throw usageError(cmd, "Usage: vrel replay <file.vrel.json> [turn]", "missing_argument");
    const turnArg = parsed.positionals[1];
    if (turnArg !== undefined && !/^\d+$/.test(turnArg)) throw usageError(cmd, `Turn must be a turn number, got '${turnArg}'`, "bad_argument");
    const { turns } = loadBundle(file);
    const turn = turnArg === undefined
      ? turns.findLast((entry) => entry.provider === "anthropic" || entry.provider === "openai" || entry.provider === "gemini")
      : turns.find((entry) => entry.index === Number(turnArg));
    if (!turn) throw new CliError("turn_not_found", "Captured turn not found", "Run 'vrel inspect <file>' to list the bundle's turns.");
    const replay = await replayTurn(turn);
    console.log(JSON.stringify({ original: turn, replay }, null, 2));
    process.exitCode = replay.statusCode >= 400 || replay.spans.some((span) => span.status === "error") ? 1 : 0;
    return;
  }

  if (cmd === "tail") {
    const parsed = parseArgs(cmd, rest, {}, 1);
    const file = parsed.positionals[0];
    const lines = createLineObserver((line) => {
      const value = parseJson(line);
      if (value !== undefined) console.log(JSON.stringify(value));
    });
    await new Promise<void>((resolve, reject) => {
      const finish = () => {
        lines.finish();
        resolve();
      };
      if (file && file !== "-") {
        const stream = createReadStream(file);
        stream.on("error", reject);
        stream.on("data", (chunk: string | Uint8Array) => lines.push(chunk));
        stream.on("end", finish);
      } else {
        process.stdin.on("error", reject);
        process.stdin.on("data", (chunk: Uint8Array) => lines.push(chunk));
        process.stdin.on("end", finish);
      }
    });
    return;
  }

  if (cmd === "inspect") {
    const parsed = parseArgs(cmd, rest, { "--turns": "value", "--no-turns": "bool", "--full": "bool", "--text": "bool", "--json": "bool", "--usd": "bool" }, 1);
    if (parsed.flags.has("--text") && parsed.flags.has("--json")) throw usageError(cmd, "Use either --text or --json, not both", "conflicting_flags");
    const turnsLimit = parsed.flags.has("--no-turns") ? 0 : intFlag(cmd, parsed, "--turns", 50, 0);
    const target = parsed.positionals[0];
    const asText = parsed.flags.has("--text");
    let resolved: ResolvedSession;
    if (target === "demo") {
      resolved = demoSession(createDemoStore());
    } else {
      // No target means the latest session; with none on disk that fails like `inspect latest` (no_sessions, exit 1).
      resolved = resolveSession(target ?? "latest");
    }
    const report = buildInspectReport(resolved, { turns: turnsLimit, full: parsed.flags.has("--full"), usd: parsed.flags.has("--usd") });
    if (asText) console.log(formatInspectText(report));
    else printJson(report);
    return;
  }

  if (cmd === "handoff") {
    const parsed = parseArgs(cmd, rest, { "--json": "bool" }, 1);
    const target = parsed.positionals[0];
    if (!target) throw usageError(cmd, "Usage: vrel handoff <latest | session-id | path> (try: vrel handoff latest)", "missing_argument");
    const resolved = resolveSession(target);
    if (resolved.store.turns.length === 0) {
      throw new CliError("empty_session", `Session ${resolved.id} has no turns to hand off.`, "Pick another session from 'vrel sessions'.");
    }
    // Counts, tokens, context and cache cover the whole session; the rest comes from the recent window.
    const totals = loadSessionTotals(resolved);
    const markdown = buildHandoff(resolved.store, computeSessionAnalytics(totals), totals);
    if (parsed.flags.has("--json")) {
      printJson({ schemaVersion: SCHEMA_VERSION, session: { id: resolved.id, kind: resolved.kind, agent: sessionAgent(resolved.kind, resolved.path, resolved.source?.agent) ?? null, label: boundedLabel(resolved.label), path: resolved.path }, markdown });
    } else {
      console.log(markdown);
    }
    return;
  }

  // Wrap known coding agents; everything but --port goes to the agent untouched.
  if (PASSTHROUGH_COMMANDS.has(cmd)) {
    const port = parsePort(rest, 0);
    const passArgs = rest.filter((a, i, arr) => a !== "--port" && arr[i - 1] !== "--port");
    await runWrappedAgent(cmd, passArgs, port);
    return;
  }

  if (!TUI_COMMANDS.has(cmd)) {
    if (cmd.startsWith("-")) throw new CliError("unknown_flag", `Unknown flag: ${cmd}`, "Run 'vrel --help' for usage.", 2);
    throw new CliError("unknown_command", `Unknown command: ${cmd}`, "Run 'vrel --help' for usage.", 2);
  }

  const tuiParsed = cmd === "serve"
    ? parseArgs(cmd, rest, { "--port": "value" }, 0)
    : parseArgs(cmd, rest, {}, cmd === "open" ? 1 : 0);
  if (cmd === "open" && !tuiParsed.positionals[0]) throw usageError(cmd, "Usage: vrel open <file.vrel.json>", "missing_argument");
  const servePort = cmd === "serve" ? intFlag(cmd, tuiParsed, "--port", 4319, 0, 65535) : 0;

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new CliError(
      "tty_required",
      `The TUI (${cmd === "auto" ? "vrel" : `vrel ${cmd}`}) requires an interactive terminal (TTY).`,
      "Headless alternatives: 'vrel doctor --json', 'vrel inspect latest', 'vrel sessions', 'vrel handoff latest'.",
      2,
    );
  }


  let store: VrelStore;
  let proxyClose: (() => Promise<void>) | undefined;
  let watcherClose: (() => void) | undefined;
  let fleetTimer: ReturnType<typeof setInterval> | undefined;
  let appHandle: ReturnType<typeof runApp> | undefined;
  let discovered: DiscoveredSession[] = [];
  let fleetRows: FleetSessionRow[] = [];
  const fleetCache = new Map<string, FleetCacheEntry>();
  let fleetDiscovery: FleetDiscovery | undefined;
  let initialSessionId = "";
  // The open session, and its whole-session context pass (loadContextHistory), cached by file until it shrinks.
  let openSession: DiscoveredSession | undefined;
  let history: { path: string; sizeBytes: number; turns: Turn[] | undefined } | undefined;

  // Every session on disk is counted per agent; only the ones Fleet lists have their labels read and rows built.
  const discoverFleet = (): DiscoveredSession[] => discoverLocalSessions({
    limit: 0,
    select: (found) => {
      const pick = pickFleetSessions(found);
      fleetDiscovery = pick.discovery;
      return pick.picked;
    },
  });

  const contextHistory = (refresh: boolean): Turn[] | undefined => {
    const session = openSession;
    if (!session) return undefined;
    let size = session.sizeBytes;
    try {
      size = statSync(session.path).size;
    } catch {
      // Keep the cached pass for a file that is briefly missing.
    }
    if (!refresh && history && history.path === session.path && size >= history.sizeBytes) return history.turns;
    history = { path: session.path, sizeBytes: size, turns: loadContextHistory(session) };
    return history.turns;
  };

  const attachWatcher = (session: DiscoveredSession, onUpdate: (next: VrelStore) => void): void => {
    watcherClose?.();
    const watcher = watchLocalSession(session, (updated) => {
      onUpdate(updated);
      appHandle?.redraw();
    });
    watcherClose = watcher.close;
  };

  if (cmd === "open") {
    store = loadBundle(tuiParsed.positionals[0]!);
  } else if (cmd === "serve") {
    store = createEmptyLiveStore(servePort, "live-proxy");
    const proxy = await startVrelProxy({
      port: servePort,
      store,
      onUpdate: () => {
        appHandle?.redraw();
      },
    });
    proxyClose = proxy.close;
  } else if (cmd === "demo") {
    discovered = discoverLocalSessions();
    store = createDemoStore();
  } else {
    discovered = discoverFleet();
    fleetRows = collectFleetRows({ sessions: discovered, cache: fleetCache });
    let loaded: VrelStore | undefined;
    let activeSession: DiscoveredSession | undefined;
    for (const candidate of discovered.slice(0, 5)) {
      try {
        const candidateStore = loadLocalSession(candidate);
        if (candidateStore.turns.length > 0) {
          loaded = candidateStore;
          activeSession = candidate;
          break;
        }
      } catch {
        // skip unreadable or empty session
      }
    }
    store = loaded ?? createDemoStore();
    if (activeSession) {
      openSession = activeSession;
      initialSessionId = activeSession.path;
      const initialSession = activeSession;
      setImmediate(() => {
        attachWatcher(initialSession, (next) => ui.updateStore(next));
      });
    }
  }

  const formatSize = (bytes: number): string =>
    bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

  const formatAge = (mtimeMs: number): string => {
    const sec = Math.max(0, Math.floor((Date.now() - mtimeMs) / 1000));
    if (sec < 60) return "just now";
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    return `${Math.floor(hr / 24)}d ago`;
  };

  const sessionChoices = (): SessionChoice[] => {
    discovered = discoverFleet();
    const list: SessionChoice[] = [
      { id: "__demo__", label: "demo · claude-code · acme-billing", meta: "built-in" },
    ];
    for (const s of discovered) {
      const label = s.summary ? `${s.label} · ${s.summary}` : s.label;
      const agent = sessionAgent(s.kind, s.path, s.agent);
      // Antigravity and Gemini CLI are one "gemini" group, as in Fleet's filter.
      const keywords = agent === "antigravity" || agent === "gemini-cli" ? `gemini ${agent}` : agent ?? "";
      list.push({ id: s.path, label, meta: `${formatAge(s.mtimeMs)} · ${formatSize(s.sizeBytes)}`, keywords });
    }
    return list;
  };

  const hasFleet = cmd !== "serve" && cmd !== "open" && cmd !== "demo" && fleetRows.length > 0;
  const refreshFleet = (): FleetSessionRow[] => {
    discovered = discoverFleet();
    fleetRows = collectFleetRows({ sessions: discovered, cache: fleetCache });
    return fleetRows;
  };

  const ui = createVrelUi({
    store,
    initialTab: hasFleet ? "overview" : "session",
    initialSessionId,
    fleet: hasFleet ? () => fleetRows : undefined,
    fleetSummary: hasFleet ? () => fleetDiscovery : undefined,
    contextHistory,
    onRefreshFleet: hasFleet ? refreshFleet : undefined,
    sessions: cmd === "serve" || cmd === "open" ? undefined : sessionChoices,
    onSelectSession:
      cmd === "serve" || cmd === "open"
        ? undefined
        : (id) => {
            if (id === "__demo__") {
              watcherClose?.();
              watcherClose = undefined;
              openSession = undefined;
              return createDemoStore();
            }
            let target = discovered.find((s) => s.path === id);
            if (!target) {
              discovered = discoverFleet();
              target = discovered.find((s) => s.path === id);
            }
            if (!target) return null;
            try {
              const next = loadLocalSession(target);
              openSession = target;
              attachWatcher(target, (updated) => ui.updateStore(updated));
              return next;
            } catch {
              return null;
            }
          },
    onQuit: () => {
      appHandle?.stop();
    },
  });

  if (hasFleet) {
    fleetTimer = setInterval(() => {
      if (ui.getTab() === "overview") {
        refreshFleet();
        appHandle?.redraw();
      }
    }, 5_000);
  }

  uiCapturingInput = ui.capturingInput;
  // tui serves agents over a Unix socket in the temp directory, which Windows does not have.
  appHandle = runApp(process.platform === "win32" ? ui.options : { ...ui.options, agent });

  const code = await appHandle.done();
  if (fleetTimer) clearInterval(fleetTimer);
  watcherClose?.();
  if (proxyClose) {
    await proxyClose();
  }
  process.exit(code);
}

void main().catch((error: unknown) => {
  const known = error instanceof CliError ? error : undefined;
  const message = error instanceof Error ? error.message : String(error);
  const code = known ? known.code : "runtime_error";
  const hint = known ? known.hint : "";
  console.error(`vrel: ${message}`);
  if (hint) console.error(hint);
  if (jsonErrors) {
    console.log(JSON.stringify({ schemaVersion: SCHEMA_VERSION, error: { code, message, hint } }));
  }
  process.exitCode = known ? known.exitCode : 1;
});
