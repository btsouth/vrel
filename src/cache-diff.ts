import { UNKNOWN_MODEL_NAME, estimateCacheBustWasteUsd } from "./pricing.ts";
import { array, object, parseJson, wireText } from "./sse-parser.ts";
import type { BustCause, CacheAutopsy, CacheDiffLine, ReportedCacheMiss, Turn } from "./types.ts";

/** Facts recorded next to a turn that can explain a cache drop. Each one comes straight from the transcript or wire. */
export interface AutopsyEvidence {
  /** TTL of the most recent cache write before this turn, read from the provider's usage breakdown. */
  cacheTtlMs?: number;
  /** The session is a Claude Code subagent (its own cache, 5m by default). */
  subagent?: boolean;
  /** vrel's heuristic idle floor after which an unrecorded provider cache plausibly expired (see providerRetentionFloorMs). */
  retentionFloorMs?: number;
  /** Context compaction recorded between the previous turn and this one: "auto", "manual" or "". */
  compactedBefore?: string;
  /** This turn is the compaction request itself. */
  compactionRequest?: boolean;
  /** Prefix parts the client reported as changed for this request (Claude Code `thinking_drop` attachment). */
  clientChanges?: string[];
  /** CLI version of the previous and current turn when they differ. */
  versionChange?: [string, string];
  /** Reasoning effort of the previous and current turn, set only when both are known and differ. */
  effortChange?: [string, string];
  /** The provider's own cache-miss reason for this request (Anthropic cache diagnostics), as the transcript recorded it. */
  reportedMiss?: ReportedCacheMiss;
  /**
   * Models took turns: the baseline is this model's own previous call, and these models (in the order they first ran)
   * ran in between.
   */
  otherModels?: string[];
  /** What started this request: a user prompt, or the agent itself (a tool result or task notification). */
  resumedBy?: "user" | "agent";
}

/** API-reported reasons that name a change the provider compared. The other two types say nothing was compared. */
const REPORTED_CAUSE: Record<string, { cause: BustCause; text: string } | undefined> = {
  model_changed: { cause: "modelSwitch", text: "Model changed" },
  system_changed: { cause: "systemPrompt", text: "System prompt changed" },
  tools_changed: { cause: "toolSchema", text: "Tool list changed" },
  messages_changed: { cause: "messageEdit", text: "Request message history changed" },
};

/** Placeholder the transcript loaders use when a turn's model is not recorded. */
export const UNKNOWN_MODEL = UNKNOWN_MODEL_NAME;

