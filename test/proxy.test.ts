import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deflateSync, gzipSync } from "node:zlib";
import { exportBundle, loadBundle } from "../src/bundle.ts";
import { createLineObserver } from "../src/mcp-wrap.ts";
import { replayTurn, startVrelProxy } from "../src/proxy.ts";
import { createResponseParser } from "../src/sse-parser.ts";
import type { VrelStore } from "../src/types.ts";

async function mock(listener: RequestListener, host = "127.0.0.1") {
  const server = createServer(listener);
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { url: `http://${host}:${address.port}`, close: () => new Promise<void>((done) => server.close(() => done())) };
}

function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
}

function sse(events: object[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join("");
}

function anthropicEvents(input: number, read: number, write: number): object[] {
  return [
    { type: "message_start", message: { model: "claude-opus-4-6", usage: {
      input_tokens: input, output_tokens: 1, cache_read_input_tokens: read, cache_creation_input_tokens: write,
    } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Checking the prefix" } },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hello 🌍" } },
    { type: "content_block_start", index: 2, content_block: { type: "tool_use", name: "mcp__git__status", input: {} } },
    { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"branch":' } },
    { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '"main"}' } },
    { type: "message_delta", usage: { output_tokens: 64 } },
    { type: "message_stop" },
  ];
}

const openaiEvents = [
  { type: "response.output_item.added", output_index: 1, item: { type: "function_call", name: "lookup", arguments: "" } },
  { type: "response.output_text.delta", output_index: 0, delta: "Oi" },
  { type: "response.reasoning_summary_text.delta", output_index: 0, delta: "Checking" },
  { type: "response.function_call_arguments.delta", output_index: 1, delta: '{"path":"."}' },
  { type: "response.completed", response: {
    model: "gpt-5.3-codex", output: [
      { type: "message", content: [{ type: "output_text", text: "Oi" }] },
      { type: "function_call", name: "lookup", arguments: '{"path":"."}' },
    ], usage: { input_tokens: 4096, input_tokens_details: { cached_tokens: 3072 },
      output_tokens: 100, output_tokens_details: { reasoning_tokens: 50 } },
  } },
];

test("local proxy reconstructs provider streams, detects reorder, ingests telemetry, replays and round-trips bundles", async (t) => {
  const store: VrelStore = {
    mode: "live", sessionName: "test", proxyPort: 0, turns: [], logs: [], latencySamplesMs: [], p95SamplesMs: [],
  };
  const anthropicPaths: string[] = [];
  const anthropicBodies: string[] = [];
  let recordedAuth: string | undefined;
  const anthropic = await mock((req, res) => {
    anthropicPaths.push(req.url ?? "");
    recordedAuth = req.headers["x-api-key"]?.toString();
    req.setEncoding("utf8");
    let raw = "";
    req.on("data", (chunk: string) => { raw += chunk; });
    req.on("end", () => {
      anthropicBodies.push(raw);
      const isHit = anthropicPaths.length === 2;
      const payload = Buffer.from(sse(anthropicEvents(200, isHit ? 6000 : 0, isHit ? 0 : 6000)));
      const split = payload.indexOf(Buffer.from("🌍")) + 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(payload.subarray(0, split));
      setImmediate(() => res.end(payload.subarray(split)));
    });
  });
  t.after(anthropic.close);
  const openai = await mock((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`${sse(openaiEvents)}data: [DONE]\n\n`);
  });
  t.after(openai.close);
  let geminiPath = "";
  const gemini = await mock((req, res) => {
    geminiPath = req.url ?? "";
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      modelVersion: "gemini-4-neon",
      candidates: [{ content: { parts: [{ thought: true, text: "Plan" }, { text: "Done" },
        { functionCall: { name: "call", args: { a: 1 } } }] } }],
      usageMetadata: { promptTokenCount: 2000, cachedContentTokenCount: 1000, candidatesTokenCount: 40, thoughtsTokenCount: 10, toolUsePromptTokenCount: 100 },
    }));
  });
  t.after(gemini.close);
  const proxy = await startVrelProxy({
    port: 0, store, upstreamAnthropic: anthropic.url, upstreamOpenAI: openai.url, upstreamGemini: gemini.url,
  });
  t.after(proxy.close);
  const base = `http://127.0.0.1:${proxy.port}`;
  const statusTool = { name: "mcp__git__status", input_schema: { type: "object", properties: { name: { type: "string" } } } };
  const diffTool = { name: "mcp__git__diff", input_schema: { type: "object" } };
  const body = {
    model: "claude-opus-4-6", system: [{ type: "text", text: "System" }],
    messages: [{ role: "user", content: "Hi" }], tools: [statusTool, diffTool], stream: true,
  };

  for (const [index, tools] of [[statusTool, diffTool], [statusTool, diffTool], [diffTool, statusTool]].entries()) {
    const response = await post(`${base}/anthropic/v1/messages?beta=true`, { ...body, tools }, { "x-api-key": "fixture-key" });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), sse(anthropicEvents(200, index === 1 ? 6000 : 0, index === 1 ? 0 : 6000)));
  }
  const [cold, hit, bust] = store.turns;
  assert.ok(cold && hit && bust);
  assert.equal(anthropicPaths[0], "/v1/messages?beta=true");
  assert.equal(recordedAuth, "fixture-key");
  assert.equal(cold.requestHeaders.find((header) => header.key === "x-api-key")?.value, "[redacted]");
  assert.equal(cold.autopsy?.status, "cold");
  assert.equal(cold.context.uncachedInputTokens, 6200);
  assert.equal(cold.context.outputTokens, 64);
  assert.equal(cold.costUsd, 0.0401);
  assert.equal(cold.messages.find((message) => message.role === "assistant")?.content, "Hello 🌍");
  assert.equal(cold.messages.find((message) => message.role === "assistant")?.thinking, "Checking the prefix");
  assert.equal(cold.messages.find((message) => message.toolName === "mcp__git__status")?.toolArgs, '{"branch":"main"}');
  assert.deepEqual(cold.toolSchemas.map((tool) => tool.name), ["mcp__git__status", "mcp__git__diff"]);
  assert.equal(hit.context.cachedTokens, 6000);
  assert.equal(hit.context.uncachedInputTokens, 200);
  assert.equal(hit.costUsd, 0.0056);
  assert.equal(hit.autopsy?.status, "hit");
  assert.equal(bust.toolSchemas[1]?.hash, cold.toolSchemas[0]?.hash);
  assert.equal(bust.autopsy?.status, "bust");
  assert.match(bust.autopsy.rootCause, /schema order mutated/);
  assert.equal(bust.autopsy.wastedTokens, 6000);
  assert.equal(bust.autopsy.wastedUsd, 0.0345);

  const response = await post(`${base}/v1/responses`, { model: "gpt-5.3-codex", input: "Hi", stream: true });
  await response.text();
  const openaiTurn = store.turns[3]!;
  assert.equal(openaiTurn.context.cachedTokens, 3072);
  assert.equal(openaiTurn.context.uncachedInputTokens, 1024);
  assert.equal(openaiTurn.context.thinkingTokens, 50);
  assert.equal(openaiTurn.costUsd, 0.0037296);
  assert.equal(openaiTurn.messages.find((message) => message.role === "assistant")?.thinking, "Checking");
  assert.equal(openaiTurn.messages.find((message) => message.toolName === "lookup")?.toolArgs, '{"path":"."}');

  await (await post(`${base}/gemini/v1beta/models/gemini-4-neon:generateContent?key=fixture-key&alt=json`, { contents: [] })).text();
  const geminiTurn = store.turns[4]!;
  assert.match(geminiPath, /key=fixture-key/);
  assert.doesNotMatch(geminiTurn.path, /fixture-key/);
  assert.equal(geminiTurn.context.outputTokens, 50);
  assert.equal(geminiTurn.context.thinkingTokens, 10);
  assert.equal(geminiTurn.context.uncachedInputTokens, 1100);
  assert.equal(geminiTurn.costUsd, 0.0042);
  assert.equal(geminiTurn.messages.find((message) => message.role === "assistant")?.thinking, "Plan");

  const trace = { resourceSpans: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: "worker" } }] },
    scopeSpans: [{ scope: { name: "example-scope" }, spans: [
      { spanId: "1111111111111111", name: "GET", startTimeUnixNano: "1796500000000000001", endTimeUnixNano: "1796500000003000001" },
      { spanId: "2222222222222222", parentSpanId: "1111111111111111", name: "query",
        startTimeUnixNano: "1796500000001000011", endTimeUnixNano: "1796500000002000012",
        status: { code: 2 }, attributes: [{ key: "db.system", value: { stringValue: "sqlite" } }] },
    ] }] }] };
  assert.deepEqual(await (await post(`${base}/v1/traces`, trace)).json(), { partialSuccess: {}, ingested: 2 });
  assert.equal(store.turns.length, 5);
  const [root, parent, child] = geminiTurn.spans;
  assert.equal(root?.id, parent?.parentId);
  assert.equal(parent?.id, child?.parentId);
  assert.equal(parent?.service, "worker");
  assert.ok(Math.abs((child?.startMs ?? 0) - (parent?.startMs ?? 0) - 1.00001) < 1e-9);
  assert.equal(child?.durationMs, 1);
  assert.equal(child?.status, "error");
  assert.equal(child?.attributes.find(({ key }) => key === "status.code")?.value, "2");

  const event = { method: "tools/list", service: "mcp:git", durationMs: 2, requestBytes: 20, responseBytes: 83, status: "ok" };
  for (const toolNames of [["status", "diff"], ["diff", "status"]]) {
    assert.deepEqual(await (await post(`${base}/v1/mcp-event`, { ...event, toolNames })).json(), { accepted: true });
  }
  assert.equal(store.turns.length, 5);
  const drift = geminiTurn.spans.at(-1);
  assert.equal(drift?.parentId, root?.id);
  assert.equal(drift?.status, "warn");
  assert.match(drift?.detail ?? "", /order drift at index 0/);
  const bad = await post(`${base}/v1/mcp-event`, { ...event, responseBytes: -1 });
  assert.equal(bad.status, 400);
  await bad.text();

  const replay = await replayTurn(bust, { upstreamAnthropic: anthropic.url, headers: { "x-api-key": "replay-key" } });
  assert.equal(replay.index, bust.index + 1);
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.rawRequestJson, bust.rawRequestJson);
  assert.equal(anthropicBodies.at(-1), bust.rawRequestJson);
  assert.equal(recordedAuth, "replay-key");
  assert.notEqual(replay.id, bust.id);

  const dir = mkdtempSync(join(tmpdir(), "vrel-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "capture.vrel.json");
  const occupied = join(dir, "occupied");
  mkdirSync(occupied);
  assert.throws(() => exportBundle(store, occupied), /EISDIR|ENOTDIR|EEXIST|EPERM/);
  assert.deepEqual(readdirSync(dir), ["occupied"]);
  assert.equal(exportBundle(store, path), path);
  const imported = loadBundle(path);
  assert.deepEqual(JSON.parse(JSON.stringify(imported.turns)), JSON.parse(JSON.stringify(store.turns)));
  assert.deepEqual(JSON.parse(JSON.stringify(imported.logs)), JSON.parse(JSON.stringify(store.logs)));
  writeFileSync(path, JSON.stringify({ version: 1, exportedAt: "", sessionName: "", turns: [{ ...cold, spans: [null] }], logs: [], latencySamplesMs: [], p95SamplesMs: [] }));
  assert.throws(() => loadBundle(path), /Invalid vrel bundle fields/);

  const responder = `
    const readline = require("node:readline");
    readline.createInterface({ input: process.stdin }).on("line", (line) => {
      const { method, id } = JSON.parse(line);
      const result = method === "tools/list" ? { tools: [{name:"peek"}] } : { isError: true, content: [{text:"é"}] };
      const bytes = Buffer.from(JSON.stringify({jsonrpc:"2.0", id, result}) + "\\r\\n");
      process.stdout.write(bytes.subarray(0, 11));
      process.stdout.write(bytes.subarray(11));
    });
  `;
  const cli = process.env.VREL_TEST_BIN ?? process.execPath;
  const cliArgs = process.env.VREL_TEST_BIN ? [] : ["src/cli.ts"];
  const wrapper = spawn(cli, [...cliArgs, "mcp", "--", process.execPath, "-e", responder], {
    env: { ...process.env, VREL_URL: base, VREL_MCP_NAME: "fixture-mcp" }, stdio: ["pipe", "pipe", "inherit"],
  });
  const messages = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\r\n' +
    '{"jsonrpc":"2.0","id":"1","method":"tools/call","params":{"name":"peek","arguments":{"label":"🌍"}}}\r\n';
  const closed = once(wrapper, "close");
  wrapper.stdin.end(messages);
  const chunks: Buffer[] = [];
  for await (const chunk of wrapper.stdout) chunks.push(chunk);
  assert.deepEqual(await closed, [0, null]);
  const expected = '{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"peek"}]}}\r\n' +
    '{"jsonrpc":"2.0","id":"1","result":{"isError":true,"content":[{"text":"é"}]}}\r\n';
  assert.deepEqual(Buffer.concat(chunks), Buffer.from(expected));
  const mcpCall = geminiTurn.spans.find((span) => span.name === "tools/call peek");
  assert.equal(mcpCall?.service, "fixture-mcp");
  assert.equal(mcpCall?.status, "error");
  assert.equal(mcpCall?.attributes.find(({ key }) => key === "request_bytes")?.value,
    String(Buffer.byteLength(messages.slice(messages.indexOf("\n") + 1))));

  for (const [args, expectedError] of [
    [["mcp", "--"], /Usage: vrel mcp/],
    [["replay"], /Usage: vrel replay/],
  ] as const) {
    const rejected = spawnSync(cli, [...cliArgs, ...args], { encoding: "utf8", timeout: 30_000 });
    assert.equal(rejected.status, 2, rejected.stderr);
    assert.match(rejected.stderr, expectedError);
  }

  const tail = spawnSync(cli, [...cliArgs, "tail"], {
    input: '{"event":"first"}\r\ninvalid\n\n{"event":"last"}', encoding: "utf8", timeout: 30_000,
  });
  assert.equal(tail.status, 0, tail.stderr);
  assert.equal(tail.stdout, '{"event":"first"}\n{"event":"last"}\n');

  const inputFile = join(dir, "tail.jsonl");
  writeFileSync(inputFile, '{"from":"file"}');
  const fromFile = spawnSync(cli, [...cliArgs, "tail", inputFile], { encoding: "utf8", timeout: 30_000 });
  assert.equal(fromFile.status, 0, fromFile.stderr);
  assert.equal(fromFile.stdout, '{"from":"file"}\n');

  exportBundle(store, path);
  const missingTurn = spawnSync(cli, [...cliArgs, "replay", path, "9999"], { encoding: "utf8", timeout: 30_000 });
  assert.equal(missingTurn.status, 1);
  assert.match(missingTurn.stderr, /Captured turn not found/);
  const replayProcess = spawn(cli, [...cliArgs, "replay", path, "3"], {
    env: { ...process.env, VREL_UPSTREAM_ANTHROPIC: anthropic.url, ANTHROPIC_API_KEY: "cli-replay-key" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const replayClosed = once(replayProcess, "close");
  const replayChunks: Buffer[] = [];
  for await (const chunk of replayProcess.stdout) replayChunks.push(chunk);
  assert.deepEqual(await replayClosed, [0, null]);
  const comparison = JSON.parse(Buffer.concat(replayChunks).toString());
  assert.equal(comparison.original.index, 3);
  assert.equal(comparison.replay.index, 4);
  assert.equal(recordedAuth, "cli-replay-key");

  const host = Object.values(networkInterfaces()).flatMap((addresses) => addresses ?? [])
    .find((address) => address.family === "IPv4" && !address.internal)?.address;
  assert.ok(host, "wrapped upstream fixture needs a non-loopback address");
  let customRequests = 0;
  const custom = await mock((req, res) => {
    customRequests++;
    recordedAuth = req.headers["x-api-key"]?.toString();
    assert.equal(req.url, "/gateway/v1/messages");
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sse(anthropicEvents(200, 0, 6_000)));
  }, host);
  t.after(custom.close);
  // The stand-in agent is a POSIX script on a colon-separated PATH, and the file modes checked
  // below do not exist on Windows.
  if (process.platform !== "win32") {
  const stub = join(dir, "claude");
  writeFileSync(stub, `#!/usr/bin/env node
    if (process.argv.includes("empty")) process.exit(7);
    const assert = require("node:assert/strict");
    const { gzipSync } = require("node:zlib");
    assert.equal(process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
      process.argv.includes("otel") ? "https://collector.example" : new URL(process.env.ANTHROPIC_BASE_URL).origin);
    assert.equal(process.env.OTEL_EXPORTER_OTLP_PROTOCOL, process.argv.includes("otel") ? "grpc" : "http/json");
    fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {
      method: "POST", headers: {"content-type":"application/json", "content-encoding":"gzip", "x-api-key":process.env.ANTHROPIC_API_KEY},
      body: gzipSync(${JSON.stringify(JSON.stringify(body))})
    }).then(async response => { assert.equal(response.status, 200); await response.text(); }).then(() => fetch(process.env.VREL_URL, {
      method: "POST", headers: {"content-type":"application/json"},
      body: ${JSON.stringify(JSON.stringify({ ...event, service: "wrapped-mcp", toolNames: ["status"] }))}
    })).then(response => {
      if (!response.ok) process.exit(1);
      const signal = process.argv.find(arg => arg === "SIGINT" || arg === "SIGTERM");
      if (signal) {
        setTimeout(() => process.exit(1), 2000);
        process.kill(process.ppid, signal);
      } else {
        process.exitCode = 7;
      }
    }).catch(error => {
      console.error(error); process.exitCode = 1;
    });
  `, { mode: 0o700 });
  const sessions = join(dir, ".vrel", "sessions");
  const env = { ...process.env, HOME: dir, PATH: `${dir}:${process.env.PATH}`,
    ANTHROPIC_API_KEY: "wrapped-fixture-key", ANTHROPIC_BASE_URL: `${custom.url}/gateway`,
    VREL_EXPORT: undefined, VREL_UPSTREAM_ANTHROPIC: anthropic.url, VREL_URL: undefined,
    OTEL_EXPORTER_OTLP_ENDPOINT: undefined, OTEL_EXPORTER_OTLP_PROTOCOL: undefined };
  async function runClaude(args: string[], overrides: NodeJS.ProcessEnv = {}, exitCode = 7) {
    const wrappedAgent = spawn(cli, [...cliArgs, "claude", ...args], {
      env: { ...env, ...overrides }, stdio: ["ignore", "ignore", "pipe"],
    });
    const closed = once(wrappedAgent, "close");
    let stderr = "";
    for await (const chunk of wrappedAgent.stderr) stderr += chunk.toString();
    assert.deepEqual(await closed, [exitCode, null], stderr);
    return stderr;
  }
  assert.match(await runClaude(["empty"]), /no turns captured/);
  assert.ok(!readdirSync(dir).includes(".vrel"));
  const output = await runClaude([]);
  const files = readdirSync(sessions);
  assert.equal(files.length, 1);
  assert.match(files[0]!, /^claude-\d{8}T\d{9}Z\.vrel\.json$/);
  const autoSave = join(sessions, files[0]!);
  assert.ok(output.includes(`saved 1 turn(s) to ${autoSave}  (open with: vrel open ${autoSave})`));
  assert.equal(statSync(sessions).mode & 0o777, 0o700);
  assert.equal(statSync(autoSave).mode & 0o777, 0o600);
  const saved = loadBundle(autoSave);
  assert.equal(saved.sessionName, "claude");
  assert.equal(saved.turns.length, 1);
  assert.equal(saved.turns[0]?.spans[1]?.service, "wrapped-mcp");
  assert.equal(saved.turns[0]?.context.outputTokens, 64);
  assert.equal(saved.turns[0]?.rawRequestJson, JSON.stringify(body));
  assert.equal(recordedAuth, "wrapped-fixture-key");
  assert.equal(customRequests, 1);

  const explicit = join(dir, "otel.vrel.json");
  await runClaude(["otel"], { VREL_EXPORT: explicit,
    OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example", OTEL_EXPORTER_OTLP_PROTOCOL: "grpc" });
  assert.equal(loadBundle(explicit).turns.length, 1);
  assert.match(await runClaude([], { VREL_EXPORT: occupied }), /could not save session/);
  assert.equal(customRequests, 3);

  for (const [signal, exitCode] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    const signaled = join(dir, `${signal}.vrel.json`);
    await runClaude([signal], { VREL_EXPORT: signaled }, exitCode);
    assert.equal(loadBundle(signaled).turns.length, 1);
  }
  assert.equal(customRequests, 5);

  // Localhost gateway (e.g. LiteLLM / Ollama) is preserved, while malformed URLs fall back cleanly.
  const localGw = join(dir, "local-gw.vrel.json");
  const prevAnthropic = anthropicPaths.length;
  await runClaude([], { VREL_EXPORT: localGw, ANTHROPIC_BASE_URL: anthropic.url });
  assert.equal(anthropicPaths.length, prevAnthropic + 1);
  assert.equal(loadBundle(localGw).turns[0]?.statusCode, 200);

  const fallback = join(dir, "malformed.vrel.json");
  const previousRequests = anthropicPaths.length;
  await runClaude([], { VREL_EXPORT: fallback, ANTHROPIC_BASE_URL: "not-a-valid-url" });
  assert.equal(anthropicPaths.length, previousRequests + 1);
  assert.equal(loadBundle(fallback).turns[0]?.statusCode, 200);

  }

  const help = spawnSync(cli, [...cliArgs, "--help"], { encoding: "utf8", timeout: 30_000 });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /vrel claude[\s\S]+vrel codex/);
  assert.doesNotMatch(help.stdout, /—/);

});

test("SSE framing spans chunks and handles multiline data; Chat Completions usage may arrive after choices", () => {
  const parser = createResponseParser(true);
  const raw = ':keepalive\r\nevent: message\r\ndata: {"choices":\r\ndata: [{"delta":{"content":"Hi","tool_calls":[{"index":0,"function":{"name":"lookup","arguments":"{"}}]}}]}\r\n\r\n' +
    sse([{ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "}" } }] } }] },
      { choices: [], usage: { prompt_tokens: 256, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 128 } } }]);
  for (const ch of raw) parser.push(ch);
  const response = parser.finish();
  assert.equal(response.text, "Hi");
  assert.equal(response.messages[1]?.toolArgs, "{}");
  assert.equal(response.usage.cachedTokens, 128);
  assert.equal(response.usage.uncachedInputTokens, 128);
  assert.equal(response.usage.outputTokens, 8);
});

