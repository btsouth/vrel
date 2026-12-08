# vrel

**The debugger for coding agent sessions.** vrel reads the Claude Code, Codex, Antigravity
and Gemini CLI sessions already on your disk and reports, with evidence, why tokens were
wasted: which turn broke the prompt cache and what caused it, which command keeps failing,
and what is filling the context window.

It is built for your agent to run. Paste this:

```text
Run `npx vreldev doctor --json` and walk me through what is wasting tokens in my sessions.
Fix what you can and tell me which habits to change.
```

Or look yourself:

```sh
npx vreldev
```

![vrel finds a cache bust in the fleet, opens the turn and shows what changed](media/vrel-demo.gif)

No account, no config, no upload. vrel only reads files that are already on your machine.

## Why

Almost everything an agent session spends is input: the conversation so far, read again on
every request. Prompt caching makes that cheap, and it usually works. On the author's machine
97% of 2.2 billion input tokens in one day came from cache. vrel is about the rest, and about
what the cached part is made of.

- **Why the cache broke.** For every bust vrel gives the cause the transcript supports: the
  reason the API itself recorded, a pause longer than the cache lifetime the session was
  using, a model change, a compaction, a tool list that changed. It also gives the number of
  tokens that were sent again. When the transcript does not show the cause, vrel says so
  instead of guessing.
- **What keeps failing.** The exact command, its arguments and the error output, including
  loops where the agent retried the same failing call.
- **Where the context went.** What the window is made of by source and by tool, what a
  session costs before your first prompt, and the single outputs that cost the most because
  they were carried for many turns. Each comes with a fix.

Claude Code's `/usage` shows the cache state of the session you are in and a likely cause
for its last miss. vrel covers every past session, the subagents, Codex, Antigravity and
Gemini CLI as well, and what each miss cost.

An agent can also work all of this out from the raw logs. In a test, a fresh agent with one
prompt and no vrel took about seven minutes and 39 tool calls to produce the same totals.
With vrel, a fresh agent given the prompt above had the full walkthrough and a list of fixes
in under two minutes and 12 tool calls. vrel returns the report as JSON, the same way every
time, so the agent can spend its turn on the fix.

## Quick start

With Node.js 24 or newer, on macOS, Linux or Windows:

```sh
npx vreldev doctor     # a report of what to fix, last 7 days
npx vreldev            # the TUI, across your recent sessions
```

The npm package is `vreldev`; the command it installs is `vrel`.

Or install the standalone binary on macOS or Linux. It is one executable of about 8 MB with
no runtime to install:

```sh
curl -fsSL https://vrel.dev/install.sh | sh
```