export function isKnownModel(model: string): boolean {
  return model.trim() !== "" && model !== UNKNOWN_MODEL;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

export function formatIdle(ms: number): string {
  if (ms < MINUTE_MS) return `${Math.max(0, Math.round(ms / 1000))}s`;
  const minutes = Math.floor(ms / MINUTE_MS);
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return minutes % 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes / 60}h`;
  return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
}

function attributeCount(turn: Turn, key: string): number {
  const value = turn.spans.find((span) => span.kind === "llm")?.attributes.find((attribute) => attribute.key === key)?.value;
  return Number(value) || 0;
}

/**
 * TTL of the cache entries a turn's prefix was last written with, from the most recent turn that wrote cache.
 * A turn that only read from cache says nothing about the TTL, so it is skipped. When one write used both TTLs,
 * the 5m part expires first and is what a later miss would hit. Undefined when no write carried a breakdown.
 */
export function measuredCacheTtlMs(turns: readonly Turn[]): number | undefined {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!;
    const writes = attributeCount(turn, "usage.cache_write_tokens");
    if (writes <= 0) continue;
    const hour = attributeCount(turn, "usage.cache_write_1h_tokens");
    // A 1h count proves the breakdown was reported, so any remaining writes used the 5m TTL.
    const fiveMinute = attributeCount(turn, "usage.cache_write_5m_tokens") || (hour > 0 ? writes - hour : 0);
    if (fiveMinute > 0) return 5 * MINUTE_MS;
    if (hour > 0) return HOUR_MS;
    return undefined;
  }
  return undefined;
}

/**
 * vrel's heuristic for the idle time after which a provider cache whose TTL the transcript does not record
 * has plausibly expired. It is not a lifetime any provider guarantees, so the resulting cause is "likely".
 * - Anthropic: 5m is the shortest documented cache TTL.
 * - OpenAI: GPT-5.6 and later keep prompt cache entries for 30m by default; older models keep in-memory
 *   entries for about 5 to 10 minutes. Source: https://developers.openai.com/api/docs/guides/prompt-caching
 * - Gemini: implicit caching is documented as best effort with no guaranteed window. The 5m floor is
 *   vrel's own conservative guess, not a Google figure.
 */
export function providerRetentionFloorMs(provider: Turn["provider"], model: string): number | undefined {
  if (provider === "anthropic" || provider === "gemini") return 5 * MINUTE_MS;
  if (provider !== "openai") return undefined;
  const m = /gpt-(\d+)(?:\.(\d+))?/i.exec(model);
  if (m) {
    const major = Number(m[1]);
    const minor = Number(m[2] ?? 0);
    if (major > 5 || (major === 5 && minor >= 6)) return 30 * MINUTE_MS;
  }
  return 5 * MINUTE_MS;
}

function ttlLabel(ttlMs: number, subagent: boolean): string {
  if (ttlMs >= HOUR_MS) return "1h cache";
  return subagent ? "5m subagent cache" : "5m cache";
}

function formatInt(value: number): string {
  const neg = value < 0;
  const digits = String(Math.round(Math.abs(value)));
  let out = "";
  for (let i = 0; i < digits.length; i++) {
    const posFromRight = digits.length - i;
    if (i > 0 && posFromRight % 3 === 0) out += ",";
    out += digits[i]!;
  }
  return neg ? `-${out}` : out;
}

/**
 * Computes a deterministic prompt-cache autopsy between a turn and its predecessor.
 * Pure TypeScript so scriptc compiles every branch statically to native code.
 */
export function analyzeCacheAutopsy(
  prev: Turn | undefined, curr: Turn, writeTokens = 0, hourWrites = 0, evidence: AutopsyEvidence = {},
): CacheAutopsy {
  const inputTotal = curr.context.cachedTokens + curr.context.uncachedInputTokens;
  const hitRatio = inputTotal > 0 ? curr.context.cachedTokens / inputTotal : 0;

  if (!prev) {
    return {
      status: "cold",
      ...(evidence.reportedMiss ? { reportedMiss: evidence.reportedMiss } : {}),
      cacheHitRatio: hitRatio,
      expectedCachedTokens: 0,
      actualCachedTokens: curr.context.cachedTokens,
      wastedTokens: 0,
      wastedUsd: 0,
      rootCause: "Initial turn (cold prefix)",
      summary: `Provider reported ${formatInt(curr.context.cachedTokens)} cached input tokens on the first observed turn.`,
      matchedSections: ["Turn 1 establishes baseline prefix"],
      diffs: [],
    };
  }

  const previousWrites = prev.spans.find((span) => span.kind === "llm")?.attributes
    .find((attribute) => attribute.key === "usage.cache_write_tokens");
  const prevPrefixTokens = previousWrites
    ? prev.context.cachedTokens + (Number(previousWrites.value) || 0)
    : prev.context.cachedTokens + prev.context.uncachedInputTokens;
  const reusableTokens = prevPrefixTokens || prev.context.uncachedInputTokens;
  const matchedSections: string[] = [];
  const diffs: CacheDiffLine[] = [];
  let rootCause = "Healthy prefix reuse";
  let cause: BustCause = "other";
  let bustDetected = false;
  // Every difference seen between the two requests, with its place in the provider's cached prefix. Should the cache
  // read drop, the earliest changed section is the cause and the rest are named with it. Anthropic caches tools, then
  // system, then messages (its prompt-caching docs give that order). OpenAI and Gemini document no order between
  // instructions and tools; both put instructions first in the request they build, so system comes before tools there.
  const toolsFirst = curr.provider === "anthropic";
  const rankOf = (section: string): number => {
    if (section === "model") return 0;
    if (section === "system") return toolsFirst ? 2 : 1;
    if (section === "tools") return toolsFirst ? 1 : 2;
    if (section === "params") return 3;
    return 4;
  };
  const changes: Array<{ cause: BustCause; text: string; rank: number; label: string }> = [];
  const diffRanks: number[] = [];
  const noteChange = (found: BustCause, text: string, section = "messages", label = section): void => {
    changes.push({ cause: found, text, rank: rankOf(section), label });
  };
  const pushDiff = (section: string, ...lines: CacheDiffLine[]): void => {
    for (const line of lines) {
      diffs.push(line);
      diffRanks.push(rankOf(section));
    }
  };

  // After a compaction the request carries a new, shorter prefix, so a lower cache read is expected and
  // nothing reusable was lost: the old prefix is no longer part of the request.
  if (evidence.compactedBefore !== undefined) {
    const trigger = evidence.compactedBefore ? `${evidence.compactedBefore} ` : "";
    return {
      status: "cold",
      ...(evidence.reportedMiss ? { reportedMiss: evidence.reportedMiss } : {}),
      baselineTurnId: prev.id,
      baselineTurnIndex: prev.index,
      cacheHitRatio: hitRatio,
      expectedCachedTokens: 0,
      actualCachedTokens: curr.context.cachedTokens,
      wastedTokens: 0,
      wastedUsd: 0,
      rootCause: `Context ${trigger}compacted before this turn (new prefix)`,
      summary: `Compaction replaced the history; ${formatInt(curr.context.cachedTokens)} cached tokens reused from the new prefix.`,
      matchedSections: ["Compaction boundary recorded in the transcript"],
      diffs: [],
    };
  }

  // 1. Model switch check. A turn whose model the transcript had not recorded yet is not evidence of a switch.
  const modelsKnown = isKnownModel(prev.model) && isKnownModel(curr.model);
  if (modelsKnown && prev.model !== curr.model) {
    noteChange("modelSwitch", `Model changed (${prev.model} -> ${curr.model})`, "model");
    pushDiff("model",
      { kind: "removed", section: "model", leftText: `model: "${prev.model}"`, rightText: "" },
      { kind: "added", section: "model", leftText: "", rightText: `model: "${curr.model}"` });
  } else if (modelsKnown) {
    matchedSections.push(`model "${curr.model}" unchanged`);
  }

  // 2. System prompt prefix check (only claim a match when a hash was actually captured)
  if (prev.systemPromptHash !== curr.systemPromptHash) {
    noteChange("systemPrompt", "System prompt mutated mid-session", "system", "system prompt");
    pushDiff("system",
      { kind: "removed", section: "system", leftText: prev.systemPromptPreview, rightText: "" },
      { kind: "added", section: "system", leftText: "", rightText: curr.systemPromptPreview });
  } else if (curr.systemPromptHash) {
    matchedSections.push(`system prompt (${formatInt(curr.context.systemTokens)} tok) matched`);
  }

  // 3. Tool / MCP schema prefix order & hash check
  const minTools = Math.min(prev.toolSchemas.length, curr.toolSchemas.length);
  let firstToolMismatch = -1;
  for (let i = 0; i < minTools; i++) {
    const a = prev.toolSchemas[i]!;
    const b = curr.toolSchemas[i]!;
    if (a.name !== b.name || a.hash !== b.hash) {
      firstToolMismatch = i;
      break;
    }
  }

  if (firstToolMismatch >= 0) {
    const a = prev.toolSchemas[firstToolMismatch]!;
    const b = curr.toolSchemas[firstToolMismatch]!;
    if (prev.toolSchemas.length !== curr.toolSchemas.length) {
      noteChange("toolSchema", `Tool count changed (${prev.toolSchemas.length} -> ${curr.toolSchemas.length})`, "tools");
    } else if (a.name === b.name) {
      noteChange("toolSchema", `Tool schema '${b.name}' (${b.source}) changed hash at index ${firstToolMismatch}`, "tools");
    } else {
      const reordered = curr.toolSchemas.some((tool) => tool.name === a.name) &&
        prev.toolSchemas.some((tool) => tool.name === b.name);
      const change = reordered ? "order mutated" : "replaced";
      noteChange("toolSchema", `MCP/tool schema ${change} at index ${firstToolMismatch} (${a.source}: ${a.name} -> ${b.name})`, "tools");
    }
    if (firstToolMismatch > 0) {
      matchedSections.push(`first ${firstToolMismatch} tool schemas matched`);
    }
    const windowEnd = Math.min(Math.max(prev.toolSchemas.length, curr.toolSchemas.length), firstToolMismatch + 4);
    for (let i = Math.max(0, firstToolMismatch - 1); i < windowEnd; i++) {
      const left = prev.toolSchemas[i];
      const right = curr.toolSchemas[i];
      if (left && right && left.name === right.name && left.hash === right.hash) {
        pushDiff("tools", {
          kind: "context",
          section: `tools[${i}]`,
          leftText: `${left.name} (${left.source}) #${left.hash}`,
          rightText: `${right.name} (${right.source}) #${right.hash}`,
        });
      } else {
        pushDiff("tools", {
          kind: "removed",
          section: `tools[${i}]`,
          leftText: left ? `${left.name} (${left.source}) #${left.hash} · ${left.preview}` : "(none)",
          rightText: "",
        }, {
          kind: "added",
          section: `tools[${i}]`,
          leftText: "",
          rightText: right ? `${right.name} (${right.source}) #${right.hash} · ${right.preview}` : "(removed)",
        });
      }
    }
  } else if (prev.toolSchemas.length !== curr.toolSchemas.length) {
    noteChange("toolSchema", `Tool count changed (${prev.toolSchemas.length} -> ${curr.toolSchemas.length})`, "tools");
    matchedSections.push(`first ${minTools} tool schemas matched`);
    const extra = curr.toolSchemas[minTools] ?? prev.toolSchemas[minTools];
    if (extra) {
      pushDiff("tools", {
        kind: curr.toolSchemas.length > prev.toolSchemas.length ? "added" : "removed",
        section: `tools[${minTools}]`,
        leftText: curr.toolSchemas.length > prev.toolSchemas.length ? "" : `${extra.name} (${extra.source})`,
        rightText: curr.toolSchemas.length > prev.toolSchemas.length ? `${extra.name} (${extra.source})` : "",
      });
    }
  } else if (curr.toolSchemas.length > 0) {
    matchedSections.push(`all ${curr.toolSchemas.length} tool schemas (${formatInt(curr.context.toolsTokens + curr.context.mcpTokens)} tok) matched`);
  }

  // Request parameters that change the cache key besides model, system, tools and messages. Only these
  // are compared, and only when both requests were captured: Anthropic `thinking` and `tool_choice`,
  // OpenAI `reasoning` and `tool_choice`, Gemini `toolConfig` and `generationConfig.thinkingConfig`.
  const previousParams = requestParams(prev.rawRequestJson);
  const currentParams = requestParams(curr.rawRequestJson);
  if (previousParams && currentParams) {
    for (const [name, group] of REQUEST_PARAMS) {
      const left = previousParams[name] ?? "";
      const right = currentParams[name] ?? "";
      if (left === right) continue;
      noteChange(
        group === "reasoning" ? "effortChange" : "toolSchema",
        group === "reasoning" ? `Reasoning settings changed on the wire (${name})` : `Tool choice changed on the wire (${name})`,
        "params", name,
      );
      pushDiff("params",
        { kind: "removed", section: name, leftText: left || "(unset)", rightText: "" },
        { kind: "added", section: name, leftText: "", rightText: right || "(unset)" },
      );
    }
  }

  // Appending messages is ordinary conversation growth. Replacing or removing a
  // previously submitted message changes the reusable request prefix.
  const previousMessages = requestMessages(prev.rawRequestJson);
  const currentMessages = requestMessages(curr.rawRequestJson);
  if (previousMessages && currentMessages) {
    const mismatch = previousMessages.findIndex((value, index) => value !== currentMessages[index]);
    if (mismatch >= 0) {
      noteChange("messageEdit", `Request message prefix changed at index ${mismatch}`, "messages");
      pushDiff("messages",
        { kind: "removed", section: `messages[${mismatch}]`, leftText: previousMessages[mismatch]!.slice(0, 240), rightText: "" },
        { kind: "added", section: `messages[${mismatch}]`, leftText: "", rightText: currentMessages[mismatch]?.slice(0, 240) ?? "(removed)" },
      );
    } else {
      matchedSections.push(`first ${previousMessages.length} request messages matched`);
    }
  }

  // Diffs in prefix order; the earliest changed section explains a drop, and the evidence names every other one.
  const order = diffs.map((_, i) => i).sort((x, y) => diffRanks[x]! - diffRanks[y]! || x - y);
  const ordered = order.map((i) => diffs[i]!);
  diffs.length = 0;
  for (const line of ordered) diffs.push(line);
  let changeCause: BustCause | undefined;
  let changeRoot = "";
  if (changes.length > 0) {
    let first = changes[0]!;
    for (const c of changes) if (c.rank < first.rank) first = c;
    changeCause = first.cause;
    const others: string[] = [];
    for (const c of changes) if (c !== first && !others.includes(c.label)) others.push(c.label);
    changeRoot = others.length > 0
      ? `${first.text}; also changed: ${others.join(", ")} (the earliest change in the cached prefix is the cause)`
      : first.text;
  }

  const expectedCached = Math.max(0, Math.min(inputTotal, reusableTokens));
  const missingCached = Math.max(0, expectedCached - curr.context.cachedTokens);
  // The one detector for every path: the cache read fell below half of the previous measured hit. A difference seen
  // above (or reported by the API) only explains a drop; a changed model or prompt whose cache still held is no bust.
  // Where the transcript records cache writes, what the baseline wrote is in the cache as well as what it read: a turn
  // that read nothing but wrote 50k left a 50k hit for the next one. Providers that record no writes (Codex, Gemini)
  // are held to what was measurably read.
  const previousHit = Math.min(expectedCached, previousWrites ? prevPrefixTokens : prev.context.cachedTokens);
  if (previousHit > 0 && curr.context.cachedTokens < previousHit * 0.5 && missingCached > 0) {
    bustDetected = true;
    const hasWire = Boolean(prev.rawRequestJson && curr.rawRequestJson);
    const prevEnd = prev.startedAtMs !== undefined ? prev.startedAtMs + prev.durationMs : -1;
    const elapsedMs = prevEnd > 0 && curr.startedAtMs !== undefined
      ? Math.max(0, curr.startedAtMs - prevEnd)
      : -1;
    const gap = elapsedMs >= 0 ? formatIdle(elapsedMs) : "";
    const others = evidence.otherModels ?? [];
    const between = others.length > 0 ? others.join(", ") : "";
    const ttl = evidence.cacheTtlMs;
    const changes = evidence.clientChanges ?? [];
    const floor = evidence.retentionFloorMs;
    const reported = evidence.reportedMiss ? REPORTED_CAUSE[evidence.reportedMiss.type] : undefined;
    const waited = (between ? `; counted from this model's own last call, ${between} ran in between` : "") +
      (evidence.resumedBy === "agent" ? "; the agent was waiting (a tool result or notification started this turn)"
        : evidence.resumedBy === "user" ? "; a user prompt started this turn" : "");
    // Which cause explains the drop, strongest evidence first. This is the one place the order is decided.
    // 1. The turn is the compaction request itself.
    // 2. The API's cache diagnostics compared this request with the previous one and named what changed (a `*_changed`
    //    type). The API can only compare against a request whose fingerprint it still holds, so a named change is a
    //    stronger statement than an expiry vrel infers from the clock. previous_message_not_found and unavailable
    //    report no comparison and fall through.
    // 3. The gap reached the measured lifetime of the last cache write: the entry had expired whatever else changed,
    //    so this explains a miss the API could not compare, and outranks a change vrel saw itself (4, 5).
    // 4. A change vrel saw itself: model, system prompt, tools, request parameters, messages (wire or transcript).
    // 5. A change the client reported, then a CLI version or reasoning effort change recorded in the transcript.
    // 6. vrel's floor where no lifetime was recorded. The floor is a guess, so a seen change (4, 5) outranks it.
    // 7. Models took turns and this model's own cache was gone when it ran again, with no gap past the floor
    //    (`modelHandoff`): an observation, not a cause, since another model's calls do not evict this model's cache.
    // 8. A captured request identical in everything compared (evicted); otherwise unknown.
    if (evidence.compactionRequest) {
      cause = "compaction";
      rootCause = "Compaction request re-read the context without a cache hit";
    } else if (reported) {
      const missed = evidence.reportedMiss?.missedTokens;
      cause = reported.cause;
      rootCause = `${reported.text} (reported by the API's cache diagnostics${missed !== undefined ? `, about ${formatInt(missed)} input tokens after the change` : ""})`;
    } else if (ttl !== undefined && elapsedMs >= ttl) {
      cause = ttl >= HOUR_MS ? "ttl" : "ttl5m";
      rootCause = `Cache expired after a ${gap} gap (${ttlLabel(ttl, evidence.subagent === true)})${waited}`;
    } else if (changeCause) {
      cause = changeCause;
      rootCause = changeRoot;
    } else if (changes.includes("systemPromptChanged")) {
      cause = "systemPrompt";
      rootCause = "System prompt changed (reported by the client)";
    } else if (changes.includes("toolSchemasChanged")) {
      cause = "toolSchema";
      rootCause = "Tool schema changed (reported by the client)";
    } else if (changes.includes("messagesHistoryChanged")) {
      cause = "messageEdit";
      rootCause = "Request message history changed (reported by the client)";
    } else if (evidence.versionChange) {
      cause = "cliUpgrade";
      rootCause = `CLI version changed (${evidence.versionChange[0]} -> ${evidence.versionChange[1]})`;
    } else if (evidence.effortChange && evidence.effortChange[0] && evidence.effortChange[1] &&
      evidence.effortChange[0] !== evidence.effortChange[1]) {
      const [from, to] = evidence.effortChange;
      cause = "effortChange";
      rootCause = `Reasoning effort changed (${from} -> ${to})`;
    } else if (ttl === undefined && floor !== undefined && elapsedMs >= floor) {
      cause = "idle";
      rootCause = `Provider cache likely expired after a ${gap} gap (vrel heuristic, TTL not recorded)${waited}`;
    } else if (between) {
      cause = "modelHandoff";
      rootCause = `This model's cache was gone when it ran again: ${between} ran in between, and its own last call was ` +
        `${gap ? `${gap} before` : "earlier"}; the transcript does not show why the cache lapsed`;
    } else if (hasWire) {
      cause = "evicted";
      rootCause = ttl !== undefined
        ? `${WIRE_COMPARED} identical on the wire; provider served it uncached within its ${ttlLabel(ttl, evidence.subagent === true)} TTL`
        : `${WIRE_COMPARED} identical on the wire; provider served it uncached`;
    } else {
      cause = "other";
      rootCause = ttl !== undefined && gap
        ? `Cache dropped after a ${gap} gap, within the ${ttlLabel(ttl, evidence.subagent === true)} TTL; cause not in the transcript`
        : "Cache dropped; cause not recorded in the transcript";
    }
    const timed = cause === "ttl" || cause === "ttl5m" || cause === "idle";
    diffs.push({
      kind: "context",
      section: timed ? "cache-ttl" : "cache-drop",
      leftText: `${formatInt(previousHit)} tokens cached`,
      rightText: `${formatInt(curr.context.cachedTokens)} read from cache`,
    });
  }

  if (!bustDetected) rootCause = "Healthy prefix reuse";
  const wastedTokens = bustDetected ? missingCached : 0;
  const wastedUsd = estimateCacheBustWasteUsd(curr.model, wastedTokens, writeTokens, hourWrites, inputTotal);

  // A hit is a request that read what the previous one left in the cache, however much new content it added: a turn
  // that adds a 30k tool result to a 30k prompt reads half its input from cache and lost nothing.
  const reusedAll = expectedCached > 0 && curr.context.cachedTokens >= expectedCached * 0.9;
  const status: CacheAutopsy["status"] = bustDetected
    ? "bust"
    : hitRatio >= 0.75 || reusedAll
      ? "hit"
      : "warm";

  const summary = bustDetected
    ? `Invalidated ${formatInt(wastedTokens)} reusable tokens ($${wastedUsd.toFixed(2)} estimated additional input cost).`
    : `Reused ${formatInt(curr.context.cachedTokens)} cached tokens (${(hitRatio * 100).toFixed(1)}% hit rate).`;

  return {
    status,
    ...(bustDetected ? { cause } : {}),
    ...(evidence.reportedMiss ? { reportedMiss: evidence.reportedMiss } : {}),
    baselineTurnId: prev.id,
    baselineTurnIndex: prev.index,
    cacheHitRatio: hitRatio,
    expectedCachedTokens: expectedCached,
    actualCachedTokens: curr.context.cachedTokens,
    wastedTokens,
    wastedUsd,
    rootCause,
    summary,
    matchedSections,
    diffs,
  };
}

