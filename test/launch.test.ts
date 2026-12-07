import assert from "node:assert/strict";
import test from "node:test";
import { launcherTarget, planLaunch, type LaunchHost } from "../src/launch.ts";

// What `npm install -g` writes for a package command on Windows.
const NPM_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  "",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  "  SET PATHEXT=%PATHEXT:;.JS;=;%",
  ")",
  "",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@acme\\agent\\bin\\agent.js" %*',
  "",
].join("\r\n");

// The older launcher format some tools still write.
const OLD_SHIM = [
  "@IF EXIST \"%~dp0\\node.exe\" (",
  "  \"%~dp0\\node.exe\"  \"%~dp0\\node_modules\\agent\\cli.mjs\" %*",
  ") ELSE (",
  "  node  \"%~dp0\\node_modules\\agent\\cli.mjs\" %*",
  ")",
].join("\r\n");

// npm's own launcher for npx, which names its script through a variable.
const NPX_SHIM = [
  ":: Created by npm, please don't edit manually.",
  "@ECHO OFF",
  "",
  "SETLOCAL",
  "",
  'SET "NODE_EXE=%~dp0\\node.exe"',
  'IF NOT EXIST "%NODE_EXE%" (',
  '  SET "NODE_EXE=node"',
  ")",
  "",
  'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
  'SET "NPX_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npx-cli.js"',
  "FOR /F \"delims=\" %%F IN ('CALL \"%NODE_EXE%\" \"%NPM_PREFIX_JS%\"') DO (",
  '  SET "NPM_PREFIX_NPX_CLI_JS=%%F\\node_modules\\npm\\bin\\npx-cli.js"',
  ")",
  'IF EXIST "%NPM_PREFIX_NPX_CLI_JS%" (',
  '  SET "NPX_CLI_JS=%NPM_PREFIX_NPX_CLI_JS%"',
  ")",
  "",
  '"%NODE_EXE%" "%NPX_CLI_JS%" %*',
  "",
].join("\r\n");

function windows(files: Record<string, string>, path: string, pathExt = ".COM;.EXE;.BAT;.CMD"): LaunchHost {
  const lower: Record<string, string> = {};
  for (const [name, body] of Object.entries(files)) lower[name.toLowerCase()] = body;
  return {
    platform: "win32",
    path,
    pathExt,
    exists: (file) => lower[file.toLowerCase()] !== undefined,
    read: (file) => {
      const body = lower[file.toLowerCase()];
      if (body === undefined) throw new Error("ENOENT");
      return body;
    },
  };
}

test("outside Windows the command is passed through untouched", () => {
  const host: LaunchHost = { platform: "linux", path: "/usr/bin", pathExt: "", exists: () => false, read: () => "" };
  assert.deepEqual(planLaunch("claude", ["-p", "a & b"], host), { command: "claude", args: ["-p", "a & b"] });
});

test("a real executable on PATH is started directly, earlier PATH folders and PATHEXT order first", () => {
  const host = windows({
    "C:\\tools\\claude.exe": "",
    "C:\\later\\claude.cmd": NPM_SHIM,
  }, "C:\\empty;C:\\tools;C:\\later");
  assert.deepEqual(planLaunch("claude", ["--resume"], host), { command: "C:\\tools\\claude.exe", args: ["--resume"] });

  // In one folder, .EXE comes before .CMD in PATHEXT, so the executable wins.
  const both = windows({ "C:\\bin\\agent.cmd": NPM_SHIM, "C:\\bin\\agent.exe": "" }, "C:\\bin");
  assert.equal(planLaunch("agent", [], both).command, "C:\\bin\\agent.exe");
});

test("an npm launcher becomes node on its script, with the arguments unchanged", () => {
  const args = ["exec", "two words", 'q"uote', "a&b", "pct%PATH%", ""];
  const host = windows({
    "C:\\npm\\agent.cmd": NPM_SHIM,
    "C:\\npm\\node_modules\\@acme\\agent\\bin\\agent.js": "",
    "C:\\node\\node.exe": "",
  }, "C:\\npm;C:\\node");
  assert.deepEqual(planLaunch("agent", args, host), {
    command: "C:\\node\\node.exe",
    args: ["C:\\npm\\node_modules\\@acme\\agent\\bin\\agent.js", ...args],
  });

  // A node.exe beside the launcher is preferred, as the launcher itself prefers it.
  const bundled = windows({
    "C:\\npm\\agent.cmd": NPM_SHIM,
    "C:\\npm\\node_modules\\@acme\\agent\\bin\\agent.js": "",
    "C:\\npm\\node.exe": "",
    "C:\\node\\node.exe": "",
  }, "C:\\npm;C:\\node");
  assert.equal(planLaunch("agent", [], bundled).command, "C:\\npm\\node.exe");
});

