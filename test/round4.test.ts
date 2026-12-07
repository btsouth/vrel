import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { collectCrossSessionStats, collectDoctorReport, formatDoctorReport, formatStatsReport, toShareStats } from "../src/stats.ts";

const BASE_MS = Date.now() - 3_600_000;
const NOW_SEC = Math.floor(Date.now() / 1000);

function tempHome(t: TestContext): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "vrel-round4-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

const at = (ms: number): string => new Date(BASE_MS + ms).toISOString();
const opts = (home: string) => ({ home, claudeConfigDir: "", codexHome: "", geminiHome: "", geminiCliHome: "", days: 7 });

function put(path: string, rows: unknown[], mtimeSec = NOW_SEC): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  utimesSync(path, mtimeSec, mtimeSec);
}

function user(ms: number, content: unknown = "go"): unknown {
  return { type: "user", timestamp: at(ms), cwd: "/work/app", message: { role: "user", content } };
}

function asst(id: string, ms: number, read: number, write: number, model = "claude-opus-5-5", content: unknown[] = [{ type: "text", text: "ok" }]): unknown {
  return {
    type: "assistant", timestamp: at(ms), cwd: "/work/app",
    message: { id, model, role: "assistant", content, usage: { input_tokens: 10, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 100 } },
  };
}

const claudePath = (home: string, id: string, project = "-work-app") => join(home, ".claude", "projects", project, `${id}.jsonl`);

test("N1: a forked transcript's copied requests are counted once, and the JSON says how many were skipped", (t) => {
  const home = tempHome(t);
  const rows = [
    user(0), asst("msg_1", 100, 0, 50_000),
    user(1_000), asst("msg_2", 1_100, 50_000, 1_000),
    user(2_000), asst("msg_3", 2_100, 0, 52_000),
    user(3_000), asst("msg_4", 3_100, 52_000, 500),
  ];
  put(claudePath(home, "aaaaaaaa-0000-4000-8000-000000000001"), rows, NOW_SEC - 60);
  // The fork: the first two requests copied, then one of its own.
  put(claudePath(home, "bbbbbbbb-0000-4000-8000-000000000002"), [...rows.slice(0, 4), user(4_000), asst("msg_9", 4_100, 51_000, 500)]);
  const unique = 50_010 + 51_010 + 52_010 + 52_510 + 51_510;
  const doctor = collectDoctorReport(opts(home));
  assert.equal(doctor.turnCount, 5);
  assert.equal(doctor.totalInputTokens, unique);
  assert.equal(doctor.duplicateRequestsSkipped, 2);
  assert.equal(doctor.sessionCount, 2);
  const stats = collectCrossSessionStats(opts(home));
  assert.equal(stats.turnCount, 5);
  assert.equal(stats.totalInputTokens, unique);
  assert.equal(stats.duplicateRequestsSkipped, 2);
  // A copy that is nothing but repeats adds no session.
  put(claudePath(home, "cccccccc-0000-4000-8000-000000000003"), rows.slice(0, 2), NOW_SEC - 120);
  const again = collectDoctorReport(opts(home));
  assert.equal(again.turnCount, 5);
  assert.equal(again.duplicateRequestsSkipped, 3);
  assert.equal(again.sessionCount, 2);
});