/** What the wire comparison covers; `evicted` claims identity for exactly these and nothing else. */
export const WIRE_COMPARED = "Model, system prompt, tools, messages, reasoning settings and tool choice";

const REQUEST_PARAMS: readonly [string, "reasoning" | "toolChoice"][] = [
  ["thinking", "reasoning"],
  ["reasoning", "reasoning"],
  ["generationConfig.thinkingConfig", "reasoning"],
  ["tool_choice", "toolChoice"],
  ["toolConfig", "toolChoice"],
];

function requestParams(raw: string): Record<string, string> | undefined {
  const parsed = parseJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const request = object(parsed);
  const out: Record<string, string> = {};
  for (const [name] of REQUEST_PARAMS) {
    const dot = name.indexOf(".");
    const value = dot < 0 ? request[name] : object(request[name.slice(0, dot)])[name.slice(dot + 1)];
    if (value !== undefined) out[name] = JSON.stringify(value);
  }
  return out;
}

function requestMessages(raw: string): string[] | undefined {
  const request = object(parseJson(raw));
  const input = request.messages ?? request.input ?? request.contents;
  if (typeof input === "string") return [wireText(input)];
  if (!Array.isArray(input)) return undefined;
  return array(input).filter((item) => {
    const role = object(item).role;
    return role !== "system" && role !== "developer";
  }).map((item) => JSON.stringify(item, (key, value: unknown) => key === "cache_control" ? undefined : value));
}

export function attachAutopsies(turns: Turn[]): void {
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    // The same lifetime evidence the live proxy gives: what the earlier cache writes recorded, else the provider floor.
    turn.autopsy = analyzeCacheAutopsy(i > 0 ? turns[i - 1] : undefined, turn, undefined, undefined, {
      cacheTtlMs: measuredCacheTtlMs(turns.slice(0, i)),
      retentionFloorMs: providerRetentionFloorMs(turn.provider, turn.model),
    });
  }
}
