import { existsSync, readFileSync } from "node:fs";

/** How to start a wrapped agent: the executable and its arguments, or why it cannot be started. */
export interface LaunchPlan {
  command: string;
  args: string[];
  /** Set when the agent cannot be started; `command` is then the name that was asked for. */
  error?: string;
}

export interface LaunchHost {
  platform: string;
  path: string;
  pathExt: string;
  exists: (file: string) => boolean;
  read: (file: string) => string;
}

function hostFromProcess(): LaunchHost {
  return {
    platform: process.platform,
    path: process.env.PATH ?? process.env.Path ?? "",
    pathExt: process.env.PATHEXT ?? "",
    exists: (file) => existsSync(file),
    read: (file) => readFileSync(file, "utf8"),
  };
}

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

function winJoin(dir: string, name: string): string {
  if (dir.endsWith("\\") || dir.endsWith("/")) return dir + name;
  return `${dir}\\${name}`;
}

function winDirname(file: string): string {
  const cut = Math.max(file.lastIndexOf("\\"), file.lastIndexOf("/"));
  return cut < 0 ? "." : file.slice(0, cut);
}

function extensionOf(file: string): string {
  const base = file.slice(Math.max(file.lastIndexOf("\\"), file.lastIndexOf("/")) + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot).toLowerCase();
}

/** The first match for `name` on PATH, trying each PATHEXT extension in order, as Windows does. */
function findOnWindowsPath(name: string, host: LaunchHost): string {
  const hasDir = name.includes("\\") || name.includes("/");
  const extensions = (host.pathExt || DEFAULT_PATHEXT).split(";").map((e) => e.trim()).filter((e) => e.startsWith("."));
  const names = extensionOf(name) ? [name] : extensions.map((ext) => name + ext.toLowerCase());
  const dirs = hasDir ? [""] : host.path.split(";").map((d) => d.trim().replace(/^"|"$/g, "")).filter((d) => d.length > 0);
  for (const dir of dirs) {
    for (const candidate of names) {
      const file = dir ? winJoin(dir, candidate) : candidate;
      if (host.exists(file)) return file;
    }
  }
  return "";
}

/**
 * What a package launcher runs. npm, pnpm and yarn install a package's command on Windows as a
 * small batch file that ends by running node on a script beside it, for example
 *   "%_prog%"  "%dp0%\node_modules\@scope\pkg\bin\cli.js" %*
 * A package that ships a native program gets a launcher that runs it directly:
 *   "%dp0%\node_modules\@scope\pkg\bin\tool.exe"   %*
 * npm's own `npm.cmd` and `npx.cmd` name the script through a variable instead:
 *   SET "NPX_CLI_JS=%~dp0\node_modules\npm\bin\npx-cli.js"
 *   "%NODE_EXE%" "%NPX_CLI_JS%" %*
 * Returns the script or program, relative to the launcher's folder, or "" for any other batch file.
 */
export function launcherTarget(source: string): string {
  const script = /"%(?:~dp0|dp0%)\\?([^"%]+\.(?:js|cjs|mjs))"\s+%\*/i.exec(source);
  if (script) return script[1]!;
  const program = /^@?\s*"%(?:~dp0|dp0%)\\?([^"%]+\.exe)"\s+%\*\s*$/im.exec(source);
  if (program) return program[1]!;
  const viaVariable = /"%\w+%"\s+"%(\w+)%"\s+%\*/.exec(source);
  if (!viaVariable) return "";
  const variable = viaVariable[1]!.toLowerCase();
  for (const line of source.split(/\r?\n/)) {
    const set = /^\s*SET\s+"(\w+)=%~dp0\\?([^"%]+\.(?:js|cjs|mjs))"\s*$/i.exec(line);
    if (set && set[1]!.toLowerCase() === variable) return set[2]!;
  }
  return "";
}

/**
 * Decide how to start `name` with `args`.
 *
 * Everywhere but Windows the name goes to the system as it is. On Windows a command on PATH is
 * either a real executable, which is started directly, or a batch launcher. A batch file is
 * never started: it would run through cmd.exe, which re-reads the arguments and treats `&`, `|`
 * and `%` in them as its own syntax. For the launchers package managers write, vrel starts what
 * the launcher would (node on its script, or its native program) with the arguments untouched.
 */
export function planLaunch(name: string, args: string[], host: LaunchHost = hostFromProcess()): LaunchPlan {
  if (host.platform !== "win32") return { command: name, args };

  const found = findOnWindowsPath(name, host);
  if (!found) {
    return { command: name, args, error: `'${name}' was not found on PATH.` };
  }
  const ext = extensionOf(found);
  if (ext !== ".cmd" && ext !== ".bat") return { command: found, args };

  let target = "";
  try {
    target = launcherTarget(host.read(found));
  } catch {
    target = "";
  }
  // A path that climbs out of the launcher's folder is not something a package manager writes.
  if (!target || target.split(/[\\/]/).includes("..")) {
    return {
      command: name,
      args,
      error: `'${found}' is a batch file, and vrel does not run batch files because cmd.exe would re-read the arguments.`,
    };
  }
  const dir = winDirname(found);
  const targetPath = winJoin(dir, target);
  if (!host.exists(targetPath)) {
    return { command: name, args, error: `'${found}' points at '${targetPath}', which does not exist.` };
  }
  if (extensionOf(targetPath) === ".exe") return { command: targetPath, args };
  const bundledNode = winJoin(dir, "node.exe");
  const node = host.exists(bundledNode) ? bundledNode : findOnWindowsPath("node.exe", host);
  if (!node) {
    return { command: name, args, error: `'${found}' needs Node.js, and node.exe was not found on PATH.` };
  }
  return { command: node, args: [targetPath, ...args] };
}
