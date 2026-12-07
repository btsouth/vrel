#!/usr/bin/env node
"use strict";
// Plain CommonJS on purpose: it must parse on old Node so it can say why vrel won't run there.
// The compiled CLI is ESM, and ESM loads every static import (including `tui`, which needs
// Node 24) before any of its own code could check the version.
var major = Number(String(process.versions.node).split(".")[0]);
if (!(major >= 24)) {
  var message = "vrel needs Node.js 24 or newer (found " + process.versions.node + ").";
  var hint = "Use the standalone binary instead: curl -fsSL https://vrel.dev/install.sh | sh";
  process.stderr.write(message + " " + hint + "\n");
  if (process.argv.slice(2).indexOf("--json") >= 0) {
    process.stdout.write(JSON.stringify({
      schemaVersion: 1,
      error: { code: "node_too_old", message: message, hint: hint }
    }) + "\n");
  }
  process.exit(1);
}
var path = require("path");
var url = require("url");
import(url.pathToFileURL(path.join(__dirname, "..", "dist-npm", "cli.js")).href).catch(function (error) {
  process.stderr.write("vrel: " + (error && error.message ? error.message : String(error)) + "\n");
  process.exit(1);
});
