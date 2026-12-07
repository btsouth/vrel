import type { BillableTokens } from "./pricing.ts";
import type { WireMessage } from "./types.ts";

export function object(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

export function array(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

export function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function parseJson(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch {
    return undefined;
  }
}

export function wireText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value) ?? "";
}

export interface TokenUsage extends BillableTokens {
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
  /** 5-minute cache writes, when the provider reported the per-TTL breakdown. */
  cacheWrite5mTokens?: number;
  thinkingTokens: number;
  reported: boolean;
}

interface OutputPart {
  text: string;
  thinking: string;
  toolName: string;
  toolArgs: string;
}

export interface ReconstructedResponse {
  model: string;
  text: string;
  thinking: string;
  messages: WireMessage[];
  usage: TokenUsage;
  failed: boolean;
}

export function createResponseParser(eventStream: boolean) {
  let buffer = "";
  let eventName = "";
  const data: string[] = [];
  let parts = new Map<number, OutputPart>();
  let model = "";
  let failed = false;
  let input = 0;
  let cached = 0;
  let writes = 0;
  let hourWrites = 0;
  let fiveMinuteWrites: number | undefined;
  let thinking = 0;
  let output = 0;
  let reported = false;
  let inputExcludesCache = false;
  let geminiPartIndex = 0;
  let geminiToolInput = 0;
  let geminiCandidateOutput = 0;

  function part(index: number): OutputPart {
    const existing = parts.get(index);
    if (existing) return existing;
    const created: OutputPart = { text: "", thinking: "", toolName: "", toolArgs: "" };
    parts.set(index, created);
    return created;
  }

  function usage(value: unknown, format: string): void {
    const u = object(value);
    if (format === "gemini") {
      const prompt = count(u.promptTokenCount);
      const candidates = count(u.candidatesTokenCount);
      const thoughts = count(u.thoughtsTokenCount);
      if (prompt !== undefined || candidates !== undefined || thoughts !== undefined) reported = true;
      input = prompt ?? input;
      cached = count(u.cachedContentTokenCount) ?? cached;
      thinking = thoughts ?? thinking;
      geminiCandidateOutput = candidates ?? geminiCandidateOutput;
      geminiToolInput = count(u.toolUsePromptTokenCount) ?? geminiToolInput;
      output = geminiCandidateOutput + thinking;
      return;
    }

    const inputCount = count(u.input_tokens) ?? count(u.prompt_tokens);
    const outputCount = count(u.output_tokens) ?? count(u.completion_tokens);
    if (inputCount !== undefined || outputCount !== undefined) reported = true;
    input = inputCount ?? input;
    output = outputCount ?? output;
    if (format === "anthropic") {
      inputExcludesCache = true;
      cached = count(u.cache_read_input_tokens) ?? cached;
      writes = count(u.cache_creation_input_tokens) ?? writes;
      hourWrites = count(object(u.cache_creation).ephemeral_1h_input_tokens) ?? hourWrites;
      fiveMinuteWrites = count(object(u.cache_creation).ephemeral_5m_input_tokens) ?? fiveMinuteWrites;
    } else {
      const details = object(u.input_tokens_details ?? u.prompt_tokens_details);
      const outputDetails = object(u.output_tokens_details ?? u.completion_tokens_details);
      cached = count(details.cached_tokens) ?? count(u.cached_tokens) ?? cached;
      writes = count(details.cache_write_tokens) ?? writes;
      thinking = count(outputDetails.reasoning_tokens) ?? thinking;
    }
  }

  function block(index: number, value: unknown): void {
    const item = object(value);
    const p = part(index);
    p.text = string(item.text);
    p.thinking = string(item.thinking);
    if (item.type === "tool_use" || item.type === "server_tool_use" ||
        item.type === "function_call" || item.type === "custom_tool_call") {
      p.toolName = string(item.name);
      p.toolArgs = wireText(item.arguments ?? item.input);
    }
    if (item.type === "message") {
      p.text = array(item.content).map((v) => string(object(v).text ?? object(v).refusal)).join("");
    }
    if (item.type === "reasoning") {
      p.thinking = array(item.summary ?? item.content).map((v) => string(object(v).text)).join("");
    }
  }

  function response(value: unknown): void {
    const item = object(value);
    model = string(item.model) || model;
    usage(item.usage, "openai");
    if (item.status === "failed" || item.status === "incomplete") failed = true;
    // The final snapshot is authoritative and includes output items without deltas.
    if (array(item.output).length > 0) {
      const previous = parts;
      parts = new Map<number, OutputPart>();
      array(item.output).forEach((v, index) => {
        block(index, v);
        const prior = previous.get(index);
        if (prior) {
          const current = part(index);
          current.text ||= prior.text;
          current.thinking ||= prior.thinking;
          current.toolName ||= prior.toolName;
          current.toolArgs ||= prior.toolArgs;
        }
      });
    }
  }

  function consume(value: unknown, event: string): void {
    const item = object(value);
    const type = string(item.type) || (event === "message" ? "" : event);
    const index = count(item.index) ?? count(item.output_index) ?? 0;
    model = string(item.modelVersion ?? item.model) || model;
    if (type === "error" || type === "response.failed" || item.error !== undefined) failed = true;
    switch (type) {
      case "message_start":
      case "message": {
        const message = type === "message_start" ? object(item.message) : item;
        model = string(message.model) || model;
        usage(message.usage, "anthropic");
        array(message.content).forEach((v, i) => block(i, v));
        break;
      }
      case "message_delta":
        usage(item.usage, "anthropic");
        break;
      case "content_block_start":
        block(index, item.content_block);
        if (part(index).toolArgs === "{}") part(index).toolArgs = "";
        break;
      case "content_block_delta": {
        const delta = object(item.delta);
        const p = part(index);
        p.text += string(delta.text);
        p.thinking += string(delta.thinking);
        p.toolArgs += string(delta.partial_json);
        break;
      }
      case "response.output_item.added":
      case "response.output_item.done":
        if (type.endsWith("added") || object(item.item).type === "function_call" ||
            object(item.item).type === "custom_tool_call") block(index, item.item);
        break;
      case "response.output_text.delta":
      case "response.refusal.delta":
        part(index).text += string(item.delta);
        break;
      case "response.reasoning_text.delta":
      case "response.reasoning_summary_text.delta":
        part(index).thinking += string(item.delta);
        break;
      case "response.function_call_arguments.delta":
      case "response.custom_tool_call_input.delta":
        part(index).toolArgs += string(item.delta);
        break;
      case "response.completed":
      case "response.incomplete":
      case "response.failed":
        response(item.response);
        break;
      default:
        if (item.object === "response" || Array.isArray(item.output)) response(item);
        if (Array.isArray(item.choices)) {
          usage(item.usage, "openai");
          for (const choiceValue of array(item.choices)) {
            const choice = object(choiceValue);
            if ((count(choice.index) ?? 0) !== 0) continue;
            const message = object(choice.delta ?? choice.message);
            const p = part(0);
            p.text += string(message.content) || string(message.refusal);
            p.thinking += string(message.reasoning_content ?? message.reasoning);
            const calls = array(message.tool_calls);
            calls.forEach((callValue, i) => {
              const call = object(callValue);
              const fn = object(call.function);
              const tool = part((count(call.index) ?? i) + 1);
              tool.toolName += string(fn.name);
              tool.toolArgs += string(fn.arguments);
            });
          }
        }
        if (item.usageMetadata !== undefined) usage(item.usageMetadata, "gemini");
        for (const candidateValue of array(item.candidates)) {
          const candidate = object(candidateValue);
          if ((count(candidate.index) ?? 0) !== 0) continue;
          for (const partValue of array(object(candidate.content).parts)) {
            const content = object(partValue);
            const p = part(geminiPartIndex++);
            if (content.thought === true) p.thinking = string(content.text);
            else p.text = string(content.text);
            const call = object(content.functionCall);
            p.toolName = string(call.name);
            p.toolArgs = wireText(call.args);
          }
        }
    }
  }

  function dispatch(): void {
    if (data.length > 0) consume(parseJson(data.join("\n")), eventName);
    data.length = 0;
    eventName = "";
  }

  function line(text: string): void {
    if (text === "") dispatch();
    else if (text.startsWith("data:")) data.push(text.slice(5).replace(/^ /, ""));
    else if (text.startsWith("event:")) eventName = text.slice(6).replace(/^ /, "");
  }

  function push(chunk: string): void {
    buffer += chunk;
    if (!eventStream) return;
    let begin = 0;
    for (let i = 0; i < buffer.length; i++) {
      const ch = buffer[i];
      if (ch !== "\r" && ch !== "\n") continue;
      if (ch === "\r" && i === buffer.length - 1) break;
      line(buffer.slice(begin, i));
      if (ch === "\r" && buffer[i + 1] === "\n") i++;
      begin = i + 1;
    }
    buffer = buffer.slice(begin);
  }

  function finish(): ReconstructedResponse {
    if (eventStream) {
      if (buffer.length > 0) line(buffer.replace(/\r$/, ""));
      dispatch();
    } else {
      const parsed = parseJson(buffer);
      if (Array.isArray(parsed)) array(parsed).forEach((v) => consume(v, ""));
      else consume(parsed, "");
    }
    const ordered = [...parts.entries()].sort((a, b) => a[0] - b[0]);
    const text = ordered.map(([, p]) => p.text).join("");
    const thoughtText = ordered.map(([, p]) => p.thinking).join("");
    const messages: WireMessage[] = [];
    if (text || thoughtText) {
      messages.push({ role: "assistant", label: "Assistant", content: text, thinking: thoughtText || undefined });
    }
    for (const [, p] of ordered) {
      if (p.toolName) {
        messages.push({ role: "tool", label: p.toolName, content: "", toolName: p.toolName, toolArgs: p.toolArgs || "{}" });
      }
    }
    return {
      model, text, thinking: thoughtText, messages, failed,
      usage: {
        reported,
        cachedTokens: cached,
        cacheWriteTokens: writes,
        cacheWrite1hTokens: hourWrites,
        ...(fiveMinuteWrites !== undefined ? { cacheWrite5mTokens: fiveMinuteWrites } : {}),
        uncachedInputTokens: inputExcludesCache ? input + writes : Math.max(0, input - cached) + geminiToolInput,
        outputTokens: output,
        thinkingTokens: thinking,
      },
    };
  }

  function hasOutput(): boolean {
    for (const p of parts.values()) {
      if (p.text || p.thinking || p.toolName) return true;
    }
    return false;
  }

  return { push, finish, hasOutput };
}