test("non-streaming Anthropic and Chat Completions retain text, reasoning and tool arguments", () => {
  const anthropic = createResponseParser(false);
  anthropic.push(JSON.stringify({ type: "message", content: [
    { type: "thinking", thinking: "Think" }, { type: "text", text: "Answer" },
    { type: "tool_use", name: "look", input: { id: 1 } },
  ], usage: { input_tokens: 5, cache_creation_input_tokens: 10, cache_read_input_tokens: 11, output_tokens: 2 } }));
  const a = anthropic.finish();
  assert.equal(a.text, "Answer");
  assert.equal(a.thinking, "Think");
  assert.equal(a.usage.uncachedInputTokens, 15);
  assert.equal(a.messages[1]?.toolArgs, '{"id":1}');

  const chat = createResponseParser(false);
  chat.push(JSON.stringify({ choices: [{ message: { content: "Text", tool_calls: [{ function: { name: "lookup", arguments: "{}" } }] } }],
    usage: { prompt_tokens: 200, completion_tokens: 22, prompt_tokens_details: { cached_tokens: 100 } },
  }));
  const c = chat.finish();
  assert.equal(c.text, "Text");
  assert.equal(c.messages[1]?.toolName, "lookup");
  assert.equal(c.usage.uncachedInputTokens, 100);
});