test("N2: a share output names a model only when the whole name is a public one", (t) => {
  const shareOf = (models: string[]): string => {
    const home = tempHome(t);
    models.forEach((model, i) => {
      put(claudePath(home, `dddddddd-0000-4000-8000-00000000000${i}`), [user(0), asst(`msg_m${i}`, 100, 0, 1_000 * (i + 1), model)], NOW_SEC - i);
    });
    const stats = collectCrossSessionStats(opts(home));
    return JSON.stringify(toShareStats(stats)) + formatStatsReport(stats, false, true);
  };
  const mixed = shareOf(["claude-opus-5-5", "claude-opus-5-5-CANARYbuild", "gpt-5.6-CANARYcxmodel"]);
  assert.doesNotMatch(mixed, /CANARY/);
  assert.doesNotMatch(mixed, /gpt-5\.6/, "no part of a private name is shown");
  assert.match(mixed, /claude-opus-5-5/);
  assert.match(mixed, /custom-model/);
  const known = shareOf(["gemini-3.1-pro-preview", "qwen3-coder-480b-a35b-instruct", "gpt-6.2-sol"]);
  for (const name of ["gemini-3.1-pro-preview", "qwen3-coder-480b-a35b-instruct", "gpt-6.2-sol"]) assert.ok(known.includes(name), name);
  assert.doesNotMatch(known, /custom-model/);
});

test("N12: stats ranks projects and models by tokens, so an unpriced model with the most tokens stays in the top six", (t) => {
  const home = tempHome(t);
  // Six small priced projects and one large project on a model with no price.
  const inProject = (cwd: string, rows: unknown[]) => rows.map((r) => ({ ...(r as object), cwd }));
  for (let i = 0; i < 6; i++) {
    put(claudePath(home, `eeeeeeee-0000-4000-8000-00000000000${i}`, `-work-small${i}`),
      inProject(`/work/small${i}`, [user(0), asst(`msg_s${i}`, 100, 0, 1_000, "claude-opus-5-5")]), NOW_SEC - i);
  }
  put(claudePath(home, "ffffffff-0000-4000-8000-000000000001", "-work-huge"),
    inProject("/work/huge", [user(0), asst("msg_h", 100, 0, 900_000, "acme-internal-model")]), NOW_SEC - 10);
  const stats = collectCrossSessionStats(opts(home));
  assert.equal(stats.projects.length, 6);
  assert.match(stats.projects[0]!.name, /huge/);
  assert.equal(stats.models[0]!.model, "acme-internal-model");
  assert.equal(stats.models[0]!.costUsd, 0);
});

test("N15: every agent row in the start-up section gets its fix line, in the report and in --share", (t) => {
  const home = tempHome(t);
  const ag = join(home, ".gemini", "antigravity", "brain", "77777777-0000-4000-8000-000000000007", ".system_generated", "logs", "transcript.jsonl");
  put(ag, [
    { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: at(0), content: "<USER_REQUEST>go</USER_REQUEST>" },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: at(100), model: "gemini-4-neon", input_tokens: 2_000, cache_read_tokens: 0, output_tokens: 10, tool_calls: [] },
  ]);
  const codex = join(home, ".codex", "sessions", "2026", "01", "01", "rollout-2026-01-01T00-00-00-bbbb.jsonl");
  put(codex, [
    { timestamp: at(0), type: "session_meta", payload: { cwd: "/work/app" } },
    { timestamp: at(1), type: "event_msg", payload: { type: "task_started", turn_id: "a" } },
    { timestamp: at(10), type: "turn_context", payload: { turn_id: "a", model: "gpt-6.2-sol" } },
    { timestamp: at(20), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] } },
    { timestamp: at(30), type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 3_000, cached_input_tokens: 0, output_tokens: 10 } } } },
    { timestamp: at(40), type: "event_msg", payload: { type: "task_complete", duration_ms: 40 } },
  ]);
  const report = collectDoctorReport(opts(home));
  const agents = report.context.startup.map((st) => st.agent).sort();
  assert.deepEqual(agents, ["antigravity", "codex"]);
  for (const share of [false, true]) {
    const lines = formatDoctorReport(report, false, share).split("\n");
    for (const title of ["Antigravity", "Codex"]) {
      const at = lines.findIndex((l) => new RegExp(`^\\s+${title}\\s+\\d`).test(l));
      assert.ok(at >= 0, `${title} row (share ${share})`);
      assert.match(lines[at + 2] ?? "", /→ The (?:Antigravity|Codex) transcript does not record what the start-up context/, `${title} fix (share ${share})`);
    }
  }
});
