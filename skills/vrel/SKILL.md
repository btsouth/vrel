---
name: vrel
description: Diagnose wasted tokens in local Claude Code, Codex, Antigravity and Gemini CLI sessions with the vrel CLI. Finds prompt-cache busts and their causes, failing commands, retry loops, where the context went, and threads near their context limit. Use when the user asks why their usage limit is draining, why a session got slow, wants a session audited, or wants a handoff to continue work in a fresh thread.
license: MIT
compatibility: Needs the vrel CLI (npx vreldev with Node.js 24+, or the standalone binary from https://vrel.dev) and local session transcripts from Claude Code, Codex CLI or Gemini CLI.
---

# vrel

vrel reads the session transcripts that coding agents already write to disk and reports
why tokens were wasted. Everything runs locally and nothing is uploaded.

Use the headless commands below. Do not start the TUI (`vrel` with no arguments,
`vrel demo`, `vrel serve`, `vrel open`): it needs an interactive terminal.

If `vrel` is not on PATH, run it as `npx vreldev` (Node.js 24 or newer), or install the
standalone binary with `curl -fsSL https://vrel.dev/install.sh | sh`.

## Workflow

1. **Get the report.**

   ```sh
   vrel doctor --json            # last 7 days, every local session
   vrel doctor --days 1 --json   # faster: last 24 hours
   ```

   A week of heavy use can take 20 seconds or more to scan. Nothing is printed until the
   scan finishes, so allow for that before assuming it hung.

2. **Read `findings`.** Each finding has an `id`, a `severity`, a `title`, the `evidence`
   behind it, its `impact`, a `fix`, and the sessions it came from. Ids are unique in a
   report and stable between runs; `vrel inspect <id>` gives the same finding in that
   session the same id. The order is fixed: severity (error first), then `impact.basis`,
   then `impact.tokens`, then `impact.count`. `impact.basis` says what `tokens` counts:
   - `resent`: uncached input sent again after a cache bust. This is the real waste.
   - `carried`: tokens times the later requests that carried them, mostly read from cache.
     `cachedTokens` and `uncachedTokens` give the estimated split. Do not compare a carried
     figure with a resent one: carried tokens are mostly cheap cache reads.
   - `count`: no token figure (failures, loops, context pressure).

   `impact.sessions` is every session a finding covers; `sessions[]` lists only the top few.
   The report has `generatedAt` and the window start `since`: live sessions grow, so two
   runs a minute apart can differ.

3. **Look at one session when you need detail.**

   ```sh
   vrel sessions --limit 10      # recent sessions with ids
   vrel inspect latest           # the most recent session, as JSON
   vrel inspect <id-or-prefix>   # a specific one
   ```

   Each session in `vrel sessions` (and `session` in `inspect`) has `agent`, the tool that
   wrote it: `claude-code`, `codex`, `antigravity` or `gemini-cli` (`null` for a bundle).
   `vrel sessions` also has `found[]`, every session on disk per tool at any age (all time,
   not the 7-day window; `scope` says so) with subagent transcripts counted apart, and
   `listed`, how many it returned. An ambiguous id prefix names the total and the newest 10.
   With no sessions on disk, `vrel inspect` (with or without `latest`) fails with
   `no_sessions` and exit 1; only `vrel inspect demo` shows the demo.

   `inspect` returns cache busts with their cause, failing calls with the command and its
   error output, retry loops, files touched and context use. Add `--full` for unclipped
   error output, `--no-turns` to leave out the per-turn list. `--turns N` lists the N most
   recent turns (default 50; 0 lists none); turns that `findings` or `context.heaviest` point
   at are listed too, with `referenced: true`, and `scope.turns` says what was returned.

4. **Act on it.** Apply the fixes that are yours to apply (see the table), and tell the user
   about the ones that are habits rather than settings.

5. **Hand off a thread that is nearly full.**

   ```sh
   vrel handoff <id-or-prefix>   # redacted markdown: task, state, files, failures, next step
   ```

   Give the output to the user to start a fresh thread with, or use it yourself.

## What the causes mean

The `fix` field on each finding is specific to what was measured. Prefer it over this table
when they differ.

A turn counts as a bust only when its cache read fell below half of the previous measured hit
(for Claude Code, what the previous call read plus what it wrote to the cache). A change (model,
prompt, tools) whose cache still held is not a bust. When models take turns in one session, each
is compared with its own last call. A model's first call with a prompt under half the previous
request's is a new conversation (a worker's own), not a bust. Claude Code transcripts from CLI 2.1.322 on
can carry the API's own cache-miss reason; when it names a change, the cause says "reported by the
API's cache diagnostics".