test("JSONL observer flushes a UTF-8 fragment and reports only complete line bytes before EOF", () => {
  const lines: string[] = [];
  const observer = createLineObserver((line, bytes) => lines.push(`${bytes}:${line}`));
  const bytes = Buffer.from("🌍\r\n");
  observer.push(bytes.subarray(0, 2));
  observer.push(bytes.subarray(2));
  observer.push(Buffer.from([0xe2]));
  assert.deepEqual(lines, ["6:🌍\r"]);
  observer.finish();
  assert.deepEqual(lines, ["6:🌍\r", "3:�"]);
});

test("proxy preserves gzip, deflate and binary bytes while inspecting supported encodings", async (t) => {
  const store: VrelStore = {
    mode: "live", sessionName: "bytes", proxyPort: 0, turns: [], logs: [], latencySamplesMs: [], p95SamplesMs: [],
  };
  const received: { body: Buffer; encoding: string | undefined; path: string | undefined; auth: string | undefined }[] = [];
  const upstream = await mock((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.push({ body: Buffer.concat(chunks), encoding: req.headers["content-encoding"], path: req.url,
        auth: req.headers.authorization });
      res.writeHead(200, { "content-type": "application/json", "set-cookie": "hidden=1" });
      res.end('{"model":"gpt-5","usage":{"input_tokens":1,"output_tokens":2}}');
    });
  });
  t.after(upstream.close);
  const proxy = await startVrelProxy({ port: 0, store, upstreamOpenAI: upstream.url + "/gateway/v1?api-version=test" });
  t.after(proxy.close);
  const base = `http://127.0.0.1:${proxy.port}`;
  const payload = Buffer.from('{"model":"gpt-5","input":"Inspect 🌍"}');
  const secretHeaders = {
    "chatgpt-account-id": "account-id", "openai-organization": "org-id", "x-goog-api-key": "other-key",
    cookie: "client=secret", authorization: "Bearer up-token", "proxy-authorization": "Basic local-token",
  };
  for (const [encoding, body] of [["gzip", gzipSync(payload)], ["deflate", deflateSync(payload)]] as const) {
    const reply = await fetch(`${base}/openai/v1/responses?stream=false`, {
      method: "POST", headers: { ...secretHeaders, "content-type": "application/json", "content-encoding": encoding }, body,
    });
    assert.equal(reply.status, 200);
    await reply.text();
    assert.deepEqual(received.at(-1), {
      body, encoding, path: "/gateway/v1/responses?api-version=test&stream=false", auth: "Bearer up-token",
    });
    const turn = store.turns.at(-1)!;
    assert.equal(turn.rawRequestJson, payload.toString());
    assert.equal(turn.messages[0]?.content, "Inspect 🌍");
    for (const key of Object.keys(secretHeaders).filter((header) => header !== "proxy-authorization")) {
      assert.equal(turn.requestHeaders.find((header) => header.key === key)?.value, "[redacted]", key);
    }
    assert.equal(turn.responseHeaders.find((header) => header.key === "set-cookie")?.value, "[redacted]");
    assert.ok(!JSON.stringify(turn).includes("Basic local-token"));
  }

  const binary = Buffer.from([0xff, 0, 13, 0x80, 0]);
  const binaryReply = await fetch(`${base}/openai/v1/responses`, {
    method: "POST", headers: { "content-encoding": "gzip" }, body: binary,
  });
  assert.equal(binaryReply.status, 200);
  await binaryReply.text();
  assert.deepEqual(received.at(-1)?.body, binary);
  assert.equal(store.turns.at(-1)?.rawRequestJson, "");

  const unknown = await fetch(`${base}/v1/responses`, {
    method: "POST", headers: { "content-encoding": "br" }, body: payload,
  });
  assert.equal(unknown.status, 200);
  await unknown.text();
  assert.deepEqual(received.at(-1)?.body, payload);
  assert.equal(store.turns.at(-1)?.rawRequestJson, "");

  const overLimit = await fetch(`${base}/v1/responses`, { method: "POST", body: Buffer.alloc(32 * 1024 * 1024 + 1) });
  assert.equal(overLimit.status, 413);
  await overLimit.text();
  assert.equal(received.length, 4);
  assert.equal(store.turns.length, 4);
});

