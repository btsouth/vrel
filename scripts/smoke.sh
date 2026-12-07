#!/usr/bin/env bash
# Smoke-test a built vrel executable: headless JSON, MCP handshake, and the TUI in a pseudo-terminal.
# Usage: scripts/smoke.sh <path-to-vrel>
set -euo pipefail

bin=${1:?usage: scripts/smoke.sh <path-to-vrel>}
case "$bin" in
    /*) ;;
    *) bin="$PWD/$bin" ;;
esac
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

# An empty home, so the checks do not depend on the sessions of whoever runs them.
export HOME="$work/home" USERPROFILE="$work/home" CLAUDE_CONFIG_DIR= CODEX_HOME= GEMINI_HOME= NO_COLOR=1
mkdir -p "$HOME"

"$bin" --version
"$bin" doctor --help > /dev/null
"$bin" --version --json > "$work/version.json"
"$bin" inspect demo > "$work/inspect.json"
# With no sessions, bare inspect fails like `inspect latest`: a no_sessions error and exit 1.
set +e
"$bin" inspect --json > "$work/inspect-bare.json" 2> "$work/inspect-bare.err"
bare_exit=$?
set -e
[ "$bare_exit" = 1 ] || { echo "smoke: bare inspect with no sessions must exit 1, got $bare_exit" >&2; exit 1; }
grep -q '"no_sessions"' "$work/inspect-bare.json" || { echo "smoke: bare inspect did not report no_sessions" >&2; exit 1; }
"$bin" doctor --days 1 --json > "$work/doctor.json"
"$bin" sessions > "$work/sessions.json"
case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*) windows=1 ;;
    *) windows=0 ;;
esac
# The MCP server reaches the TUI over a Unix socket, so Windows refuses it with a clear error.
if [ "$windows" = 0 ]; then
    printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | "$bin" mcp > "$work/mcp.json"
else
    "$bin" mcp < /dev/null > /dev/null 2> "$work/mcp.err" && { echo "smoke: vrel mcp must fail on Windows" >&2; exit 1; }
    grep -q "not available on Windows" "$work/mcp.err" || { echo "smoke: vrel mcp did not explain itself on Windows" >&2; exit 1; }
    printf '%s\n' '{"result":{"tools":[{"name":"act"},{"name":"snapshot"}]}}' > "$work/mcp.json"
fi

set +e
"$bin" doctor --no-such-flag --json > "$work/error.json" 2> /dev/null
usage_exit=$?
# The way an agent runs it: no terminal on stdin, a pipe on stdout.
"$bin" demo < /dev/null 2> /dev/null | cat > /dev/null
notty_exit=${PIPESTATUS[0]}
set -e
[ "$usage_exit" = 2 ] || { echo "smoke: an unknown flag must exit 2, got $usage_exit" >&2; exit 1; }
[ "$notty_exit" = 2 ] || { echo "smoke: the TUI without a terminal must exit 2, got $notty_exit" >&2; exit 1; }

WORK="$work" node -e '
const fs = require("node:fs");
const read = (name) => JSON.parse(fs.readFileSync(process.env.WORK + "/" + name, "utf8"));
const fail = (message) => { console.error("smoke: " + message); process.exit(1); };
for (const name of ["inspect.json"]) {
  const inspect = read(name);
  if (inspect.schemaVersion !== 1 || !inspect.session || inspect.session.demo !== true) fail(name + ": not the demo inspect report");
  if (!Array.isArray(inspect.cacheBusts) || !inspect.cacheBusts.length) fail(name + ": inspect demo has no cache bust");
}
const version = read("version.json");
if (version.schemaVersion !== 1 || typeof version.version !== "string") fail("version JSON shape");
const doctor = read("doctor.json");
if (doctor.schemaVersion !== 1 || !Array.isArray(doctor.findings) || doctor.sessionCount !== 0) fail("doctor JSON shape");
const sessions = read("sessions.json");
if (sessions.schemaVersion !== 1 || !Array.isArray(sessions.sessions)) fail("sessions JSON shape");
const tools = read("mcp.json").result.tools.map((tool) => tool.name).sort().join(",");
if (tools !== "act,snapshot") fail("mcp tools/list returned " + tools);
const error = read("error.json").error;
if (!error || error.code !== "unknown_flag") fail("JSON error object");
'

# The TUI itself, in a pseudo-terminal: it must draw the demo session and quit on q.
case "$(uname -s)" in
    Linux)
        (sleep 3; printf q) | script -qec "stty rows 33 cols 122; '$bin' demo" /dev/null > "$work/tui.out"
        ;;
    Darwin)
        (sleep 3; printf q) | script -q /dev/null sh -c "stty rows 33 cols 122; '$bin' demo" > "$work/tui.out"
        ;;
    *)
        echo "smoke: TUI check skipped on $(uname -s)"
        echo "smoke: ok"
        exit 0
        ;;
esac
grep -aq "TURNS" "$work/tui.out" || { echo "smoke: the TUI did not draw the demo session" >&2; exit 1; }
echo "smoke: ok"