| Cause | What happened | What usually fixes it |
| --- | --- | --- |
| 1h cache expired after a pause, 5m cache expired after a pause | The gap before the turn was at least the cache lifetime the transcript recorded. The whole context was sent again uncached, once. The evidence says whether a user prompt or the agent (a tool result or notification after waiting on a job) ended the gap. | Nothing to change in code. Before a long wait, compacting or continuing from a handoff means less is re-sent. For 5-minute caches, the `fix` text names the setting. |
| Cache likely expired after a pause | A long gap, but the transcript records no cache lifetime. The cutoff (5 minutes, 30 for OpenAI GPT-5.6 and later) is vrel's heuristic, so expiry is likely, not certain. | Same as above: compact or continue from a handoff before a long wait. |
| Model switched mid-thread | The model changed on the same conversation (recorded in the transcript, or reported by the API). The cache is per model, so the whole context was sent again to the new model. | Keep one model per thread. Start a new thread to change models. |
| This model's cache was gone when it ran again | Models took turns (an orchestrator and its worker). When this model ran again its own cache read had dropped, and another model ran in between. That is what was observed; another model's calls do not evict this model's cache, and the transcript does not show why it lapsed. The evidence names the models in between and the gap since this model's own call. | Often nothing. If it repeats, one option is to give the other model its own thread or session. Do not tell the user the other model caused it. |
| MCP/tool schema changed | A tool was added, removed, reordered or changed, or the tool choice changed. Seen in wire captures, or reported by Claude Code in its transcript. | Add or disable MCP servers and tools between sessions, not mid-task. In Claude Code with tool search on (the default), MCP tools are deferred and do not affect the cache. |
| System prompt changed | The system prompt differs from the previous request's (wire capture, or reported by Claude Code). | Keep timestamps and volatile state out of the system prompt. |
| Message history changed | An earlier message in the request was rewritten. | For Claude Code, rerun under `vrel claude` to see which one. |
| Compaction missed the cache | The compaction request itself re-read the whole context uncached. The turn after a compaction starts a new prefix and is not counted as a bust. | Start new threads before the context fills. |
| CLI upgraded mid-thread | The CLI version changed between two turns. | Upgrade between tasks, not mid-thread. |
| Reasoning settings changed | The reasoning effort or thinking settings changed between two turns. | Keep one setting for the whole thread. |
| Uncached despite an identical request | Model, system prompt, tools, messages, reasoning settings and tool choice were identical on the wire, but the provider served the prefix uncached. Other request fields were not compared. | Likely provider-side. If it repeats, diff the raw requests in an export. |
| Cause not in the transcript | The cache dropped and nothing recorded explains it. | Depends on the agent, and the `fix` says which: for Claude Code, rerun under `vrel claude` to capture the difference; for Codex, a wire capture needs API-key auth; for Antigravity and Gemini CLI, Google's implicit caching guarantees no retention, so there may be no client-side cause. |

In `doctor --json`, each `failures[]` entry has `calls[]`: the tool's most repeated failing
calls (at most 5), each with how often it failed, in how many sessions, and an `example`
(`sessionId`, `turn`, the first line of the error). The tool-failure finding's `fix` names
the top one; open the example with `vrel inspect <sessionId>` and look at that turn.

For cache busts, the per-bust evidence (whether a user prompt or the agent ended a gap, which
models ran in between) is in `vrel inspect <id>` under `cacheBusts[].rootCause`, for the ids
in the finding's `sessions[]`.

Failing commands and retry loops come with the command and the error output. Fix the
root cause instead of re-running: a retry loop is one call (the same command, or the same
arguments for other tools) failing at least 3 times in a row; `maxStreak` is its longest run and
`failures` counts only its failures in such runs. Exits that answer the command's question are
not failures: 141 from a command line with a pipe (a reader such as `head` stopped early), and 1
from grep, rg, which, test, diff, cmp, pgrep or `command -v` with no error text in the output,
unless that command follows `&&` or `||` after a command that is not itself a probe or a `cd`
(`make && grep -q ok log` may be make failing silently).