test("interleaved Haiku and sibling Opus calls keep the main Opus cache baseline", async (t) => {
  const store: VrelStore = {
    mode: "live", sessionName: "threads", proxyPort: 0, turns: [], logs: [], latencySamplesMs: [], p95SamplesMs: [],
  };
  const upstream = await mock(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { model, system, cache } = JSON.parse(Buffer.concat(chunks).toString());
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "message", model, usage: {
      input_tokens: 200, cache_read_input_tokens: cache, cache_creation_input_tokens: system === "Main" ? 0 : 9000,
    } }));
  });
  t.after(upstream.close);
  const proxy = await startVrelProxy({ port: 0, store, upstreamAnthropic: upstream.url });
  t.after(proxy.close);
  const base = `http://127.0.0.1:${proxy.port}/v1/messages`;
  for (const [model, system, question, cache] of [
    ["claude-opus-4-6", "Main", "Build it", 6000],
    ["claude-haiku-4-5", "Title", "Summarize", 0],
    ["claude-opus-4-6", "Sibling", "Inspect this", 0],
    ["claude-opus-4-6", "Main", "Build it", 6000],
    ["claude-sonnet-4-6", "Main", "Build it", 0],
    ["claude-haiku-4-5", "Main", "Build it", 0],
  ] as const) {
    const response = await post(base, { model, system, messages: [{ role: "user", content: question }], cache });
    assert.equal(response.status, 200);
    await response.text();
  }
  const [main, haiku, sibling, repeat, switched, nextSwitch] = store.turns;
  assert.equal(haiku?.autopsy?.status, "cold");
  assert.equal(sibling?.autopsy?.status, "cold");
  assert.equal(repeat?.autopsy?.status, "hit");
  assert.equal(repeat?.autopsy?.baselineTurnId, main?.id);
  assert.equal(repeat?.autopsy?.baselineTurnIndex, 1);
  assert.match(switched?.autopsy?.rootCause ?? "", /Model changed/);
  assert.equal(switched?.autopsy?.baselineTurnId, repeat?.id);
  assert.equal(nextSwitch?.autopsy?.baselineTurnId, switched?.id);
});

