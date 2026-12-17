import { spawn } from "node:child_process";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(require("electron"), [".", ...process.argv.slice(2)], {
  stdio: "inherit",
  env,
});
child.on("close", (code) => process.exit(code ?? 1));
