import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { exportBundle } from "../src/bundle.ts";
import { createDemoStore } from "../src/demo-data.ts";
import { buildHandoff } from "../src/insight.ts";
import { buildInspectReport, demoSession } from "../src/inspect.ts";
import { discoverLocalSessions, loadLocalSession } from "../src/sessions.ts";
import { computeSessionAnalytics } from "../src/stats.ts";

const CLI = resolve(import.meta.dirname, "..", "src", "cli.ts");
const SECRET = "sk-ant-PLANTEDsecret0123456789abcdefXYZ";
const BASE_MS = Date.now() - 3_600_000;

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

function tempDir(t: TestContext): string {
  // The temp dir is a symlink on macOS, and discovery reports canonical paths.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vrel-cli-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function envFor(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, TMPDIR: join(home, "tmp"), NO_COLOR: "1", ...extra };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  delete env.GEMINI_HOME;
  delete env.GEMINI_CLI_HOME;
  // node's test runner sets FORCE_COLOR in a terminal, and Node warns on stderr when NO_COLOR is set too.
  delete env.FORCE_COLOR;
  mkdirSync(join(home, "tmp"), { recursive: true });
  return env;
}

function vrel(home: string, args: string[], extra: Record<string, string> = {}): Run {
  const result = spawnSync(process.execPath, [CLI, ...args], { env: envFor(home, extra), encoding: "utf8", input: "", timeout: 30_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function put(path: string, text: string, mtimeSec?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  if (mtimeSec !== undefined) utimesSync(path, mtimeSec, mtimeSec);
}

function jsonl(...rows: unknown[]): string {
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}

function at(ms: number): string {
  return new Date(BASE_MS + ms).toISOString();
}

function assistant(id: string, ms: number, content: unknown[], usage: unknown): unknown {
  return { type: "assistant", timestamp: at(ms), message: { id, model: "claude-sonnet-4-6", usage, content } };
}

function user(ms: number, content: unknown): unknown {
  return { type: "user", cwd: "/tmp/demo-app", timestamp: at(ms), message: { role: "user", content } };
}

const FAILING_OUTPUT = [
  "Exit code 1",
  "FAIL test/billing.test.ts",
  `AssertionError: expected token ${SECRET} to be rotated`,
  ...Array.from({ length: 40 }, (_, i) => `  at frame ${i} (test/billing.test.ts:${i + 1}:3)`),
].join("\n");

/** Two synthetic Claude sessions sharing the id prefix "aaaa": one with failures and a bust, one quiet. */
function fixtureHome(t: TestContext): { home: string; busy: string; quiet: string } {
  const home = tempDir(t);
  const project = join(home, ".claude", "projects", "-tmp-demo-app");
  const busy = join(project, "aaaa1111-0000-4000-8000-000000000001.jsonl");
  const quiet = join(project, "aaaa2222-0000-4000-8000-000000000002.jsonl");
  const bash = (id: string) => ({ type: "tool_use", id, name: "Bash", input: { command: "npm test -- billing" } });
  put(busy, jsonl(
    user(0, `Fix the failing billing tests. My key is ${SECRET}`),
    assistant("m1", 100, [bash("tu1")], { input_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 5_000, output_tokens: 30 }),
    user(200, [{ type: "tool_result", tool_use_id: "tu1", content: FAILING_OUTPUT, is_error: true }]),
    assistant("m2", 1_000, [bash("tu2")], { input_tokens: 20, cache_read_input_tokens: 5_000, cache_creation_input_tokens: 100, output_tokens: 30 }),
    user(1_100, [{ type: "tool_result", tool_use_id: "tu2", content: FAILING_OUTPUT, is_error: true }]),
    assistant("m3", 400_000, [{ type: "text", text: "Rotated the fixture token; tests pass now." }], { input_tokens: 5_200, cache_read_input_tokens: 0, output_tokens: 20 }),
  ), Math.floor(BASE_MS / 1000) + 600);
  put(quiet, jsonl(
    user(0, "Say hello"),
    assistant("q1", 100, [{ type: "text", text: "Hello" }], { input_tokens: 10, output_tokens: 2 }),
  ), Math.floor(BASE_MS / 1000));
  return { home, busy, quiet };
}

function parse(run: Run): Record<string, unknown> {
  try {
    return JSON.parse(run.stdout) as Record<string, unknown>;
  } catch {
    assert.fail(`stdout is not JSON (exit ${run.status}): ${run.stdout.slice(0, 400)}\nstderr: ${run.stderr.slice(0, 400)}`);
  }
}

// Help is answered before the command runs: with sessions on disk the output is the help text and nothing else.
// (This used to assert a wall-clock limit per call. That measured the runner, not vrel: a busy CI machine took over
// five seconds to start Node, and on a home with nothing to scan the limit could not tell a scan from no scan.)
test("every command's --help and `vrel help <cmd>` print help instead of running, with sessions on disk", (t) => {
  const { home } = fixtureHome(t);
  const empty = tempDir(t);
  const expected: Record<string, string[]> = {
    doctor: ["--days", "--all", "--json", "--share", "--usd"],
    stats: ["--days", "--all", "--json", "--share", "--usd"],
    sessions: ["--limit", "--json"],
    inspect: ["--turns", "--no-turns", "--full", "--text", "--json"],
    handoff: ["--json"],
    serve: ["--port"],
    mcp: ["claude mcp add vrel -- vrel mcp", "vrel mcp -- <cmd>"],
    open: ["vrel open <file.vrel.json>"],
    demo: ["vrel demo"],
    replay: ["vrel replay"],
    tail: ["vrel tail"],
  };
  for (const [cmd, needles] of Object.entries(expected)) {
    for (const flag of ["--help", "-h"]) {
      const run = vrel(home, [cmd, flag]);
      assert.equal(run.status, 0, `${cmd} ${flag}: ${run.stderr}`);
      assert.equal(run.stderr, "");
      assert.match(run.stdout, new RegExp(`^vrel ${cmd}: `));
      assert.match(run.stdout, /Usage: /);
      assert.match(run.stdout, /Examples:/);
      assert.match(run.stdout, /\n\nFlags:\n/);
      assert.match(run.stdout, /\n\nExamples:\n/);
      assert.match(run.stdout, /Exit codes: 0 success, 1 runtime failure .*, 2 usage error/);
      for (const needle of needles) assert.ok(run.stdout.includes(needle), `${cmd} help lacks ${needle}`);
      assert.doesNotMatch(run.stdout, /\$\d/);
      for (const line of run.stdout.split("\n")) assert.ok(line.length <= 86, `${cmd} help line over 86 cols: ${line}`);
    }
    const helpText = vrel(home, [cmd, "--help"]).stdout;
    assert.equal(vrel(home, ["help", cmd]).stdout, helpText);
    assert.equal(vrel(empty, [cmd, "--help"]).stdout, helpText, `${cmd} --help does not depend on the sessions on disk`);
  }
  // Help wins over a bad flag, so an agent can always recover.
  assert.equal(vrel(home, ["doctor", "--dayz", "3", "--help"]).status, 0);
  const wrapperHelp = vrel(home, ["help", "claude"]);
  assert.equal(wrapperHelp.status, 0);
  assert.match(wrapperHelp.stdout, /passed through to claude/);
  assert.match(wrapperHelp.stdout, /\n\nEvery other argument, including --help, goes to claude unchanged/);

  const top = vrel(home, ["--help"]);
  assert.equal(top.status, 0);
  assert.match(top.stdout, /For agents and scripts/);
  for (const needle of ["vrel doctor --json", "vrel inspect latest", "vrel sessions", "vrel handoff latest", "schemaVersion"]) {
    assert.ok(top.stdout.includes(needle), `top-level help lacks ${needle}`);
  }
  assert.doesNotMatch(top.stdout, /\$\d|cost/i);
  for (const line of top.stdout.split("\n")) assert.ok(line.length <= 86, `top-level help line over 86 cols: ${line}`);
  assert.equal(vrel(home, ["help"]).stdout, top.stdout);
  const unknownTopic = vrel(home, ["help", "nope"]);
  assert.equal(unknownTopic.status, 2);
});

test("unknown flags and bad values are usage errors with exit 2; --json errors are structured", (t) => {
  const home = tempDir(t);
  const cases: Array<[string[], RegExp]> = [
    [["doctor", "--dayz", "3"], /--dayz/],
    [["stats", "--days", "soon"], /--days/],
    [["stats", "--days"], /--days needs a value/],
    [["sessions", "--limit", "-1"], /--limit/],
    [["inspect", "latest", "--turns", "x"], /--turns/],
    [["inspect", "a", "b"], /Unexpected argument/],
    [["inspect", "latest", "--text", "--json"], /either --text or --json/],
    [["handoff"], /handoff latest/],
    [["serve", "--port", "99999"], /--port/],
    [["open"], /vrel open <file/],
    [["frobnicate"], /Unknown command: frobnicate/],
    [["--frob"], /Unknown flag: --frob/],
    [["mcp", "--frob"], /vrel mcp -- <cmd>/],
    [["doctor", "--days", "1", "--days", "2"], /--days was given more than once/],
    [["inspect", "demo", "--turns=1", "--turns", "2"], /--turns was given more than once/],
  ];
  for (const [args, pattern] of cases) {
    const run = vrel(home, args);
    assert.equal(run.status, 2, `${args.join(" ")}: ${run.stderr}`);
    assert.match(run.stderr, pattern);
    assert.match(run.stderr, /--help/);
  }

  const asJson = vrel(home, ["doctor", "--json", "--dayz", "3"]);
  assert.equal(asJson.status, 2);
  const body = parse(asJson);
  assert.deepEqual(Object.keys(body), ["schemaVersion", "error"]);
  assert.equal(body.schemaVersion, 1);
  const error = body.error as Record<string, string>;
  assert.equal(error.code, "unknown_flag");
  assert.match(error.message, /--dayz/);
  assert.match(error.hint, /vrel doctor --help/);

  const plain = vrel(home, ["doctor", "--dayz", "3"]);
  assert.equal(plain.stdout, "", "human errors stay off stdout");

  const missing = vrel(home, ["inspect", "zzzz-not-a-session"]);
  assert.equal(missing.status, 1);
  assert.equal((parse(missing).error as Record<string, string>).code, "session_not_found");
  const missingFile = vrel(home, ["inspect", "./nope/missing.jsonl"]);
  assert.equal(missingFile.status, 1);
  assert.equal((parse(missingFile).error as Record<string, string>).code, "file_not_found");
  const noSessions = vrel(home, ["handoff", "latest", "--json"]);
  assert.equal(noSessions.status, 1);
  assert.equal((parse(noSessions).error as Record<string, string>).code, "no_sessions");
});

test("--version --json is versioned JSON, and the npm launcher reports old Node as JSON under --json", (t) => {
  const home = tempDir(t);
  const version = vrel(home, ["--version", "--json"]);
  assert.equal(version.status, 0, version.stderr);
  const body = parse(version);
  assert.deepEqual(Object.keys(body), ["schemaVersion", "version"]);
  assert.match(String(body.version), /^\d+\.\d+\.\d+/);
  assert.match(vrel(home, ["--version"]).stdout, /^vrel \d/);
  const repeated = parse(vrel(home, ["doctor", "--json", "--days", "1", "--days", "2"]));
  assert.equal((repeated.error as Record<string, string>).code, "repeated_flag");

  // Pretend to be Node 18 before the launcher reads the version.
  const preload = join(home, "old-node.cjs");
  writeFileSync(preload, 'Object.defineProperty(process, "versions", { value: { ...process.versions, node: "18.19.0" } });\n');
  const launcher = resolve(import.meta.dirname, "..", "npm", "vrel.cjs");
  for (const json of [true, false]) {
    const run = spawnSync(process.execPath, ["-r", preload, launcher, "doctor", ...(json ? ["--json"] : [])], { encoding: "utf8", timeout: 30_000 });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /needs Node\.js 24 or newer \(found 18\.19\.0\)/);
    if (json) {
      const error = (JSON.parse(run.stdout) as { schemaVersion: number; error: Record<string, string> });
      assert.equal(error.schemaVersion, 1);
      assert.equal(error.error.code, "node_too_old");
    } else {
      assert.equal(run.stdout, "");
    }
  }
});

test("doctor and stats JSON lead with schemaVersion and accept --usd", (t) => {
  const { home } = fixtureHome(t);
  for (const cmd of ["doctor", "stats"]) {
    for (const extra of [[], ["--share"], ["--usd"]]) {
      const run = vrel(home, [cmd, "--all", "--json", ...extra]);
      assert.equal(run.status, 0, run.stderr);
      const body = parse(run);
      assert.equal(Object.keys(body)[0], "schemaVersion");
      assert.equal(body.schemaVersion, 1);
    }
    assert.equal(vrel(home, [cmd, "--all", "--usd"]).status, 0);
  }
});

test("sessions prints a versioned object, honours --limit, and accepts --json", (t) => {
  const { home, busy, quiet } = fixtureHome(t);
  const run = vrel(home, ["sessions"]);
  assert.equal(run.status, 0, run.stderr);
  const body = parse(run);
  assert.deepEqual(Object.keys(body), ["schemaVersion", "generatedAt", "scope", "found", "listed", "sessions"]);
  assert.ok(Number.isFinite(Date.parse(String(body.generatedAt))));
  assert.match(String((body.scope as Record<string, string>).found), /^all time/, "found[] says it is not the 7-day window");
  const sessions = body.sessions as Array<Record<string, unknown>>;
  assert.deepEqual(sessions.map((s) => s.path), [busy, quiet]);
  for (const key of ["id", "kind", "agent", "label", "sizeBytes", "modified", "path"]) assert.ok(key in sessions[0]!, key);
  assert.equal(sessions[0]!.agent, "claude-code");
  assert.equal(body.listed, 2);
  const limitedBody = parse(vrel(home, ["sessions", "--limit", "1", "--json"]));
  const limited = limitedBody.sessions as unknown[];
  assert.equal(limited.length, 1);
  // found[] counts everything on disk, whatever --limit lists.
  assert.deepEqual(limitedBody.found, [{ kind: "claude", agent: "claude-code", sessions: 2, subagents: 0 }]);
  assert.equal(limitedBody.listed, 1);
  assert.equal((parse(vrel(home, ["sessions", "--limit", "0"])).sessions as unknown[]).length, 2);
});

test("inspect demo takes the real inspect path with the same keys and flags; bare inspect with no sessions fails", (t) => {
  const { home } = fixtureHome(t);
  const real = parse(vrel(home, ["inspect", "latest"]));
  const empty = tempDir(t);
  // Only `inspect demo` shows the demo: bare inspect on an empty home fails like `inspect latest`.
  for (const args of [["inspect"], ["inspect", "--json"], ["inspect", "latest"]]) {
    const bare = vrel(empty, args);
    assert.equal(bare.status, 1, args.join(" "));
    assert.equal((parse(bare).error as Record<string, string>).code, "no_sessions");
    assert.doesNotMatch(bare.stdout, /"demo"/);
  }
  assert.deepEqual(Object.keys(parse(vrel(home, ["inspect"]))), Object.keys(real), "with sessions, bare inspect is inspect latest");
  for (const body of [parse(vrel(empty, ["inspect", "demo"])), parse(vrel(home, ["inspect", "demo"]))]) {
    assert.deepEqual(Object.keys(body), Object.keys(real));
    assert.deepEqual(Object.keys(body.session as object), [...Object.keys(real.session as object).slice(0, 5), "demo", ...Object.keys(real.session as object).slice(5)]);
    assert.equal((body.session as Record<string, unknown>).demo, true);
    assert.equal((body.session as Record<string, unknown>).agent, null);
    assert.ok((body.cacheBusts as unknown[]).length > 0);
    assert.deepEqual(Object.keys((body.cacheBusts as Array<Record<string, unknown>>)[0]!), ["turn", "label", "rootCause", "wastedTokens", "cause"]);
    assert.equal("wastedUsd" in body, false);
  }
  const noTurns = parse(vrel(empty, ["inspect", "demo", "--no-turns"]));
  assert.equal("turns" in noTurns, false);
  const two = parse(vrel(empty, ["inspect", "demo", "--turns", "2"]));
  const twoTurns = two.turns as Array<Record<string, unknown>>;
  // The last two turns, plus the earlier turns findings and heaviest items point at, each marked referenced.
  const lastTwo = twoTurns.slice(-2);
  assert.ok(twoTurns.slice(0, -2).every((x) => x.referenced === true));
  assert.ok(Number(lastTwo[0]!.turn) < Number(lastTwo[1]!.turn));
  // Bare inspect with sessions present is 'inspect latest', with nothing on stderr.
  assert.equal((real.session as Record<string, unknown>).agent, "claude-code");
  const latest = vrel(home, ["inspect"]);
  assert.equal(latest.stderr, "");
  assert.deepEqual({ ...parse(latest), generatedAt: "" }, { ...real, generatedAt: "" });
  const text = vrel(empty, ["inspect", "demo", "--text"]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Cache busts/);
});

test("inspect and handoff cover the whole session beyond the 120 loaded turns, and redact before clipping", (t) => {
  const home = tempDir(t);
  const path = join(home, ".claude", "projects", "-tmp-long-app", "dddd0000-0000-4000-8000-000000000004.jsonl");
  const straddle = `${"E".repeat(1_985)} ${SECRET} tail`;
  const rows: unknown[] = [
    user(0, "Start the long task"),
    assistant("L1", 100, [{ type: "tool_use", id: "lt1", name: "Bash", input: { command: "npm run build" } }], { input_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 5_000, output_tokens: 30 }),
    user(200, [{ type: "tool_result", tool_use_id: "lt1", content: `Exit code 2\n${straddle}`, is_error: true }]),
    assistant("L2", 1_000, [{ type: "text", text: "two" }], { input_tokens: 20, cache_read_input_tokens: 5_000, cache_creation_input_tokens: 100, output_tokens: 30 }),
    user(1_100, "keep going"),
    assistant("L3", 2_000, [{ type: "text", text: "three" }], { input_tokens: 5_120, cache_read_input_tokens: 0, output_tokens: 20 }),
  ];
  for (let i = 4; i <= 133; i++) {
    const ms = 2_000 + i * 1_000;
    // The latest prompt puts a secret across handoff's 800-character cut.
    rows.push(user(ms - 500, i === 133 ? `${"Q".repeat(790)} ${SECRET} rest` : `step ${i}`));
    rows.push(assistant(`L${i}`, ms, [{ type: "text", text: `reply ${i}` }], { input_tokens: 20, cache_read_input_tokens: 5_120, output_tokens: 10 }));
  }
  put(path, jsonl(...rows));

  const report = parse(vrel(home, ["inspect", "latest"]));
  const session = report.session as Record<string, unknown>;
  assert.equal(session.turnCount, 133);
  assert.equal(session.turnsLoaded, 120);
  assert.equal(session.olderTurnsTruncated, true);
  assert.deepEqual((report.cacheBusts as Array<Record<string, unknown>>).map((b) => b.turn), [3]);
  const failures = report.failures as Array<Record<string, unknown>>;
  assert.deepEqual(failures.map((f) => f.turn), [1]);
  assert.equal(failures[0]!.arg, "npm run build");
  assert.deepEqual(report.scope, {
    totals: "all turns",
    cacheBusts: "all turns",
    failures: "all turns; the 20 most recent listed",
    failureArgs: "untrimmed for the last 120 of 133 turns; clipped to 300 chars before that",
    filesTouched: "last 120 of 133 turns",
    context: "all turns; growth per request is measured, the split inside a request is estimated from text length",
    turns: "last 50 of 133 turns, plus 2 earlier turns that findings[] or context.heaviest[] refer to (referenced: true)",
    moreTurns: "Pass --turns N (up to 120, the turns loaded in detail) to list more recent turns.",
  });
  const turns = report.turns as Array<Record<string, unknown>>;
  assert.equal(turns[turns.length - 1]!.turn, 133);
  // The failure (turn 1, before the loaded window) and the bust (turn 3) are listed because findings point at them.
  assert.deepEqual(turns.slice(0, 2).map((x) => [x.turn, x.referenced]), [[1, true], [3, true]]);
  const findingTurns = (report.findings as Array<Record<string, unknown>>).map((f) => f.turn).filter((n) => n !== undefined);
  for (const n of findingTurns) assert.ok(turns.some((x) => x.turn === n), `finding turn ${String(n)} is in turns[]`);
  assert.equal(turns[2]!.turn, 84);
  assert.equal(report.turnsOmitted, 81);
  const doctor = parse(vrel(home, ["doctor", "--all", "--json"]));
  assert.equal(doctor.turnCount, 133);
  const tokens = report.tokens as Record<string, number>;
  assert.equal(tokens.input, doctor.totalInputTokens);
  assert.equal(tokens.wasted, doctor.wastedTokens);
  assert.equal((report.findings as unknown[]).length > 0, true);

  const handoff = vrel(home, ["handoff", "latest"]);
  assert.equal(handoff.status, 0, handoff.stderr);
  assert.match(handoff.stdout, /^- 133 turns on claude-sonnet-4-6/m);
  assert.match(handoff.stdout, /cover the last 120 turns/);
  assert.match(handoff.stdout, /^- 1 cache bust,/m);
  for (const run of [vrel(home, ["inspect", "latest"]), vrel(home, ["inspect", "latest", "--full"]), handoff]) {
    assert.ok(!run.stdout.includes("sk-ant-"), "a secret prefix survived the clip");
    assert.ok(!run.stdout.includes("PLANTED"), "a secret fragment survived the clip");
  }
});

test("inspect resolves latest, ids, unique prefixes, paths, and bundles; ambiguous prefixes are usage errors", (t) => {
  const { home, busy, quiet } = fixtureHome(t);
  const latest = parse(vrel(home, ["inspect", "latest"]));
  assert.deepEqual(Object.keys(latest).slice(0, 6), ["schemaVersion", "generatedAt", "session", "scope", "tokens", "context"]);
  assert.equal((latest.scope as Record<string, string>).totals, "all turns");
  assert.equal((latest.scope as Record<string, string>).turns, "last 3 of 3 turns");
  assert.equal((latest.scope as Record<string, string>).moreTurns, "");
  const session = latest.session as Record<string, unknown>;
  assert.equal(session.path, busy);
  assert.equal(session.kind, "claude");
  assert.equal(session.id, "aaaa1111-0000-4000-8000-000000000001");
  assert.deepEqual(session.models, ["claude-sonnet-4-6"]);
  assert.equal(session.olderTurnsTruncated, false);
  assert.equal(session.turnCount, 3);

  const busts = latest.cacheBusts as Array<Record<string, unknown>>;
  assert.equal(busts.length, 1);
  assert.equal(busts[0]!.turn, 3);
  assert.ok(typeof busts[0]!.label === "string" && (busts[0]!.label as string).length > 0);
  assert.ok((busts[0]!.wastedTokens as number) > 0);

  const failures = latest.failures as Array<Record<string, unknown>>;
  assert.equal(failures.length, 2);
  assert.equal(failures[0]!.tool, "Bash");
  assert.equal(failures[0]!.arg, "npm test -- billing");
  assert.equal(failures[0]!.exitCode, 1);
  assert.equal(failures[0]!.outputTruncated, true);
  assert.equal((failures[0]!.output as string).split("\n").length, 20);
  assert.equal(failures[0]!.outputLines, 43);

  // The same test run failing twice is a retry, not a loop (a loop is 3 in a row); a test run is a check.
  assert.deepEqual(latest.retryLoops, []);
  assert.equal(failures[0]!.check, true);
  const calls = latest.toolCalls as Record<string, number>;
  assert.deepEqual(Object.keys(calls), ["calls", "failed", "failureRate", "checkFailures", "otherFailures"]);
  assert.equal(calls.failed, 2);
  assert.equal(calls.checkFailures, 2);
  assert.equal(calls.otherFailures, 0);
  assert.equal(calls.failureRate, Math.round((2 / calls.calls!) * 10_000) / 10_000);
  assert.ok(Array.isArray(latest.filesTouched));
  const turns = latest.turns as Array<Record<string, unknown>>;
  assert.deepEqual(turns.map((turn) => turn.turn), [1, 2, 3]);
  assert.equal(turns[0]!.error, true);
  assert.equal(turns[2]!.cache, "bust");
  assert.equal(latest.turnsOmitted, 0);
  assert.equal("estApiCostUsd" in latest, false, "dollar estimates only with --usd");
  assert.doesNotMatch(JSON.stringify(latest), /usd|unpriced/i);
  const withUsd = parse(vrel(home, ["inspect", "latest", "--usd"]));
  assert.deepEqual(Object.keys(withUsd.estApiCostUsd as object), ["total", "cacheSaved", "wastedOnBusts", "unpricedTurns"]);
  const outsideCost = JSON.stringify({ ...withUsd, estApiCostUsd: undefined });
  assert.doesNotMatch(outsideCost, /usd/i, "dollar figures live only under estApiCostUsd");

  const full = parse(vrel(home, ["inspect", "latest", "--full", "--turns", "1"]));
  const fullFailure = (full.failures as Array<Record<string, unknown>>)[0]!;
  assert.equal(fullFailure.outputTruncated, false);
  assert.equal((fullFailure.output as string).split("\n").length, 43);
  // Turn 3 is the last one; turn 2 is listed because the heaviest item or a finding refers to it.
  assert.deepEqual((full.turns as Array<Record<string, unknown>>).map((turn) => [turn.turn, turn.referenced]), [[2, true], [3, true]]);
  assert.equal(full.turnsOmitted, 1);
  const noTurns = parse(vrel(home, ["inspect", "latest", "--no-turns"]));
  assert.equal("turns" in noTurns, false);

  assert.equal((parse(vrel(home, ["inspect", "aaaa2222-0000-4000-8000-000000000002"])).session as Record<string, unknown>).path, quiet);
  assert.equal((parse(vrel(home, ["inspect", "aaaa1"])).session as Record<string, unknown>).path, busy);
  assert.equal((parse(vrel(home, ["inspect", busy])).session as Record<string, unknown>).path, busy);

  const ambiguous = vrel(home, ["inspect", "aaaa"]);
  assert.equal(ambiguous.status, 2);
  const error = parse(ambiguous).error as Record<string, string>;
  assert.equal(error.code, "ambiguous_session");
  assert.match(error.message, /aaaa1111-0000-4000-8000-000000000001/);
  assert.match(error.message, /aaaa2222-0000-4000-8000-000000000002/);

  const bundle = join(home, "saved.vrel.json");
  exportBundle(createDemoStore(), bundle);
  const fromBundle = parse(vrel(home, ["inspect", bundle]));
  assert.equal((fromBundle.session as Record<string, unknown>).kind, "vrel");
  assert.ok((fromBundle.cacheBusts as unknown[]).length > 0);

  const text = vrel(home, ["inspect", "latest", "--text"]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Failures \(2/);
  assert.throws(() => JSON.parse(text.stdout));
});

test("inspect infers the transcript kind from a path, rejects directories, and latest skips empty sessions", (t) => {
  const { home, busy } = fixtureHome(t);
  assert.equal((parse(vrel(home, ["inspect", busy])).session as Record<string, unknown>).kind, "claude");
  const rollout = join(home, "elsewhere", "rollout-2026-01-01-x.jsonl");
  put(rollout, jsonl({ type: "session_meta", timestamp: at(0), payload: { cwd: "/tmp/demo-app" } }));
  const codex = vrel(home, ["inspect", rollout]);
  assert.equal(codex.status, 0, codex.stderr);
  assert.equal((parse(codex).session as Record<string, unknown>).kind, "codex");
  const gemini = join(home, "elsewhere", "session-abc.json");
  put(gemini, JSON.stringify({ sessionId: "abc", messages: [] }));
  assert.equal((parse(vrel(home, ["inspect", gemini, "--no-turns"])).session as Record<string, unknown>).kind, "gemini");
  const antigravity = join(home, "elsewhere", "brain", "transcript.jsonl");
  put(antigravity, "{}\n");
  assert.equal((parse(vrel(home, ["inspect", antigravity, "--no-turns"])).session as Record<string, unknown>).kind, "gemini");

  const dir = vrel(home, ["inspect", join(home, "elsewhere")]);
  assert.equal(dir.status, 2);
  assert.equal((parse(dir).error as Record<string, string>).code, "not_a_file");

  // A newer session with no turns yet is skipped in favour of the newest one with turns.
  put(join(home, ".claude", "projects", "-tmp-demo-app", "bbbb0000-empty.jsonl"), jsonl(user(0, "just started")), Math.floor(Date.now() / 1000));
  assert.equal((parse(vrel(home, ["inspect", "latest"])).session as Record<string, unknown>).path, busy);

  const lonely = tempDir(t);
  const only = join(lonely, ".claude", "projects", "-tmp-x", "cccc0000-empty.jsonl");
  put(only, jsonl(user(0, "hi")));
  const fallback = vrel(lonely, ["inspect", "latest"]);
  assert.equal(fallback.status, 0, fallback.stderr);
  const session = parse(fallback).session as Record<string, unknown>;
  assert.equal(session.path, only);
  assert.equal(session.turnCount, 0);
});

test("inspect and handoff never print a planted secret, and handoff matches the TUI's buildHandoff", (t) => {
  const { home } = fixtureHome(t);
  const inspect = vrel(home, ["inspect", "latest", "--full"]);
  const handoff = vrel(home, ["handoff", "latest"]);
  const handoffJson = vrel(home, ["handoff", "aaaa1", "--json"]);
  const text = vrel(home, ["inspect", "latest", "--text"]);
  for (const run of [inspect, handoff, handoffJson, text]) {
    assert.equal(run.status, 0, run.stderr);
    assert.ok(!run.stdout.includes(SECRET), "secret leaked");
    assert.ok(!run.stdout.includes("PLANTEDsecret"), "secret fragment leaked");
  }
  assert.match(inspect.stdout, /\[redacted\]/);

  const discovered = discoverLocalSessions({ home, claudeConfigDir: "", codexHome: "", geminiHome: join(home, "none") });
  const store = loadLocalSession(discovered[0]!);
  const expected = buildHandoff(store, computeSessionAnalytics(store));
  assert.equal(handoff.stdout, `${expected}\n`);
  const wrapped = parse(handoffJson);
  assert.deepEqual(Object.keys(wrapped), ["schemaVersion", "session", "markdown"]);
  assert.equal(wrapped.markdown, expected);
});

test("handoff and inspect redact raw wire text before clipping it", () => {
  // Wire captures keep raw request text in memory, so the clip must not cut a secret before redaction sees it.
  const store = createDemoStore();
  const last = store.turns[store.turns.length - 1]!;
  last.messages = [
    { role: "user", label: "User", content: `${"Q".repeat(790)} ${SECRET} rest` },
    { role: "assistant", label: "Assistant", content: `${"R".repeat(1_190)} ${SECRET} rest` },
  ];
  const tool = store.turns[0]!;
  const span = tool.spans.find((entry) => entry.kind !== "llm")!;
  span.status = "error";
  span.detail = `Exit code 1\n${"E".repeat(1_985)} ${SECRET} tail`;
  const markdown = buildHandoff(store, computeSessionAnalytics(store));
  const report = JSON.stringify(buildInspectReport(demoSession(store), { turns: 50, full: false }));
  for (const text of [markdown, report]) {
    assert.ok(!text.includes("sk-ant-"), "a secret prefix survived the clip");
  }
  assert.match(markdown, /## Latest request\nQ{790} \[redac/);
});

test("TUI commands without a TTY exit 2 and name the headless alternatives", (t) => {
  const home = tempDir(t);
  for (const args of [[], ["demo"], ["serve"], ["open", "x.vrel.json"]]) {
    const run = vrel(home, args);
    assert.equal(run.status, 2, `${args.join(" ")}: ${run.stderr}`);
    assert.equal(run.stdout, "");
    for (const alt of ["vrel doctor --json", "vrel inspect latest", "vrel sessions"]) assert.ok(run.stderr.includes(alt), alt);
  }
});

// The stand-in agents are POSIX shell scripts on a colon-separated PATH.
test("passthrough commands hand --help and unknown flags to the child and keep its exit code", { skip: process.platform === "win32" }, (t) => {
  const home = tempDir(t);
  const bin = join(home, "bin");
  mkdirSync(bin);
  for (const name of ["claude", "codex", "gemini", "opencode", "fake-mcp"]) {
    const script = join(bin, name);
    writeFileSync(script, `#!/bin/sh\necho "${name} got: $*"\nexit 7\n`);
    chmodSync(script, 0o755);
  }
  const env = { PATH: `${bin}:${process.env.PATH ?? ""}`, VREL_EXPORT: join(home, "out.vrel.json") };
  for (const name of ["claude", "codex", "gemini", "opencode"]) {
    const run = vrel(home, [name, "--help", "--weird-flag"], env);
    assert.equal(run.status, 7, run.stderr);
    assert.match(run.stdout, new RegExp(`${name} got: --help --weird-flag`));
  }
  const wrapped = vrel(home, ["mcp", "--", "fake-mcp", "--help"], env);
  assert.equal(wrapped.status, 7, wrapped.stderr);
  assert.match(wrapped.stdout, /fake-mcp got: --help/);
});

function mcpSession(home: string, requests: unknown[], waitForId: number): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CLI, "mcp"], { env: envFor(home), stdio: ["pipe", "pipe", "pipe"] });
    const replies: Array<Record<string, unknown>> = [];
    let buffer = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`vrel mcp did not answer id ${waitForId}; got ${JSON.stringify(replies)}`));
    }, 10_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        const reply = JSON.parse(line) as Record<string, unknown>;
        replies.push(reply);
        if (reply.id === waitForId) {
          clearTimeout(timer);
          child.stdin.end();
          child.kill();
          resolvePromise(replies);
        }
        nl = buffer.indexOf("\n");
      }
    });
    child.on("error", reject);
    for (const request of requests) child.stdin.write(`${JSON.stringify(request)}\n`);
  });
}