test("proxy measures the cache lifetime only along the baseline's own conversation", async (t) => {
  const store: VrelStore = {
    mode: "live", sessionName: "ttl", proxyPort: 0, turns: [], logs: [], latencySamplesMs: [], p95SamplesMs: [],
  };
  const upstream = await mock(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { model, usage } = JSON.parse(Buffer.concat(chunks).toString());
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "message", model, usage: { input_tokens: 200, ...usage } }));
  });
  t.after(upstream.close);
  const proxy = await startVrelProxy({ port: 0, store, upstreamAnthropic: upstream.url });
  t.after(proxy.close);
  const base = `http://127.0.0.1:${proxy.port}/v1/messages`;
  const send = async (system: string, question: string, usage: object) => {
    const response = await post(base, { model: "claude-opus-4-6", system, messages: [{ role: "user", content: question }], usage });
    assert.equal(response.status, 200);
    await response.text();
  };
  const writes = (read: number, write: number, ttl: "1h" | "5m") => ({
    cache_read_input_tokens: read, cache_creation_input_tokens: write,
    cache_creation: { ephemeral_1h_input_tokens: ttl === "1h" ? write : 0, ephemeral_5m_input_tokens: ttl === "5m" ? write : 0 },
  });
  await send("Main", "Build it", writes(0, 9000, "1h"));
  // A subagent on the same model writes its own 5m cache between the main thread's turns.
  await send("Subagent", "Explore the repo", writes(0, 5000, "5m"));
  await send("Main", "Build it", writes(9000, 0, "1h"));
  // Ten minutes pass: well inside the main thread's 1h cache, past the subagent's 5m one.
  for (const turn of store.turns) turn.startedAtMs = (turn.startedAtMs ?? 0) - 10 * 60_000;
  await send("Main", "Build it", writes(0, 9200, "1h"));
  const [main, subagent, , drop] = store.turns;
  assert.equal(subagent?.spans[0]?.attributes.find((a) => a.key === "usage.cache_write_5m_tokens")?.value, "5000");
  assert.equal(main?.spans[0]?.attributes.find((a) => a.key === "usage.cache_write_1h_tokens")?.value, "9000");
  assert.equal(drop?.autopsy?.status, "bust");
  assert.ok(!["ttl", "ttl5m", "idle"].includes(drop?.autopsy?.cause ?? ""), drop?.autopsy?.rootCause);
  assert.match(drop?.autopsy?.rootCause ?? "", /within its 1h cache TTL/);
});

