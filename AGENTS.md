# AGENTS.md

Instructions for coding agents working in this repository. Humans are welcome too.

## What vrel is

vrel is a debugger for coding agent sessions. It reads the session transcripts that
Claude Code, Codex CLI and Gemini CLI / Antigravity already write to disk and reports why
tokens were wasted: which turn broke the prompt cache and what caused it, which tool calls
failed or looped, and which threads are close to their context window. It has a terminal UI
(Fleet, Session, Audit) and a headless CLI with JSON output.

It is written in TypeScript on [tui](https://github.com/vercel-labs/tui), ships to npm for
`npx vreldev`, and compiles to a standalone native binary with
[scriptc](https://github.com/vercel-labs/scriptc).

## Commands

```sh
npm ci                 # install (Node.js 24+)
npx tsc --noEmit       # typecheck; must be clean
npm test               # node --test over test/*.test.ts; must be green
node src/cli.ts demo   # run the TUI from source (needs a real terminal)
node src/cli.ts doctor --days 1 --json   # run the headless CLI from source
npm run build:npm      # compile to dist-npm/ for the npm package
npm run build          # compile the native binary to dist/vrel (needs a scriptc-compatible linker)
```

Locally, run the typecheck and the test files for what you changed
(`node --test test/<name>.test.ts`). The `check` job in `.github/workflows/ci.yml` runs the
typecheck and the full `npm test` on every push and pull request. A change to `src/ui` should
also be looked at: `createTestApp` from `tui` renders the app without a terminal, and
`test/ui.test.ts` shows how to press keys and read the screen back as text.

## Layout

| Path | What lives there |
| --- | --- |
| `src/cli.ts` | Argument parsing, help, and every subcommand's entry point. |
| `src/sessions.ts` | Finds transcripts on disk and parses each agent's format into the shared `Turn` model. |
| `src/types.ts` | The shared model: `Turn`, `Span`, `CacheAutopsy`, `VrelStore`. |
| `src/cache-diff.ts` | Decides whether a turn is a cache bust and what caused it. |
| `src/context.ts` | Where the context went: splits each request's measured growth into blocks by source, and reports composition, input by source, heaviest items and start-up context. |
| `src/insight.ts` | Derived views of a session: turn summaries, errors, retry loops, events, the handoff. |
| `src/stats.ts` | Aggregates across turns and sessions; `doctor` and `stats` reports. |
| `src/inspect.ts` | Headless JSON for one session (`vrel inspect`). |
| `src/pricing.ts` | Per-model token prices and context windows, used for estimates only. |
| `src/bundle.ts` | `.vrel.json` export and import, and secret redaction. |
| `src/proxy.ts`, `src/sse-parser.ts`, `src/mcp-wrap.ts` | Live wire capture: local reverse proxy, stream parsing, MCP stdio wrapper. |
| `src/ui/` | The TUI. `app.ts` wires tabs and keys; `overview.ts` is Fleet, `session.ts` Session, `audit.ts` Audit; `surface.ts` draws the pixel surfaces. |
| `src/demo-data.ts` | The built-in demo trace. Synthetic. |
| `test/` | `node --test` suites. Fixtures are built in temp dirs, never read from the real home. |
| `scripts/render-media.ts` | Renders the README screenshots, GIF and launch video from the demo. |
| `site/` | The static site at vrel.dev, including `install.sh` and `llms.txt`. |
| `skills/vrel/` | The agent skill that teaches an agent to run vrel and act on its output. |

## Rules that are easy to break

1. **Name a cause only with evidence.** vrel's whole claim is that it says why a cache bust
   happened. `src/cache-diff.ts` may name a cause only when the transcript or wire capture
   shows it directly (an idle gap at least as long as the cache lifetime the transcript
   recorded, a model change, a compaction marker, a changed tool list in a captured request, a
   reason the API's cache diagnostics recorded). Anything else is reported as unknown. Never widen
   a heuristic to make more busts look explained. A difference is never a detector: a turn is a
   bust only when its cache read dropped below half of its baseline's measured hit, and when
   models take turns the baseline is the same model's last call. The order in which causes
   outrank each other is written down in `analyzeCacheAutopsy`. Failures follow the same rule: an exit
   that answers the command's question (`isAnswerExit` in `src/insight.ts`) is not a failure, and
   a retry loop is the same call failing back to back. Keep both rules small and explicit. The same holds for sizes in `src/context.ts`: a request's total and its growth
   come from usage and are measured; the split inside one request is estimated from text length
   and must be labelled as an estimate. Growth vrel cannot attribute is `other`, not spread
   over the nearest category.
2. **Tokens first.** The people using vrel are mostly on subscriptions. Reports and the TUI
   speak in tokens by default. Dollar figures are estimates of API-equivalent cost, are always
   labelled as estimates, and appear only behind `--usd` or the `$` key.
3. **Everything the TUI shows is reachable headlessly.** If you add something to a tab, add it
   to `vrel inspect` or `vrel doctor --json` too.
4. **JSON output is an API.** Every JSON document starts with `schemaVersion`. Adding a field is
   fine. Renaming or removing one, or changing its meaning, needs a version bump and a note in
   the README.
5. **Redact before text leaves the process.** Anything that came from a transcript and is
   printed, copied or exported goes through `redactSecrets` in `src/bundle.ts`. `--share`
   output is stricter still: it is built from an allowlist and must contain no paths, project
   names, prompts, commands or error text.
6. **No real session data in the repo.** Tests, fixtures, demo data, screenshots and docs use
   synthetic content only.
7. **No new runtime dependencies.** `tui` is the only one. Flag parsing, JSON scanning and
   formatting are hand-written on purpose, to keep the binary small and the code compilable
   by scriptc.
8. **Stay scriptc-compatible in `src/`.** scriptc compiles a strict subset of TypeScript ahead
   of time: no `eval`, no dynamic `import()`, no reliance on property enumeration order of
   dynamic objects. CI builds the native binary, so a construct scriptc rejects fails the build.
9. **No network calls.** vrel talks to the network only in the wire-capture commands, where it
   forwards the agent's own requests to the provider it was already calling. There is no
   telemetry and no update check.

## Recipes

### Support another agent's transcripts
1. In `src/sessions.ts`, add the agent's session directory to `discoverLocalSessions` and give
   it a `kind`.
2. Add a loader that turns the file into `Turn[]`: one turn per model request, with token
   usage (`cachedTokens`, `uncachedInputTokens`, `outputTokens`), timestamps, tool calls as
   `messages` with `toolName`/`toolArgs`/`toolResult`, and tool spans with `status: "error"`
   on failures.
3. Add the models to `src/pricing.ts` (prices and context window) so estimates and context
   percentages work.
4. Add a fixture-based test in `test/sessions.test.ts` next to the existing loaders.

### Add a cache-bust cause
1. Add the cause to the `BustCause` union in `src/insight.ts`, with its title and fix text.
2. Detect it in `src/cache-diff.ts` (or where the transcript loader has the evidence) and set
   the structured `cause` on the `CacheAutopsy`.
3. Add tests for the positive case and for the nearest negative case.

### Add a CLI command or flag
1. Add it in `src/cli.ts` with its own `--help` text, examples and exit codes
   (0 success, 1 runtime failure, 2 usage error).
2. If it prints JSON, start the object with `schemaVersion` and cover the shape in
   `test/cli.test.ts`.
3. Document it in `README.md` and in `skills/vrel/SKILL.md` if an agent would use it.

## Style

- Match the surrounding code. Comments explain constraints the code cannot show, not what the
  next line does.
- User-facing text is plain and specific. No marketing language in the UI or in help text.
- Commit messages: one short imperative summary line, then a body only if the why is not obvious.

## Releases

Before tagging `vX.Y.Z`, write `release-notes/vX.Y.Z.md` for the people who use vrel (what was fixed or
changed, then the install block) and commit it. The release workflow publishes that file as the release
notes and refuses to start without it; notes generated from PR titles are never published.

Tags matching `v*` run `.github/workflows/release.yml`, which builds and smoke-tests the
binary on five targets, writes `SHA256SUMS.txt` and publishes a GitHub Release. `site/install.sh`
installs from the latest release and verifies the checksum. The npm package is published
separately with `npm publish`, which runs the tests first.