No sessions on this machine yet? `vrel demo` opens a built-in trace of a Claude Code session
where turn 5 comes seven minutes after turn 4. The cache lasts five, so 117k cached tokens
are sent again. See [What it reads](#what-it-reads).

## For agents

Every command answers `--help`, every report has a `--json` form with a `schemaVersion`,
errors are structured, exit codes are stable (0 success, 1 failure, 2 usage error), and
nothing needs a terminal except the TUI.

```sh
vrel doctor --json          # findings across sessions: cause, evidence, impact, fix
vrel sessions               # recent sessions with ids
vrel inspect latest         # one session: busts, failing calls, retry loops, context
vrel handoff <id>           # redacted markdown to continue the work in a fresh thread
```

A finding from `vrel doctor --json` looks like this:

```json
{
  "id": "cache-bust.ttl",
  "kind": "cacheBust",
  "severity": "warn",
  "title": "1h cache expired after a pause",
  "evidence": "14 turns lost a warm cache in 9 sessions; impact.tokens is uncached input sent again. The gap since the previous call was at least the 1-hour lifetime of the last cache write. Whether a user prompt or the agent (a tool result or notification) ended each gap is in `vrel inspect <id>`: cacheBusts[].rootCause, for the session ids in this finding's sessions[].",
  "impact": { "count": 14, "tokens": 3120000, "basis": "resent", "sessions": 9 },
  "fix": "After a pause longer than the cache lifetime the whole context is re-sent once. Before a long wait, compacting or continuing from a handoff means less is re-sent.",
  "sessions": [{ "id": "8f2c1d0a-5b7e-4c1f-9a63-2d4e6f8a0b1c", "label": "claude · acme-billing" }]
}
```

Every finding has a unique id that `vrel inspect` repeats for the same finding in one
session, and an `impact.basis` that says whether its tokens were sent again uncached
(`resent`) or carried along on later requests, mostly from cache (`carried`). Failing tools
list their most repeated failing calls with an example, and memory files carry their path.

Install the skill so your agent knows when to run vrel and how to act on what it returns:

```sh
npx skills add btsouth/vrel
```

In Claude Code you can also install it as a plugin. The skill adds about 100 tokens to a
session until it is used:

```text
/plugin marketplace add btsouth/vrel
/plugin install vrel@vrel
```

The TUI is built on `tui`, so on macOS and Linux a running vrel is also reachable over MCP.
Register it once and an agent can read the screen you are looking at and navigate it:

```sh
claude mcp add vrel -- vrel mcp
```

Agents working on vrel itself should start with [AGENTS.md](AGENTS.md).

## The report

`vrel doctor` scans every local session in the window and prints four sections: tokens and
cache health, why the cache broke, failing commands and retry loops, and where the context
went.

```sh
vrel doctor                 # last 7 days
vrel doctor --days 1        # last 24 hours
vrel doctor --share         # an anonymous version you can post
```

The last section answers what all those input tokens were spent reading. This is part of
the anonymous `--share` form, from the author's own week:

```text
  1  TOKENS & CACHE
     15.19B tokens in · 98.2% from cache · 280.5M sent uncached
     51.2M of that (18%) was context re-sent after 231 cache busts

  4  WHERE THE CONTEXT WENT  of 15.19B input tokens, by what was being read
     Tool output            43%  █████████████  Bash 22% · exec 13% · read_file 3%
     System prompt + tools  16%  ████▉          tools 9% · start-up 5% · system 2%
     Tool calls             14%  ████▏          Bash 7% · exec 3% · Write 1%
     Injected context       11%  ███▎           memory files 5% · skills 2%
     Carried thinking        9%  ██▋
     Your prompts            2%  ▋

     Before your first prompt  median per session; sent again on every request
       Claude Code     52k  685 sessions   29% of Claude Code input
         tool definitions 26k · memory files 8.0k · skills 5.7k · system prompt 5.6k
```

`--share` is built from an allowlist. It contains no paths, project names, prompts, commands
or error text. A week of heavy use (15 billion tokens across 1,150 sessions here) takes 15
to 20 seconds to scan; a day takes 2 or 3.

## How vrel knows

vrel separates what it measured from what it estimated, and says which in the output.

- **Token counts** come from the usage each provider reported per request. Nothing is
  re-tokenized.
- **A cache bust** is a request that read less than half as much from cache as the previous
  request on the same conversation and model. A smaller drop is not reported as a bust.
- **The cause** comes from the transcript: the cache-miss reason the Anthropic API recorded
  (current Claude Code versions store it), the cache lifetime the session was writing with
  (one hour or five minutes), compaction markers, model and effort changes, and changes the
  client logged to its system prompt or tools. With a wire capture vrel compares the two
  requests directly. Anything else is reported as not in the transcript.
- **Context sizes**: how much the prompt grew on each request is measured. How that growth
  divides among the things added in the same request is estimated from their text length,
  to within about 15%. Claude Code records its system prompt, tool list and injected files,
  so its start-up context is split from that text. Codex, Antigravity and Gemini CLI get
  one number.
- **The context window** comes from the transcript when it records one (Codex does), then
  from the session's own requests: a Claude prompt above 200k means the 1M window, and an
  automatic compaction at or below 200k means the 200k one. Current Claude models (Opus 4.7
  and later, Sonnet 5 and later, Haiku 5.5, Fable) have one window, 1M, so vrel uses it when
  the session shows nothing else. One session never decides another's window. Where none of
  this applies (Opus 4.6 and Sonnet 4.6 come in two sizes, Gemini CLI and Antigravity record
  none), vrel shows the token count and no percentage, and raises no "nearly full" finding.
  Claude Code compacts near 400k by default, well before a 1M window fills. A session held
  to 200k (`CLAUDE_CODE_DISABLE_1M_CONTEXT`, or a gateway) is shown against 1M until its
  first compaction shows the smaller window.
- **Tool failures** are counted against the number of tool calls. Failed tests, builds and
  linters are counted apart from other failures, by command name, because a failing test is
  feedback and not waste.
- **Dollars** are off by default. `--usd` and the `$` key show estimated API-equivalent cost
  for people who pay per token.

## What it reads

| Agent | Local transcripts | Live wire capture |
| --- | --- | --- |
| Claude Code | yes | yes, `vrel claude` (subscription or API key) |
| Codex CLI | yes | with an API key, `vrel codex` |
| Antigravity | yes | no |
| Gemini CLI | yes | experimental, with an API key, `vrel gemini` |

Transcripts are enough for everything above. A wire capture adds the request itself, so vrel
can show a line-by-line diff of what changed in the prompt.

Claude Code, Codex and Antigravity are tested against thousands of real sessions. The Gemini CLI
reader handles both the JSON Lines format Gemini CLI writes today and the single-file format
from before April 2026, and is tested against files built from Gemini CLI's own source, not
yet against a large body of real sessions. If its numbers look wrong on yours, please open an
issue.

## The TUI

![Fleet: recent sessions with cache hit rate, busts and errors](media/hero-fleet.png)

**1 Fleet** lists your recent sessions with their token use, cache hit rate, context use and
a count of busts and errors. `b` isolates sessions with cache busts, `x` those with errors.
`Enter` opens one.

| Session | Audit |
| --- | --- |
| ![Session: the failing call and the cache bust on one screen](media/hero-session.png) | ![Audit: diagnosis with fixes, and where the context went](media/hero-audit.png) |

**2 Session** shows every turn on one line, newest first, with the tokens it added and the
command, file or error it was about. The inspector on the right has the failing call and its
output, why the cache broke, and the prompt, thinking, tool calls and reply.

**3 Audit** is the diagnosis for one session: each finding with a fix, what the context
window is made of, the heaviest items in it, and a searchable stream of every tool call,
error and bust.

![Cache Diff: the seven minute gap that outlived a five minute cache](media/hero-cache-diff.png)

| Key | Action |
| --- | --- |
| `x` | Jump to the next failing call, newest first |
| `b` | Jump to the next cache bust and open the diff |
| `d` `p` `m` | Inspector: Detail, Cache Diff, Raw Wire |
| `c` | Copy a redacted handoff for a fresh thread |
| `$` | Switch between tokens and estimated API cost |
| `/` | Search on Fleet and Audit; command palette on Session |
| `Ctrl+K` | Command palette |

Copies use OSC 52, so they work over SSH.

## Live wire capture

Transcripts record token counts, not the request. To see exactly what changed in the
prompt, run the agent through vrel's local proxy:

```sh
vrel claude                 # run Claude Code through the proxy and save the trace
vrel serve                  # or start the proxy and dashboard, then point any client at it
ANTHROPIC_BASE_URL=http://127.0.0.1:4319/anthropic claude
```

The proxy listens on loopback and forwards each request unchanged to the provider the client
was already calling. It needs no TLS certificate and no container. On Windows the wrapper
commands start an agent installed as a program or through npm, and never pass your arguments
through `cmd.exe`. `vrel mcp -- <cmd>` wraps an MCP stdio server and records its calls, and an
OTLP/HTTP exporter can send spans to `http://127.0.0.1:4319/v1/traces`.

Captured traces contain your prompts and tool data. Secrets are redacted on export, but
review a `.vrel.json` file before you share it.

## Privacy

- vrel reads session files under `~/.claude*`, `~/.codex` and `~/.gemini`, the directories
  named by `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GEMINI_CLI_HOME` and `GEMINI_HOME`,
  `~/.cache/.gemini` on macOS, Antigravity sessions that T3 Code keeps under `~/.t3`, and its
  own captures in `~/.vrel/sessions`. It never modifies them.
- It makes no network requests. There is no telemetry, no account and no update check. The
  wire-capture commands forward your agent's own requests to the provider and nothing else.
- It writes only when you ask: traces from wire capture go to `~/.vrel/sessions`, and `E` in
  the TUI exports the open session. On macOS and Linux a running TUI also opens a socket in
  the temp directory, readable only by you, for `vrel mcp`.
- Common secret formats (API keys, bearer tokens, credentialed URLs, password and key
  assignments) are redacted from anything copied or exported. This is best effort: read a
  handoff or an export before you share it.

## How it compares

[ccusage](https://github.com/ccusage/ccusage) is the standard for totals: tokens and cost by
day, project and model. [codeburn](https://github.com/getagentseal/codeburn) covers many more
tools and goes further into setup: unused MCP servers, a long `CLAUDE.md`, files the agent
keeps re-reading, and a context view per tool.

vrel works at the level of a single request. It is the tool to open when you want to know why
one session's cache missed and what that cost, which single output has been riding along for
sixty turns, or what exactly a failing command printed. Use it next to either of them.

## All commands

| Command | What it does |
| --- | --- |
| `vrel` | Open the TUI across your recent local sessions. |
| `vrel doctor` | Report cache-bust causes, failing commands, retry loops and where the context went. |
| `vrel stats` | Token totals, cache hit rate and tool hotspots by project and model. |
| `vrel sessions` | List discovered sessions as JSON. |
| `vrel inspect [target]` | One session as JSON. `target` is `latest` (the default), an id, an id prefix, a path, a `.vrel.json` file or `demo`. |
| `vrel handoff <target>` | Print a redacted handoff for a fresh thread. |
| `vrel demo` | Open the built-in demo trace. |
| `vrel claude`, `vrel codex` | Run an agent through the local proxy and save the trace. `vrel gemini` and `vrel opencode` do the same and are experimental. |
| `vrel serve` | Start the proxy, OTLP receiver and live dashboard on `127.0.0.1:4319`. |
| `vrel mcp` | Serve the running TUI to an agent over MCP (macOS and Linux). |
| `vrel mcp -- <cmd>` | Wrap an MCP stdio server and record its calls. |
| `vrel open <file>` | Open a `.vrel.json` trace. |

`doctor` and `stats` take `--days N`, `--all`, `--json`, `--share` and `--usd`. Run any
command with `--help` for its flags, JSON fields, examples and exit codes.

## Other installs

Download the archive for your platform from
[Releases](https://github.com/btsouth/vrel/releases), check it against `SHA256SUMS.txt` and
extract the executable. On Windows, run `vrel.exe` from the extracted folder.

To build from source you need Node.js 24 or newer and a
[linker scriptc supports](https://scriptc.dev/docs/platforms):

```sh
git clone https://github.com/btsouth/vrel.git
cd vrel
npm ci
npm run build
./dist/vrel demo
```

## Built with

[tui](https://github.com/vercel-labs/tui) for the interface and
[scriptc](https://github.com/vercel-labs/scriptc) to compile it to a native binary that
starts in about 2 ms. vrel is an independent project and is not affiliated with Vercel.

[MIT license](LICENSE)