test("telemetry joins active and recent turns and gets a standalone turn outside that window", async (t) => {
  const store: VrelStore = {
    mode: "live", sessionName: "waterfall", proxyPort: 0, turns: [], logs: [], latencySamplesMs: [], p95SamplesMs: [],
  };
  let clock = 1_000;
  t.mock.method(Date, "now", () => clock);
  const waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const upstream = await mock(async (req, res) => {
    req.resume();
    waiting.resolve();
    await release.promise;
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"type":"message","model":"claude-opus-4-6","usage":{"input_tokens":2,"output_tokens":1}}');
  });
  t.after(upstream.close);
  const proxy = await startVrelProxy({ port: 0, store, upstreamAnthropic: upstream.url });
  t.after(proxy.close);
  const base = `http://127.0.0.1:${proxy.port}`;
  const event = { method: "tools/call", name: "inspect", service: "mcp:test", durationMs: 80,
    requestBytes: 1, responseBytes: 1, status: "ok" };
  const trace = { resourceSpans: [{ scopeSpans: [{ spans: [
    { spanId: "ext", name: "upstream work", startTimeUnixNano: "5000000000", endTimeUnixNano: "5075500000" },
  ] }] }] };
  try {
    const llmRequest = post(`${base}/v1/messages`, { messages: [{ role: "user", content: "Inspect" }] });
    await waiting.promise;
    const llm = store.turns[0]!;
    assert.equal(llm.startedAtMs, 1_000);
    assert.equal(llm.spans[0]?.status, "streaming");
    clock = 20_000;
    const mcp = await post(`${base}/v1/mcp-event`, event);
    assert.equal(mcp.status, 200);
    await mcp.text();
    assert.equal(store.turns.length, 1);
    assert.equal(llm.spans[1]?.parentId, llm.spans[0]?.id);
    assert.equal(llm.spans[1]?.startMs, 18_920);
    assert.equal(llm.durationMs, 19_000);
    assert.equal(store.latencySamplesMs.length, 0);
    assert.equal(store.p95SamplesMs.length, 0);

    const priorSamples = Array.from({ length: 200 }, (_, i) => i + 1);
    store.latencySamplesMs.push(...priorSamples);
    store.p95SamplesMs.push(...priorSamples);
    const expectedSamples = [...priorSamples.slice(1), 19_000];
    release.resolve();
    await (await llmRequest).text();
    clock = 20_500;
    assert.deepEqual(await (await post(`${base}/v1/traces`, trace)).json(), { partialSuccess: {}, ingested: 1 });
    assert.equal(store.turns.length, 1);
    assert.equal(llm.spans[2]?.startMs, 19_500);
    assert.equal(llm.spans[2]?.durationMs, 76);
    assert.equal(llm.spans[2]?.parentId, llm.spans[0]?.id);
    assert.equal(llm.durationMs, 19_576);
    assert.ok(store.logs.some((log) => log.turnId === llm.id && log.message === "OTLP span upstream work"));
    assert.deepEqual(store.latencySamplesMs, expectedSamples);
    assert.deepEqual(store.p95SamplesMs, expectedSamples);

    clock = 35_001;
    await (await post(`${base}/v1/traces`, trace)).text();
    await (await post(`${base}/v1/mcp-event`, event)).text();
    assert.deepEqual(store.turns.map((turn) => turn.provider), ["anthropic", "otel", "mcp"]);
    assert.equal(store.turns[1]?.spans[0]?.startMs, 0);
    assert.equal(store.turns[1]?.spans[0]?.parentId, undefined);
    assert.deepEqual(store.latencySamplesMs, expectedSamples);
    assert.deepEqual(store.p95SamplesMs, expectedSamples);
    await (await post(`${base}/v1/messages`, { messages: [{ role: "user", content: "Fast" }] })).text();
    assert.equal(store.turns.at(-1)?.durationMs, 0);
    assert.deepEqual(store.latencySamplesMs, expectedSamples);
    assert.deepEqual(store.p95SamplesMs, expectedSamples);
  } finally {
    release.resolve();
  }
});