`doctor --json` gives the base for failures: `toolCallCount`, `toolErrorRate`, and
`checkErrorCount` / `otherErrorCount`. A check is a test, build, linter or type check run,
decided from the command name only (npm/pnpm/yarn/bun test, build, lint, typecheck; vitest, jest,
pytest, tsc, eslint, ruff, mypy; cargo and go test/build; make and others). A failed check is
the agent's feedback loop, not waste. `inspect` has the same under `toolCalls` and marks each
failure with `check`.

Context pressure lists threads at 75% or more of their window. Offer `vrel handoff` for those.
It counts only sessions whose window is known: recorded in the transcript (Codex), proven for a
Claude model by that session's own requests (a prompt above 200k is the 1M window, an automatic
compaction at or below 200k is the 200k window), or the model's own when it has one size (1M for
Opus 4.7 and later, Sonnet 5 and later, Haiku 5.5 and Fable; `windowSource: "model"`). Opus 4.6 and
Sonnet 4.6 come in two sizes and Gemini CLI and Antigravity record none, so `inspect` gives
`context.window: null` and `fillRatio: null` there: report the token count, never a percentage.
Claude Code compacts near 400k by default, so a low percentage of a 1M window does not mean
compaction is far off.

Forked or copied transcripts repeat requests; `doctor` and `stats` count each provider
request id once and say how many they skipped in `duplicateRequestsSkipped`.

## Where the context went

`doctor --json` has a `context` object and `inspect` extends its `context` object. Every
input token is attributed to what was being read: `toolResult` (tool output, by tool),
`toolCall` (tool arguments), `system` and `toolDefs` (system prompt and tool definitions),
`memory` (CLAUDE.md, AGENTS.md; one row per file with its `path` where the transcript
records it, as Claude Code does), `injected` (skill listings, hooks, attached files),
`thinking` (reasoning carried into later requests), `prompt`, `reply`, `image`,
`compaction`, `startup` (start-up context an agent does not record in parts) and `other`.
Each request's growth is measured from usage; the split inside one request is an estimate
from text length (about ±15%), so say "about" when you quote a split.

- `heaviest` lists single items by `carryTokens` (tokens times the requests that carried
  them). A large tool output carried in hundreds of requests is the usual culprit; its `fix`
  says how to keep it out (narrow the command, read a range, use a subagent).
  `heaviest[].tokens` is the block's size when it entered; `composition` sums everything of
  that source, name and path in the latest request, so the two differ only when a file was
  attached twice, the model changed, or the item has left the window.
- `startup` (doctor: per agent) is what a session costs before the first prompt, the median
  over main sessions whose first request is in the window and that started fresh;
  `excludedSessions` counts the rest (subagents, resumed sessions). The `startupContext`
  finding's `fix` names the parts that are large and can be trimmed, by size, and says
  which cannot (the agent's own system prompt and built-in tool definitions). Quote that
  fix rather than suggesting MCP changes when MCP definitions are small.
- Findings of kind `contextItem` and `startupContext` carry the same advice with evidence.
- In `inspect`, `turns[].growthTokens` is what that request's prompt gained; it is not
  `newTokens` (uncached input), which after a cache bust is the whole prompt.

## Rules

- Report token counts. JSON has no dollar figures unless you pass `--usd`; they are estimates
  of API-equivalent cost and mean little to someone on a subscription, so pass it only if the
  user asks about cost.
- `doctor --json`, `inspect` and `handoff` output contains the user's local paths, prompts
  and command output (secrets are redacted). Do not paste it into public issues, pull
  requests or chats. For something shareable use `vrel doctor --share` or
  `vrel stats --share`, which print an anonymous summary with no paths, project names,
  prompts or commands.
- Every JSON document has a `schemaVersion`. On an error with `--json` you get
  `{"error": {"code", "message", "hint"}}` on stdout (the same message as text goes to
  stderr, so read stdout alone) and a non-zero exit code: 1 for a runtime failure, 2 for a
  usage error. Run `vrel <command> --help` for flags and examples.
- vrel only reads. It never edits transcripts, settings or the user's project.
