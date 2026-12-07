import { chmodSync, existsSync } from "node:fs";
import { resolve } from "node:path";

// The npm bin is the Node-version shim; it imports dist-npm/cli.js.
const cliPath = resolve(process.cwd(), "dist-npm", "cli.js");
if (!existsSync(cliPath)) throw new Error(`missing ${cliPath}; run tsc -p tsconfig.npm.json first`);
chmodSync(resolve(process.cwd(), "npm", "vrel.cjs"), 0o755);