// The agent server reaches the TUI over a Unix socket, so `vrel mcp` refuses to start on Windows.
const noAgentSocket = process.platform === "win32";

test("`vrel mcp` serves the agent MCP server with snapshot and act", { skip: noAgentSocket }, async (t) => {
  const home = tempDir(t);
  const replies = await mcpSession(home, [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ], 2);
  assert.equal(((replies[0]!.result as Record<string, unknown>).serverInfo as Record<string, unknown>).name, "vrel");
  const tools = (replies[1]!.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name);
  assert.deepEqual(tools.toSorted(), ["act", "snapshot"]);
});

test("`vrel mcp` snapshot with no TUI running returns an error result instead of hanging", { skip: noAgentSocket }, async (t) => {
  const home = tempDir(t);
  const replies = await mcpSession(home, [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "snapshot", arguments: {} } },
  ], 2);
  const result = replies.find((reply) => reply.id === 2)!.result as { isError: boolean; content: Array<{ text: string }> };
  assert.equal(result.isError, true);
  assert.match(result.content[0]!.text, /isn't running/);
});

test("VERSION matches package.json", (t) => {
  const home = tempDir(t);
  const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, "..", "package.json"), "utf8")) as { version: string };
  const source = readFileSync(CLI, "utf8");
  assert.match(source, new RegExp(`const VERSION = "${pkg.version.replace(/\./g, "\\.")}";`));
  assert.equal(vrel(home, ["--version"]).stdout.trim(), `vrel ${pkg.version}`);
});