test("local routes reject browser origins, requests for metadata do not become turns, and storage stays bounded", async (t) => {
  const store: VrelStore = {
    mode: "live", sessionName: "routes", proxyPort: 0, turns: [], logs: [], latencySamplesMs: [], p95SamplesMs: [],
  };
  const routes: string[] = [];
  const upstream = await mock(async (req, res) => {
    req.resume();
    routes.push(req.url ?? "");
    res.end('{"input_tokens":42}');
  });
  t.after(upstream.close);
  const proxy = await startVrelProxy({
    port: 0, store, upstreamAnthropic: upstream.url, upstreamOpenAI: upstream.url,
    upstreamGemini: upstream.url + "/gemini",
  });
  t.after(proxy.close);
  const base = `http://127.0.0.1:${proxy.port}`;
  const event = { method: "tools/call", service: "mcp:bounded", durationMs: 0, requestBytes: 1, responseBytes: 1, status: "ok" };
  const denied = await post(`${base}/v1/mcp-event`, event, { origin: "https://example.com" });
  assert.equal(denied.status, 403);
  await denied.text();
  const deniedProvider = await post(`${base}/v1/messages`, {}, { origin: "null" });
  assert.equal(deniedProvider.status, 403);
  await deniedProvider.text();
  const count = await post(`${base}/anthropic/v1/messages/count_tokens`, { model: "claude-opus-4-6" });
  assert.deepEqual(await count.json(), { input_tokens: 42 });
  const models = await fetch(`${base}/v1/models/gpt-test`);
  assert.deepEqual(await models.json(), { input_tokens: 42 });
  const gemini = await fetch(`${base}/v1beta/models/gemini-test`);
  assert.deepEqual(await gemini.json(), { input_tokens: 42 });
  assert.deepEqual(routes, ["/v1/messages/count_tokens", "/v1/models/gpt-test", "/gemini/v1beta/models/gemini-test"]);
  assert.equal(store.turns.length, 0);

  for (let i = 0; i < 202; i++) {
    const response = await post(`${base}/v1/mcp-event`, { ...event, name: String(i) });
    assert.equal(response.status, 200);
    await response.text();
  }
  assert.equal(store.turns.length, 200);
  assert.equal(store.turns[0]?.id, "turn-3");
  assert.equal(store.turns.at(-1)?.id, "turn-202");
  assert.equal(store.latencySamplesMs.length, 0);
  assert.equal(store.p95SamplesMs.length, 0);

  const logs = await post(`${base}/v1/logs`, { resourceLogs: [{ scopeLogs: [{ logRecords: [
    { severityText: "WARN", body: { stringValue: "warning" } },
    { severityNumber: 20, body: { stringValue: "error" } },
    { severityText: "FATAL", body: { stringValue: "fatal" } },
    { severityText: "DEBUG", body: { stringValue: "debug" } },
    { severityNumber: 9, body: { stringValue: "info" } },
  ] }] }] });
  assert.equal(logs.status, 200);
  await logs.text();
  assert.deepEqual(store.logs.slice(-5).map(({ level, message }) => [level, message]),
    [["WARN", "warning"], ["ERR", "error"], ["ERR", "fatal"], ["DBG", "debug"], ["INFO", "info"]]);
});

test("bundle export redacts known key formats throughout the file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vrel-redaction-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "redacted.vrel.json");
  const keys = ["sk-ant-", "sk-proj-", "sk-", "ghp_", "AIza"].map((prefix) => prefix + "a".repeat(24));
  keys.push("AKIA" + "A".repeat(16));
  const store: VrelStore = {
    mode: "live", sessionName: keys.join(" "), proxyPort: 0, turns: [], logs: [], latencySamplesMs: [], p95SamplesMs: [],
  };
  exportBundle(store, file);
  const saved = readFileSync(file, "utf8");
  for (const key of keys) assert.ok(!saved.includes(key));
  assert.equal(loadBundle(file).sessionName, keys.map(() => "[redacted]").join(" "));
  assert.equal(store.sessionName, keys.join(" "));
});

