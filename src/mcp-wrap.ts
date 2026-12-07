import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { array, object, parseJson, string } from "./sse-parser.ts";

export interface McpEvent {
  method: "tools/list" | "tools/call";
  service: string;
  name: string;
  durationMs: number;
  requestBytes: number;
  responseBytes: number;
  status: "ok" | "error";
  toolNames?: string[];
}

interface PendingRequest {
  method: McpEvent["method"];
  name: string;
  start: number;
  bytes: number;
  paginated: boolean;
}

const MAX_LINE = 8 * 1024 * 1024;

export function createLineObserver(observe: (line: string, bytes: number) => void) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let dropping = false;
  function read(chunk: string): void {
    let begin = 0;
    while (true) {
      const end = chunk.indexOf("\n", begin);
      if (end < 0) break;
      if (!dropping && buffer.length + end - begin <= MAX_LINE) {
        const line = buffer + chunk.slice(begin, end);
        observe(line, Buffer.byteLength(line) + 1);
      }
      dropping = false;
      buffer = "";
      begin = end + 1;
    }
    if (!dropping) {
      if (buffer.length + chunk.length - begin <= MAX_LINE) buffer += chunk.slice(begin);
      else {
        dropping = true;
        buffer = "";
      }
    }
  }
  return {
    push(chunk: Uint8Array | string): void {
      read(typeof chunk === "string" ? chunk : decoder.write(chunk));
    },
    finish(): void {
      read(decoder.end());
      if (buffer && !dropping) observe(buffer, Buffer.byteLength(buffer));
    },
  };
}

export async function runMcpWrapper(command: string, args: string[]): Promise<number> {
  const target = new URL(process.env.VREL_URL ?? "http://127.0.0.1:4319/v1/mcp-event");
  if (target.pathname === "/") target.pathname = "/v1/mcp-event";
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
  const toChild = child.stdin;
  const fromChild = child.stdout;
  if (!toChild || !fromChild) throw new Error("MCP server stdio pipes unavailable");
  const pending = new Map<string, PendingRequest>();
  const deliveries = new Set<Promise<void>>();

  const requests = createLineObserver((line, bytes) => {
    const message = object(parseJson(line));
    const id = message.id;
    const method = string(message.method);
    if ((typeof id !== "number" && typeof id !== "string") ||
        (method !== "tools/list" && method !== "tools/call")) return;
    if (pending.size >= 4096) return;
    const params = object(message.params);
    pending.set(JSON.stringify(id), {
      method, name: string(params.name), start: Date.now(), bytes, paginated: params.cursor !== undefined,
    });
  });

  const responses = createLineObserver((line, bytes) => {
    const message = object(parseJson(line));
    const id = message.id;
    if ((typeof id !== "number" && typeof id !== "string") ||
        (message.result === undefined && message.error === undefined)) return;
    const key = JSON.stringify(id);
    const request = pending.get(key);
    if (!request) return;
    pending.delete(key);
    const result = object(message.result);
    const failed = message.error !== undefined || result.isError === true;
    const completeList = !failed && request.method === "tools/list" && !request.paginated &&
      !result.nextCursor && Array.isArray(result.tools);
    const event: McpEvent = {
      method: request.method,
      service: process.env.VREL_MCP_NAME ?? command,
      name: request.name,
      durationMs: Math.max(0, Date.now() - request.start),
      requestBytes: request.bytes,
      responseBytes: bytes,
      status: failed ? "error" : "ok",
      toolNames: completeList ? array(result.tools).map((tool) => string(object(tool).name)).filter(Boolean) : undefined,
    };
    const delivery = fetch(target, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(1500),
    }).then(async (response) => { await response.body?.cancel(); }, () => {});
    deliveries.add(delivery);
    void delivery.then(() => deliveries.delete(delivery), () => deliveries.delete(delivery));
  });

  let childInputOpen = true;
  toChild.on("error", () => { childInputOpen = false; });
  toChild.on("drain", () => { if (childInputOpen) process.stdin.resume(); });
  process.stdin.on("data", (chunk: Uint8Array) => {
    if (!childInputOpen) return;
    requests.push(chunk);
    if (!toChild.write(chunk)) process.stdin.pause();
  });
  process.stdin.on("end", () => {
    requests.finish();
    if (childInputOpen) toChild.end();
  });
  fromChild.on("data", (chunk: Uint8Array) => responses.push(chunk));
  fromChild.on("end", () => responses.finish());
  fromChild.pipe(process.stdout, { end: false });

  const code = await new Promise<number>((resolve) => {
    child.on("error", (err) => console.error(`[vrel] ${err.message}`));
    child.once("close", (status, signal) => resolve(status ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1)));
  });
  childInputOpen = false;
  process.stdin.pause();
  await Promise.allSettled([...deliveries]);
  return code;
}
