import { build } from "esbuild";
import { mkdir, copyFile, stat } from "node:fs/promises";
import { execFileSync } from "node:child_process";
await mkdir("dist", { recursive: true });
for (const entry of ["main", "preload"])
  await build({
    entryPoints: [`src/${entry}.ts`],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: `dist/${entry}.cjs`,
    external: ["electron"],
  });
await build({
  entryPoints: ["src/renderer.ts"],
  bundle: true,
  platform: "browser",
  outfile: "dist/renderer.js",
});
for (const file of ["index.html", "style.css"])
  await copyFile(`src/${file}`, `dist/${file}`);
if (process.platform === "darwin") {
  const input = await stat("native/agent-island.swift");
  let output;
  try {
    output = await stat("dist/agent-island");
  } catch {}
  if (!output || output.mtimeMs < input.mtimeMs)
    execFileSync(
      "swiftc",
      ["-O", "native/agent-island.swift", "-o", "dist/agent-island"],
      { stdio: "inherit" },
    );
}