test("proxy sizes the system prompt and tools with the ratio table, scaled to the measured prompt total", async (t) => {
  const store: VrelStore = {
    mode: "live", sessionName: "sizes", proxyPort: 0, turns: [], logs: [], latencySamplesMs: [], p95SamplesMs: [],
  };
  const upstream = await mock(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { total } = JSON.parse(Buffer.concat(chunks).toString());
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "message", model: "claude-opus-5-5", usage: { input_tokens: total, output_tokens: 1 } }));
  });
  t.after(upstream.close);
  const proxy = await startVrelProxy({ port: 0, store, upstreamAnthropic: upstream.url });
  t.after(proxy.close);
  const system = "s".repeat(26_600);
  const tools = [{ name: "mcp__tracker__get", description: "d".repeat(5_000), input_schema: { type: "object" } }];
  for (const total of [11_000, 100]) {
    const response = await post(`http://127.0.0.1:${proxy.port}/v1/messages`, { model: "claude-opus-5-5", system, tools, total, messages: [{ role: "user", content: "hi" }] });
    await response.text();
  }
  const [scaled, implausible] = store.turns;
  // 26,600 characters are 10,000 tokens at 2.66; bytes/4 said 6,650. Scaled by 11,000 / ~11,900 of raw size.
  assert.ok(scaled!.context.systemTokens > 9_000 && scaled!.context.systemTokens < 10_000, String(scaled!.context.systemTokens));
  const toolTokens = scaled!.toolSchemas[0]!.tokens;
  assert.equal(scaled!.context.mcpTokens, toolTokens);
  assert.ok(scaled!.context.systemTokens + toolTokens <= 11_000);
  // A total far from the text (another tokenizer, or usage that is not the prompt) leaves the raw sizes.
  assert.equal(implausible!.context.systemTokens, 10_000);
});

test("deferred tools (defer_loading) are not in the prompt: no schema, no tokens, and loading more of them is not a tool change", async (t) => {
  const store: VrelStore = {
    mode: "live", sessionName: "deferred", proxyPort: 0, turns: [], logs: [], latencySamplesMs: [], p95SamplesMs: [],
  };
  let requests = 0;
  const upstream = await mock(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    requests += 1;
    // The first request writes the prefix; the second reads all of it back.
    const usage = requests === 1
      ? { input_tokens: 10, cache_creation_input_tokens: 4_000, cache_read_input_tokens: 0, output_tokens: 1 }
      : { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 4_000, output_tokens: 1 };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "message", model: "claude-opus-5-5", usage }));
  });
  t.after(upstream.close);
  const proxy = await startVrelProxy({ port: 0, store, upstreamAnthropic: upstream.url });
  t.after(proxy.close);
  const bash = { name: "Bash", description: "b".repeat(2_000), input_schema: { type: "object" } };
  const toolSearch = { name: "ToolSearch", description: "t".repeat(800), input_schema: { type: "object" } };
  const loaded = { name: "mcp__tracker__list", description: "l".repeat(1_200), input_schema: { type: "object" } };
  const deferred = (name: string) => ({ name, description: "d".repeat(5_000), input_schema: { type: "object" }, defer_loading: true });
  const toolLists = [
    [bash, deferred("mcp__tracker__get"), toolSearch, loaded],
    // More deferred tools, in another order: none of them is in the prompt, so the cached prefix is the same.
    [bash, deferred("mcp__github__search"), deferred("mcp__tracker__get"), toolSearch, loaded],
  ];
  for (const tools of toolLists) {
    const response = await post(`http://127.0.0.1:${proxy.port}/v1/messages`, { model: "claude-opus-5-5", system: "System", tools, messages: [{ role: "user", content: "hi" }] });
    await response.text();
  }
  const [first, second] = store.turns;
  assert.ok(first && second);
  assert.deepEqual(first.toolSchemas.map((tool) => [tool.name, tool.source]), [["Bash", "tool"], ["ToolSearch", "tool"], ["mcp__tracker__list", "mcp:tracker"]]);
  const loadedTokens = first.toolSchemas.find((tool) => tool.name === "mcp__tracker__list")!.tokens;
  assert.ok(loadedTokens > 0);
  assert.equal(first.context.mcpTokens, loadedTokens, "a deferred MCP tool adds no tokens");
  assert.equal(first.context.toolsTokens, first.toolSchemas.filter((tool) => tool.source === "tool").reduce((a, tool) => a + tool.tokens, 0));
  assert.deepEqual(second.toolSchemas, first.toolSchemas);
  assert.equal(second.autopsy?.status, "hit");
  assert.equal(second.autopsy?.cause, undefined);
});

test("a capture past its 200-request limit says how many it dropped, in the bundle and in inspect; metadata.user_id is redacted", async (t) => {
  const store: VrelStore = {
    mode: "live", sessionName: "long", proxyPort: 0, turns: [], logs: [], latencySamplesMs: [], p95SamplesMs: [],
  };
  const upstream = await mock(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "message", model: "claude-opus-4-6", usage: { input_tokens: 10, output_tokens: 1 } }));
  });
  t.after(upstream.close);
  const proxy = await startVrelProxy({ port: 0, store, upstreamAnthropic: upstream.url });
  t.after(proxy.close);
  for (let i = 0; i < 203; i++) {
    const response = await post(`http://127.0.0.1:${proxy.port}/v1/messages`, {
      model: "claude-opus-4-6", metadata: { user_id: "user_ACCOUNTHASH_session" }, messages: [{ role: "user", content: `q${i}` }],
    });
    await response.text();
  }
  assert.equal(store.turns.length, 200);
  assert.equal(store.droppedTurns, 3);
  const dir = mkdtempSync(join(tmpdir(), "vrel-dropped-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "long.vrel.json");
  exportBundle(store, file);
  const text = readFileSync(file, "utf8");
  assert.equal(text.includes("ACCOUNTHASH"), false, "metadata.user_id is redacted on export");
  assert.match(text, /\\"user_id\\":\s*\\"\[redacted\]\\"/);
  assert.equal(loadBundle(file).droppedTurns, 3);
  const inspect = spawnSync(process.execPath, [join(import.meta.dirname, "..", "src", "cli.ts"), "inspect", file, "--no-turns"], {
    encoding: "utf8", env: { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", GEMINI_HOME: "", GEMINI_CLI_HOME: "" },
  });
  assert.equal(inspect.status, 0, inspect.stderr);
  assert.equal(JSON.parse(inspect.stdout).session.droppedTurns, 3);
});
