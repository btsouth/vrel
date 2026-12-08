import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { BUST_CAUSE_EVIDENCE } from "../src/insight.ts";
import { createDemoStore } from "../src/demo-data.ts";
import { buildInspectReport, CliError, demoSession, resolveSession } from "../src/inspect.ts";
import { discoverLocalSessions, SESSION_LABEL_MAX } from "../src/sessions.ts";
import {
  collectCrossSessionStats,
  collectDoctorReport,
  compareFindings,
  computeSessionAnalytics,
  formatDoctorReport,
  startupFix,
  toShareDoctorReport,
  type DoctorFinding,
  type DoctorReport,
  type DoctorStartup,
} from "../src/stats.ts";

const CLI = resolve(import.meta.dirname, "..", "src", "cli.ts");
const BASE_MS = Date.now() - 3_600_000;
const NOW_SEC = Math.floor(Date.now() / 1000);

function tempHome(t: TestContext): string {
  // The temp dir is a symlink on macOS, and discovery reports canonical paths.
  const home = realpathSync(mkdtempSync(join(tmpdir(), "vrel-findings-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function put(path: string, text: string, mtimeSec = NOW_SEC): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, mtimeSec, mtimeSec);
}

function jsonl(...rows: unknown[]): string {
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}

const at = (ms: number): string => new Date(BASE_MS + ms).toISOString();

const opts = (home: string) => ({ home, claudeConfigDir: "", codexHome: "", geminiHome: "", days: 7 });

function user(ms: number, content: unknown, cwd = "/work/demo-app"): unknown {
  return { type: "user", timestamp: at(ms), cwd, message: { role: "user", content } };
}

function assistant(id: string, ms: number, content: unknown[], usage: Record<string, number>): unknown {
  return { type: "assistant", timestamp: at(ms), message: { id, model: "claude-sonnet-4-6", usage, content } };
}

const usage = (read: number, write: number, input = 10) => ({ input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 10 });

/** Claude rows where `calls` run one after another, each failing with `error` unless it is null. */
function claudeCalls(tool: string, calls: Array<{ command: string; error: string | null }>, startMs = 0): unknown[] {
  const rows: unknown[] = [user(startMs, "Run the checks")];
  let ms = startMs + 100;
  let total = 1_000;
  calls.forEach((c, i) => {
    rows.push(assistant(`a${startMs}-${i}`, ms, [{ type: "tool_use", id: `t${startMs}-${i}`, name: tool, input: { command: c.command } }], usage(total, 50)));
    total += 60;
    rows.push(user(ms + 50, [{ type: "tool_result", tool_use_id: `t${startMs}-${i}`, content: c.error ?? "ok", is_error: c.error !== null }]));
    ms += 1_000;
  });
  rows.push(assistant(`a${startMs}-end`, ms, [{ type: "text", text: "done" }], usage(total, 20)));
  return rows;
}

function claudeSession(home: string, id: string, rows: unknown[], project = "-work-demo-app", mtimeSec = NOW_SEC): string {
  const path = join(home, ".claude", "projects", project, `${id}.jsonl`);
  put(path, jsonl(...rows), mtimeSec);
  return path;
}

/** Antigravity rows: a prompt, then each call as a planner step and its result. */
function antigravityRows(prompt: string, calls: Array<{ command: string; error: boolean }>): unknown[] {
  const rows: unknown[] = [{ step_index: 0, type: "USER_INPUT", created_at: at(0), content: prompt }];
  let step = 1;
  calls.forEach((c, i) => {
    rows.push({
      step_index: step++, type: "PLANNER_RESPONSE", created_at: at(1_000 + i * 2_000), model: "gemini-4-neon", input_tokens: 100, cache_read_tokens: 1_000 + i * 100, output_tokens: 10,
      tool_calls: [{ name: "run_command", args: { CommandLine: c.command } }],
    });
    rows.push({ step_index: step++, type: "GENERIC", created_at: at(2_000 + i * 2_000), status: c.error ? "ERROR" : "DONE", content: c.error ? "Command exited with code 1\nnpm ERR! missing script" : "ok" });
  });
  return rows;
}

function antigravitySession(home: string, conv: string, rows: unknown[]): void {
  put(join(home, ".gemini", "antigravity", "brain", conv, ".system_generated", "logs", "transcript.jsonl"), jsonl(...rows));
}

function vrel(home: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, NO_COLOR: "1" };
  // FORCE_COLOR goes too: node's test runner sets it in a terminal, and Node warns on stderr when both are set.
  for (const key of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GEMINI_HOME", "GEMINI_CLI_HOME", "FORCE_COLOR"]) delete env[key];
  const run = spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8", input: "", timeout: 30_000 });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

function ids(report: DoctorReport): string[] {
  return report.findings.map((f) => f.id);
}

test("A1/A3: finding ids are unique and stable, and inspect gives a session's findings the ids doctor gives them", (t) => {
  const home = tempHome(t);
  // One session with two retry loops of the same tool, on different calls.
  const fail = "Exit code 1\nFAIL";
  claudeSession(home, "11110000-0000-4000-8000-000000000001", claudeCalls("Bash", [
    ...Array.from({ length: 3 }, () => ({ command: "npm test", error: fail })),
    ...Array.from({ length: 3 }, () => ({ command: "npm run lint", error: fail })),
  ]));
  // The same tool name failing in two agents: a Claude session and an Antigravity session.
  claudeSession(home, "22220000-0000-4000-8000-000000000002", claudeCalls("run_command", [{ command: "make deploy", error: "boom" }]), "-work-other");
  antigravitySession(home, "conv-one", antigravityRows("<USER_REQUEST>deploy</USER_REQUEST>", [{ command: "make deploy", error: true }]));

  const report = collectDoctorReport(opts(home));
  const all = ids(report);
  assert.equal(new Set(all).size, all.length, `duplicate ids: ${all.join(", ")}`);
  const loops = all.filter((id) => id.startsWith("retry-loop.Bash.11110000."));
  assert.equal(loops.length, 2, "two loops in one session get two ids");
  assert.deepEqual(report.retryLoops.map((l) => l.id).sort(), [...loops].sort());
  const runCommand = report.failures.find((f) => f.tool === "run_command")!;
  assert.equal(runCommand.errors, 2);
  assert.equal(runCommand.sessions, 2);
  assert.equal(all.filter((id) => id === "tool-failure.run_command").length, 1);
  assert.deepEqual(ids(collectDoctorReport(opts(home))), all, "the same data gives the same ids in the same order");

  const resolved = resolveSession("11110000", { home, claudeConfigDir: "", codexHome: "", geminiHome: "" });
  const inspect = buildInspectReport(resolved, { turns: 10, full: false });
  const inspectIds = (inspect.findings as Array<{ id: string | null }>).map((f) => f.id);
  assert.ok(inspectIds.every((id) => typeof id === "string" && id.length > 0), "no inspect finding has a null id");
  for (const id of loops) assert.ok(inspectIds.includes(id), `inspect has doctor's ${id}`);
});

test("A2: a session label is `<agent> · <short name>`, bounded, and never carries the first prompt", (t) => {
  const home = tempHome(t);
  // A machine-written first prompt of thread, run and item ids, and no project path in any call.
  const block = Array.from({ length: 12 }, (_, i) => `thread_${i}a9f3c2e1-run_${i}b7d4-item_${i}c0ffee`).join(" ");
  antigravitySession(home, "conv-ids", antigravityRows(`<USER_REQUEST>${block}</USER_REQUEST>`, [
    { command: "npm test", error: true }, { command: "npm test", error: true }, { command: "npm test", error: true },
  ]));
  // A Claude session whose working directory has a very long last segment.
  claudeSession(home, "33330000-0000-4000-8000-000000000003", [
    user(0, "go", `/work/${"x".repeat(300)}`),
    assistant("q1", 100, [{ type: "text", text: "ok" }], usage(0, 1_000)),
  ], "-work-long");

  const found = discoverLocalSessions({ home, claudeConfigDir: "", codexHome: "", geminiHome: "", limit: 0 });
  assert.equal(found.length, 2);
  for (const s of found) assert.ok(s.label.length <= SESSION_LABEL_MAX, `label too long (${s.label.length}): ${s.label}`);

  const report = collectDoctorReport(opts(home));
  assert.equal(report.retryLoops.length, 1);
  const labels = [
    ...report.retryLoops.map((l) => l.session),
    ...report.findings.flatMap((f) => f.sessions.map((s) => s.label)),
  ];
  assert.ok(labels.length > 0);
  for (const label of labels) {
    assert.ok(label.length <= SESSION_LABEL_MAX, `label too long (${label.length}): ${label}`);
    // A short name taken from the prompt is at most its first 28 characters; the rest of the prompt never is.
    assert.doesNotMatch(label, /thread_[1-9]|item_/, "the first prompt is not part of a label");
  }
  assert.match(report.retryLoops[0]!.session, /^antigravity · /);
  const sessions = JSON.parse(vrel(home, ["sessions"]).stdout) as { sessions: Array<{ label: string }> };
  for (const s of sessions.sessions) assert.ok(s.label.length <= SESSION_LABEL_MAX);
});

/** Every key at any depth of a JSON value. */
function keysOf(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const v of value) keysOf(v, out);
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      keysOf(v, out);
    }
  }
  return out;
}

test("A4/A5: JSON carries no USD fields without --usd, and says when and over what window it was made", (t) => {
  const home = tempHome(t);
  claudeSession(home, "44440000-0000-4000-8000-000000000004", claudeCalls("Bash", [{ command: "ls", error: null }]));
  for (const cmd of ["doctor", "stats"]) {
    for (const extra of [[], ["--share"]]) {
      const body = JSON.parse(vrel(home, [cmd, "--json", ...extra]).stdout) as Record<string, unknown>;
      const usdKeys = keysOf(body).filter((k) => /Usd$|^unpriced/.test(k));
      assert.deepEqual(usdKeys, [], `${cmd} ${extra.join(" ")} without --usd`);
      assert.ok(Number.isFinite(Date.parse(String(body.generatedAt))), `${cmd} generatedAt`);
      const since = Date.parse(String(body.since));
      assert.ok(Math.abs(Date.parse(String(body.generatedAt)) - 7 * 86_400_000 - since) < 1_000, `${cmd} since is 7 days before generatedAt`);
    }
    const withUsd = JSON.parse(vrel(home, [cmd, "--json", "--usd"]).stdout) as Record<string, unknown>;
    assert.ok("totalCostUsd" in withUsd && "unpricedTurns" in withUsd, `${cmd} --usd keeps the estimates`);
    const allTime = JSON.parse(vrel(home, [cmd, "--json", "--all"]).stdout) as Record<string, unknown>;
    assert.equal(allTime.since, null);
  }
  const help = vrel(home, ["doctor", "--help"]).stdout;
  assert.match(help, /Without it, JSON has no\s+\*Usd field/);
  const inspect = JSON.parse(vrel(home, ["inspect", "latest"]).stdout) as Record<string, unknown>;
  assert.ok(Number.isFinite(Date.parse(String(inspect.generatedAt))));
  assert.deepEqual(keysOf(inspect).filter((k) => /usd|unpriced/i.test(k)), []);
});

/** A Claude session whose memory files load at start-up (two of them) and one more, large, mid-session. */
function memorySession(home: string, id: string, withPaths = true): void {
  const file = (path: string, chars: number) => (withPaths ? { path, content: "m".repeat(chars) } : { content: "m".repeat(chars) });
  const rows: unknown[] = [
    { type: "api-request-shape", timestamp: at(0), shapeHash: "h", shape: { system: [{ type: "text", text: "s".repeat(13_300) }], tools: [{ name: "Read", description: "d".repeat(26_600) }] } },
    { type: "attachment", timestamp: at(0), attachment: { type: "instructions", files: [file("/home/dev/.claude/CLAUDE.md", 1_000), file("/work/demo-app/CLAUDE.md", 3_000)] }, rendered: [{ content: "r".repeat(10_640) }] },
    user(1, "start"),
    assistant("m0", 2, [{ type: "text", text: "a" }], usage(0, 30_000, 0)),
    user(3, "next"),
    { type: "attachment", timestamp: at(4), attachment: { type: "nested_memory", ...(withPaths ? { path: "/work/demo-app/sub/CLAUDE.md" } : {}), files: [file("/work/demo-app/sub/CLAUDE.md", 5_000)] }, rendered: [{ content: "n".repeat(53_200) }] },
  ];
  let total = 30_000 + 20_010;
  rows.push(assistant("m1", 5, [{ type: "text", text: "a" }], usage(30_000, 20_010, 0)));
  for (let i = 2; i < 30; i++) {
    rows.push(user(5 + i, "q"));
    rows.push(assistant(`m${i}`, 6 + i, [{ type: "text", text: "a" }], usage(total, 12, 0)));
    total += 12;
  }
  claudeSession(home, id, rows);
}

test("B1/A6: each memory file is its own row with its path; heaviest and composition agree; --share shows no path", (t) => {
  const home = tempHome(t);
  memorySession(home, "55550000-0000-4000-8000-000000000005");
  const resolved = resolveSession("55550000", { home, claudeConfigDir: "", codexHome: "", geminiHome: "" });
  const inspect = buildInspectReport(resolved, { turns: 50, full: false });
  const context = inspect.context as Record<string, Array<Record<string, unknown>>>;
  const memoryInput = context.input!.filter((s) => s.source === "memory");
  assert.deepEqual(memoryInput.map((s) => s.path).sort(), ["/home/dev/.claude/CLAUDE.md", "/work/demo-app/CLAUDE.md", "/work/demo-app/sub/CLAUDE.md"]);
  assert.ok(memoryInput.every((s) => s.name === "CLAUDE.md"));
  const startupParts = (context.startup as unknown as { parts: Array<Record<string, unknown>> }).parts.filter((p) => p.source === "memory");
  assert.equal(startupParts.length, 2, "the two start-up files are two parts");
  const heavy = context.heaviest!.find((h) => h.source === "memory")!;
  assert.equal(heavy.path, "/work/demo-app/sub/CLAUDE.md");
  // The same block in the latest request has the same size: one file, one model, still in the window.
  const sameInComposition = context.composition!.find((s) => s.source === "memory" && s.path === heavy.path)!;
  assert.equal(sameInComposition.tokens, heavy.tokens);
  assert.equal(heavy.inWindow, true);
  // With one recent turn requested, the turn the heaviest item entered on is still listed.
  const oneTurn = buildInspectReport(resolved, { turns: 1, full: false });
  const oneHeavy = (oneTurn.context as Record<string, Array<Record<string, unknown>>>).heaviest!.find((h) => h.source === "memory")!;
  const listed = (oneTurn.turns as Array<Record<string, unknown>>).find((x) => x.turn === oneHeavy.turn);
  assert.equal(listed?.referenced, true, "the heaviest item's turn is in turns[]");

  const report = collectDoctorReport(opts(home));
  assert.equal(report.context.heaviest.find((h) => h.source === "memory")!.path, "/work/demo-app/sub/CLAUDE.md");
  assert.equal(report.context.input.filter((s) => s.source === "memory").length, 3);
  const shareJson = JSON.stringify(toShareDoctorReport(report));
  const shareText = formatDoctorReport(report, false, true);
  for (const out of [shareJson, shareText]) {
    assert.doesNotMatch(out, /\/work|\/home|demo-app|sub\//, "no path in --share");
    // Any `a/b` that looks like a path: only "w/o"-style words are fine, and none occur.
    assert.doesNotMatch(out, /[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\//);
  }
  const sharedNames = (toShareDoctorReport(report).context as { input: Array<{ source: string; name?: string }> }).input
    .filter((s) => s.source === "memory").map((s) => s.name);
  assert.deepEqual(sharedNames, ["CLAUDE.md"], "share merges memory rows into the allowlisted base name");

  // Where the transcript records no path, the row is as before: no path.
  const bare = tempHome(t);
  memorySession(bare, "66660000-0000-4000-8000-000000000006", false);
  const bareReport = collectDoctorReport(opts(bare));
  assert.ok(bareReport.context.input.filter((s) => s.source === "memory").every((s) => s.path === undefined));

  // A nested memory attachment that records only its own path (no files list) still gets a row with that path.
  const pathOnly = tempHome(t);
  claudeSession(pathOnly, "67670000-0000-4000-8000-000000000067", [
    user(0, "start"),
    assistant("p0", 1, [{ type: "text", text: "a" }], usage(0, 30_000, 0)),
    user(2, "next"),
    { type: "attachment", timestamp: at(3), attachment: { type: "nested_memory", path: "/work/demo-app/lib/AGENTS.md" }, rendered: [{ content: "n".repeat(26_600) }] },
    assistant("p1", 4, [{ type: "text", text: "a" }], usage(30_000, 10_010, 0)),
  ]);
  const pathOnlyRows = collectDoctorReport(opts(pathOnly)).context.input.filter((s) => s.source === "memory");
  assert.deepEqual(pathOnlyRows.map((s) => [s.name, s.path]), [["AGENTS.md", "/work/demo-app/lib/AGENTS.md"]]);
});

test("A6: --turns is documented, and heaviest[] sizes are explained against composition[]", (t) => {
  const home = tempHome(t);
  const help = vrel(home, ["inspect", "--help"]).stdout;
  assert.match(help, /default 50; 0 lists\s+none/);
  assert.match(help, /referenced: true/);
  assert.match(help, /heaviest\[\]\.tokens is the block's size when it entered/);

  // In the demo, some heaviest items entered on turns no finding names; with one recent turn they are still listed.
  const demo = buildInspectReport(demoSession(createDemoStore()), { turns: 1, full: false });
  const listed = new Set((demo.turns as Array<{ turn: number }>).map((x) => x.turn));
  const findingTurns = new Set((demo.findings as Array<{ turn?: number }>).map((f) => f.turn));
  const heavyTurns = ((demo.context as Record<string, unknown>).heaviest as Array<{ turn: number }>).map((h) => h.turn);
  assert.ok(heavyTurns.some((n) => !findingTurns.has(n)), "the demo has a heaviest item no finding refers to");
  for (const n of heavyTurns) assert.ok(listed.has(n), `heaviest turn ${n} is in turns[]`);
});

test("A7: impact.sessions counts every session; sessions[] lists the top 3", (t) => {
  const home = tempHome(t);
  for (let i = 0; i < 4; i++) {
    claudeSession(home, `7777000${i}-0000-4000-8000-00000000000${i}`, [
      user(0, "go"),
      assistant(`b${i}1`, 100, [{ type: "text", text: "a" }], usage(0, 5_000, 20)),
      user(200, "more"),
      assistant(`b${i}2`, 1_000, [{ type: "text", text: "b" }], usage(5_000, 100, 20)),
      user(399_000, "back"),
      assistant(`b${i}3`, 400_000, [{ type: "text", text: "c" }], usage(0, 0, 5_200 + i)),
    ], `-work-p${i}`);
  }
  const report = collectDoctorReport(opts(home));
  const bust = report.findings.find((f) => f.kind === "cacheBust")!;
  assert.equal(bust.impact.sessions, 4);
  assert.equal(bust.sessions.length, 3);
  assert.equal(bust.impact.basis, "resent");
  // inspect gives the same bust in one of those sessions the same id.
  const one = buildInspectReport(resolveSession("77770000", { home, claudeConfigDir: "", codexHome: "", geminiHome: "" }), { turns: 0, full: false });
  assert.ok((one.findings as Array<{ id: string }>).some((f) => f.id === bust.id), `inspect has ${bust.id}`);
  assert.match(bust.id, /^cache-bust\.[a-zA-Z0-9]+$/);
  const help = vrel(home, ["doctor", "--help"]).stdout;
  assert.match(help, /sessions\[\] lists at most the top few/);
});

test("A7: context pressure counts every session near its window, not only the 8 it lists", (t) => {
  const home = tempHome(t);
  // Each session compacted on its own at 170k (that shows its 200k window) and is back at 180k.
  for (let i = 0; i < 9; i++) {
    claudeSession(home, `bbbb000${i}-0000-4000-8000-00000000000${i}`, [
      user(0, "go"),
      { type: "system", subtype: "compact_boundary", timestamp: at(50), compactMetadata: { trigger: "auto", preTokens: 170_000 } },
      assistant(`p${i}`, 100, [{ type: "text", text: "a" }], usage(0, 180_000, 10)),
    ], `-work-q${i}`);
  }
  const report = collectDoctorReport(opts(home));
  assert.equal(report.contextPressureCount, 9);
  assert.equal(report.contextPressure.length, 8);
  const finding = report.findings.find((f) => f.kind === "contextPressure")!;
  assert.match(finding.title, /^9 sessions at 75%/);
  assert.equal(finding.impact.sessions, 9);
  assert.equal(finding.sessions.length, 8);
  assert.match(formatDoctorReport(report, false, true), /9 sessions at 75%\+ context/);
  assert.equal(toShareDoctorReport(report).contextPressureCount, 9);
});

test("A8: an ambiguous prefix names the total and the newest 10, newest first", (t) => {
  const home = tempHome(t);
  for (let i = 0; i < 12; i++) {
    const n = String(i).padStart(2, "0");
    claudeSession(home, `abcd00${n}-0000-4000-8000-0000000000${n}`, [user(0, "hi"), assistant(`x${n}`, 10, [{ type: "text", text: "a" }], usage(0, 100))], "-work-amb", NOW_SEC - 1_000 + i);
  }
  let error: CliError | undefined;
  try {
    resolveSession("abcd", { home, claudeConfigDir: "", codexHome: "", geminiHome: "" });
  } catch (e) {
    error = e as CliError;
  }
  assert.ok(error instanceof CliError);
  assert.equal(error.code, "ambiguous_session");
  assert.match(error.message, /matches 12 sessions; the newest 10:/);
  const listed = error.message.match(/abcd00\d\d/g)!;
  assert.equal(listed.length, 10);
  assert.equal(listed[0], "abcd0011", "newest first");
  assert.ok(!listed.includes("abcd0000") && !listed.includes("abcd0001"), "the two oldest are left out");
});

test("A9: a failed --json command prints only JSON on stdout and the human text on stderr", (t) => {
  const home = tempHome(t);
  for (let i = 0; i < 2; i++) claudeSession(home, `eeee000${i}-0000-4000-8000-00000000000${i}`, [user(0, "hi")], "-work-e");
  const cases = [
    ["doctor", "--json", "--dayz", "3"],
    ["stats", "--json", "--days", "soon"],
    ["inspect", "zzzz-missing"],
    ["inspect", "eeee"],
    ["handoff", "zzzz-missing", "--json"],
    ["sessions", "--limit", "-1"],
  ];
  for (const args of cases) {
    const run = vrel(home, args);
    assert.notEqual(run.status, 0, args.join(" "));
    const body = JSON.parse(run.stdout) as { schemaVersion: number; error: { code: string; message: string } };
    assert.equal(body.schemaVersion, 1, args.join(" "));
    assert.ok(body.error.code && body.error.message, args.join(" "));
    assert.match(run.stderr, /^vrel: /, `${args.join(" ")}: human text on stderr`);
    assert.throws(() => JSON.parse(run.stderr), `${args.join(" ")}: stderr is not the JSON`);
  }
});

test("A10: vrel sessions says found[] is all time", (t) => {
  const home = tempHome(t);
  claudeSession(home, "aaaa0000-0000-4000-8000-000000000000", [user(0, "hi")], "-work-a", NOW_SEC - 30 * 86_400);
  const body = JSON.parse(vrel(home, ["sessions"]).stdout) as { scope: { found: string }; found: Array<{ sessions: number }> };
  assert.match(body.scope.found, /^all time/);
  assert.equal(body.found[0]!.sessions, 1, "a 30-day-old session is counted");
  assert.match(vrel(home, ["sessions", "--help"]).stdout, /at any age \(all time/);
});

function startup(parts: Array<[DoctorStartup["parts"][number]["source"], string | undefined, number]>, agent: DoctorStartup["agent"] = "claude", split = true): DoctorStartup {
  const total = parts.reduce((a, p) => a + p[2], 0);
  return {
    agent, sessions: 10, excludedSessions: 0, medianTokens: total, parts: parts.map(([source, name, tokens]) => ({ source, name, path: undefined, tokens, measured: false })),
    split, shareOfInput: 0.3, inputTokens: total * 100, carryTokens: total * 30, carryCachedTokens: total * 29, largest: [],
  };
}

test("B2: the start-up fix names what is large and can be changed, and what cannot", () => {
  const small = startup([["toolDefs", "built-in", 26_000], ["memory", undefined, 8_100], ["injected", "skill_listing", 5_700], ["system", undefined, 5_600],
    ["injected", "agent_listing_delta", 1_900], ["toolDefs", "MCP", 1_600], ["injected", "environment", 600]]);
  const fix = startupFix(small);
  assert.match(fix, /memory files 8\.1k .*skills listing 5\.7k .*subagent listing 1\.9k/);
  assert.doesNotMatch(fix, /MCP/, "1.6k of 49.5k MCP definitions is not worth naming");
  assert.match(fix, /built-in tool definitions and system prompt \(32k\) .*cannot be trimmed/);
  const mcpHeavy = startupFix(startup([["toolDefs", "built-in", 20_000], ["toolDefs", "MCP", 12_000], ["memory", undefined, 3_000], ["system", undefined, 5_000]]));
  assert.match(mcpHeavy, /^Trim the parts you can change, largest first: MCP tool definitions 12k \(disable MCP servers/);
  const codex = startupFix(startup([["startup", undefined, 33_000]], "codex", false));
  assert.match(codex, /does not record what the start-up context is made of/);
  assert.match(codex, /AGENTS\.md/);
});

test("B3: tool failures carry their most repeated calls; the fix names the top one; --share shows counts only", (t) => {
  const home = tempHome(t);
  const err = (n: number) => `Error: ENOENT missing fixture ${n}\n  at load (x.ts:1:1)`;
  claudeSession(home, "88880000-0000-4000-8000-000000000008", claudeCalls("Bash", [
    { command: "npm test", error: err(1) }, { command: "ls", error: null }, { command: "npm test", error: err(2) },
    ...Array.from({ length: 6 }, (_, i) => [{ command: `make step${i}`, error: err(10 + i) }, { command: "ls", error: null }]).flat(),
  ]));
  claudeSession(home, "99990000-0000-4000-8000-000000000009", claudeCalls("Bash", [{ command: "npm test", error: err(3) }]), "-work-b", NOW_SEC + 5);
  const report = collectDoctorReport(opts(home));
  const bash = report.failures.find((f) => f.tool === "Bash")!;
  assert.equal(bash.errors, 9);
  assert.equal(bash.calls.length, 5, "capped at 5");
  assert.deepEqual(bash.calls[0], {
    call: "npm test", failures: 3, sessions: 2,
    example: { sessionId: "99990000-0000-4000-8000-000000000009", turn: 1, error: "Error: ENOENT missing fixture 3" },
  });
  const finding = report.findings.find((f) => f.id === "tool-failure.Bash")!;
  assert.match(finding.fix, /`npm test` \(3 failures in 2 sessions\)/);
  assert.match(finding.fix, /vrel inspect 99990000-0000-4000-8000-000000000009/);
  assert.equal(finding.sessions[0]!.id, "99990000-0000-4000-8000-000000000009");

  const text = formatDoctorReport(report, false);
  assert.equal(text.split("\n").filter((l) => l.includes("most repeated:")).length, 1, "one extra line per tool");
  const share = [JSON.stringify(toShareDoctorReport(report)), formatDoctorReport(report, false, true)];
  for (const out of share) {
    assert.doesNotMatch(out, /npm test|make step|ENOENT|fixture/, "no call or error text in --share");
  }
});

test("B4: bust evidence says where each bust's evidence is", () => {
  for (const cause of ["ttl", "ttl5m", "modelHandoff"] as const) {
    assert.match(BUST_CAUSE_EVIDENCE[cause], /`vrel inspect <id>`/);
    assert.doesNotMatch(BUST_CAUSE_EVIDENCE[cause], /[Ee]ach turn's evidence/);
  }
  assert.match(BUST_CAUSE_EVIDENCE.ttl, /sessions\[\]/);
});

/** The context fixture: a 25k start-up, a ~20k tool result carried by 39 requests, almost all cache reads. */
function carriedSession(home: string, id: string, project = "-work-carried"): Array<{ read: number; write: number }> {
  const requests: Array<{ read: number; write: number }> = [{ read: 0, write: 25_000 }, { read: 25_000, write: 20_010 }];
  const rows: unknown[] = [
    { type: "api-request-shape", timestamp: at(0), shapeHash: "h", shape: { system: [{ type: "text", text: "s".repeat(13_300) }], tools: [{ name: "Read", description: "d".repeat(26_600) }] } },
    user(2, "start"),
    assistant("m0", 3, [{ type: "tool_use", id: "c0", name: "Read", input: { file_path: "/work/big.log" } }], usage(0, 25_000, 0)),
    user(4, [{ type: "tool_result", tool_use_id: "c0", content: "o".repeat(48_000) }]),
    assistant("m1", 5, [{ type: "text", text: "a" }], usage(25_000, 20_010, 0)),
  ];
  let total = 25_000 + 20_010;
  for (let i = 2; i < 40; i++) {
    rows.push(user(5 + i, "q"));
    rows.push(assistant(`m${i}`, 6 + i, [{ type: "text", text: "a" }], usage(total, 12, 0)));
    requests.push({ read: total, write: 12 });
    total += 12;
  }
  claudeSession(home, id, rows, project);
  return requests;
}

test("B5: every finding has a basis; carried findings split cached and uncached by each request's cache share; order is reliable", (t) => {
  const home = tempHome(t);
  const requests = carriedSession(home, "cccc0000-0000-4000-8000-00000000000c");
  // A retry loop in another agent, so Claude's start-up median is the carried session's alone.
  antigravitySession(home, "conv-loop", antigravityRows("<USER_REQUEST>test</USER_REQUEST>", Array.from({ length: 3 }, () => ({ command: "npm test", error: true }))));
  const report = collectDoctorReport(opts(home));
  const basis: Record<DoctorFinding["kind"], string> = {
    cacheBust: "resent", retryLoop: "count", toolFailure: "count", contextPressure: "count", contextItem: "carried", startupContext: "carried",
  };
  for (const f of report.findings) assert.equal(f.impact.basis, basis[f.kind], f.id);
  const item = report.findings.find((f) => f.kind === "contextItem")!;
  assert.equal(item.impact.cachedTokens! + item.impact.uncachedTokens!, item.impact.tokens);
  // The item entered on the second request and was carried on it and every later one: its cached share is the mean of theirs.
  const carried = requests.slice(1);
  const expected = carried.reduce((a, r) => a + r.read / (r.read + r.write), 0) / carried.length;
  assert.ok(Math.abs(item.impact.cachedTokens! / item.impact.tokens! - expected) < 0.002, `${item.impact.cachedTokens! / item.impact.tokens!} vs ${expected}`);
  assert.match(item.evidence, /Carried input is mostly read from cache/);
  const start = report.findings.find((f) => f.kind === "startupContext")!;
  assert.equal(start.impact.cachedTokens! + start.impact.uncachedTokens!, start.impact.tokens);
  // Start-up context is carried from the first request on: its cached share is the mean over every request.
  const startShare = requests.reduce((a, r) => a + r.read / (r.read + r.write), 0) / requests.length;
  assert.ok(Math.abs(start.impact.cachedTokens! / start.impact.tokens! - startShare) < 0.002, `${start.impact.cachedTokens! / start.impact.tokens!} vs ${startShare}`);
  for (let i = 1; i < report.findings.length; i++) assert.ok(compareFindings(report.findings[i - 1]!, report.findings[i]!) <= 0, "findings are in documented order");
  assert.equal(report.findings[0]!.severity, "error", "errors first");

  const mk = (id: string, severity: DoctorFinding["severity"], b: DoctorFinding["impact"]["basis"], tokens?: number, count = 1): DoctorFinding => ({
    id, kind: "cacheBust", severity, title: "", evidence: "", fix: "", sessions: [], impact: { count, tokens, basis: b, sessions: 1 },
  });
  const sorted = [mk("c", "warn", "count", undefined, 9), mk("b", "warn", "carried", 1_000_000), mk("a", "warn", "resent", 10), mk("e", "error", "count")].sort(compareFindings);
  assert.deepEqual(sorted.map((f) => f.id), ["e", "a", "b", "c"], "severity, then basis, then tokens; carried never outranks resent by size");
  assert.match(vrel(home, ["doctor", "--help"]).stdout, /findings\[\] order \(stable\): severity/);
});

test("B6: start-up says which sessions it counts and how many it left out", (t) => {
  const home = tempHome(t);
  carriedSession(home, "f1110000-0000-4000-8000-000000000001", "-work-s1");
  carriedSession(home, "f2220000-0000-4000-8000-000000000002", "-work-s2");
  // A subagent of the first session: in the window, not counted as a start-up.
  const sub = join(home, ".claude", "projects", "-work-s1", "f1110000-0000-4000-8000-000000000001", "subagents", "agent-x.jsonl");
  put(sub, jsonl(user(0, "sub task"), assistant("s0", 10, [{ type: "text", text: "a" }], usage(0, 30_000, 0)), user(20, "q"), assistant("s1", 30, [{ type: "text", text: "a" }], usage(30_000, 50, 0))));
  const report = collectDoctorReport(opts(home));
  const st = report.context.startup.find((s) => s.agent === "claude")!;
  assert.equal(st.sessions, 2);
  assert.equal(st.excludedSessions, 1);
  const finding = report.findings.find((f) => f.id === "startup-context.claude")!;
  assert.match(finding.evidence, /of 2 main sessions whose first request is in the window and that started fresh/);
  assert.match(finding.evidence, /The other 1 Claude Code session in the window \(subagents, resumed or forked sessions/);
  assert.equal(finding.impact.sessions, 3);
});

test("stats --json carries generatedAt and since like doctor", (t) => {
  const home = tempHome(t);
  const stats = collectCrossSessionStats({ ...opts(home), days: 3 });
  assert.ok(Math.abs(Date.parse(stats.generatedAt) - 3 * 86_400_000 - Date.parse(stats.since!)) < 1_000);
  assert.equal(collectCrossSessionStats({ ...opts(home), days: 0 }).since, null);
});

test("the unused-tools finding names MCP tools never called, and never an agent's built-in tools", () => {
  const store = createDemoStore();
  const listChecks = { name: "mcp__github__list_checks", source: "mcp:github", hash: "f1", tokens: 1_900, preview: "{ ref: string }" };
  const getIssue = { name: "mcp__linear__get_issue", source: "mcp:linear", hash: "f2", tokens: 1_100, preview: "{ id: string }" };
  // A proxy capture labels a non-MCP tool "tool"; it is the agent's own and cannot be unloaded by disabling a server.
  const custom = { name: "LocalTool", source: "tool", hash: "f3", tokens: 700, preview: "{}" };
  for (const turn of store.turns) turn.toolSchemas = [...turn.toolSchemas, custom, getIssue, listChecks];
  store.turns[1]!.messages.push({ role: "tool", label: "mcp__linear__get_issue", content: "", toolName: "mcp__linear__get_issue", toolArgs: '{"id":"BIL-9"}', toolResult: "BIL-9" });
  const a = computeSessionAnalytics(store);
  assert.deepEqual(a.unusedToolTax, { tools: ["mcp__github__list_checks"], tokensPerTurn: 1_900, turns: 6 });
  const finding = a.findings.find((f) => f.id === "unused-tools");
  assert.ok(finding, "an MCP tool that is never called is a finding");
  assert.match(finding.title, /^1 tool schemas never called \(1\.9k tok\/turn\)$/);
  for (const name of ["NotebookEdit", "WebSearch", "Skill", "LocalTool", "mcp__linear__get_issue"]) {
    assert.ok(!a.unusedToolTax.tools.includes(name), `${name} is not listed`);
  }

  // Built-in tools alone, however many go uncalled, are never a finding.
  const builtIn = computeSessionAnalytics(createDemoStore());
  assert.ok(createDemoStore().turns[0]!.toolSchemas.some((t) => t.name === "NotebookEdit"), "the demo sends NotebookEdit and never calls it");
  assert.deepEqual(builtIn.unusedToolTax.tools, []);
  assert.equal(builtIn.findings.some((f) => f.id === "unused-tools"), false);
});