test("the older launcher format is read too", () => {
  assert.equal(launcherTarget(OLD_SHIM), "node_modules\\agent\\cli.mjs");
  assert.equal(launcherTarget(NPM_SHIM), "node_modules\\@acme\\agent\\bin\\agent.js");
});

test("npm's own npx launcher runs node on npx-cli.js", () => {
  assert.equal(launcherTarget(NPX_SHIM), "node_modules\\npm\\bin\\npx-cli.js");
  const host = windows({
    "C:\\nodejs\\npx.cmd": NPX_SHIM,
    "C:\\nodejs\\node.exe": "",
    "C:\\nodejs\\node_modules\\npm\\bin\\npx-cli.js": "",
  }, "C:\\nodejs");
  assert.deepEqual(planLaunch("npx", ["-y", "some-server", "a&b"], host), {
    command: "C:\\nodejs\\node.exe",
    args: ["C:\\nodejs\\node_modules\\npm\\bin\\npx-cli.js", "-y", "some-server", "a&b"],
  });
  // A variable that is set from anything but the launcher's own folder is not followed.
  assert.equal(launcherTarget('SET "X=%USERPROFILE%\\evil.js"\r\n"%NODE_EXE%" "%X%" %*'), "");
});

test("a launcher for a native program starts that program", () => {
  const shim = [
    "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0",
    '"%dp0%\\node_modules\\@acme\\agent\\bin\\agent.exe"   %*',
  ].join("\r\n");
  assert.equal(launcherTarget(shim), "node_modules\\@acme\\agent\\bin\\agent.exe");
  const host = windows({
    "C:\\npm\\agent.cmd": shim,
    "C:\\npm\\node_modules\\@acme\\agent\\bin\\agent.exe": "",
  }, "C:\\npm");
  // No node is needed, and none is on this PATH.
  assert.deepEqual(planLaunch("agent", ["-p", "a&b"], host), {
    command: "C:\\npm\\node_modules\\@acme\\agent\\bin\\agent.exe",
    args: ["-p", "a&b"],
  });
});

test("a launcher that points outside its own folder is refused", () => {
  const shim = '"%_prog%"  "%dp0%\\..\\..\\elsewhere\\run.js" %*';
  const host = windows({ "C:\\a\\b\\agent.cmd": shim, "C:\\a\\b\\..\\..\\elsewhere\\run.js": "", "C:\\a\\b\\node.exe": "" }, "C:\\a\\b");
  assert.match(planLaunch("agent", [], host).error ?? "", /batch file/);
});

test("a batch file that is not a package launcher is refused, never run", () => {
  const host = windows({ "C:\\bin\\agent.bat": "@echo off\r\nagent-real.exe %*\r\n" }, "C:\\bin");
  const plan = planLaunch("agent", ["a&b"], host);
  assert.match(plan.error ?? "", /batch file/);
  assert.equal(plan.command, "agent");
});

test("a missing command, a missing script and a missing node each say what is missing", () => {
  assert.match(planLaunch("agent", [], windows({}, "C:\\bin")).error ?? "", /not found on PATH/);

  const noScript = windows({ "C:\\npm\\agent.cmd": NPM_SHIM, "C:\\node\\node.exe": "" }, "C:\\npm;C:\\node");
  assert.match(planLaunch("agent", [], noScript).error ?? "", /does not exist/);

  const noNode = windows({
    "C:\\npm\\agent.cmd": NPM_SHIM,
    "C:\\npm\\node_modules\\@acme\\agent\\bin\\agent.js": "",
  }, "C:\\npm");
  assert.match(planLaunch("agent", [], noNode).error ?? "", /node\.exe was not found/);
});

test("a name given with a folder or an extension is not searched for on PATH", () => {
  const host = windows({ "C:\\x\\agent.exe": "", "C:\\bin\\agent.exe": "" }, "C:\\bin");
  assert.equal(planLaunch("C:\\x\\agent.exe", [], host).command, "C:\\x\\agent.exe");
  assert.equal(planLaunch("agent.exe", [], host).command, "C:\\bin\\agent.exe");
  assert.match(planLaunch("C:\\nowhere\\agent.exe", [], host).error ?? "", /not found/);
});

test("a quoted PATH entry and a trailing separator are handled", () => {
  const host = windows({ "C:\\Program Files\\agent\\agent.exe": "" }, '"C:\\Program Files\\agent\\";C:\\bin');
  assert.equal(planLaunch("agent", [], host).command, "C:\\Program Files\\agent\\agent.exe");
});
