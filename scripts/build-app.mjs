import { cp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
const electronApp = resolve(dirname(createRequire(import.meta.url)("electron")), "../..");
const pkg = JSON.parse(await readFile("package.json", "utf8"));
const output = "dist/Cindy Status.app";
await rm(output, { recursive: true, force: true });
await cp(electronApp, output, {
  recursive: true,
  verbatimSymlinks: true,
});
const resources = `${output}/Contents/Resources/app`;
await mkdir(`${resources}/dist`, { recursive: true });
for (const name of [
  "main.cjs",
  "preload.cjs",
  "renderer.js",
  "index.html",
  "style.css",
  "agent-island",
])
  await cp(`dist/${name}`, `${resources}/dist/${name}`);
await writeFile(
  `${resources}/package.json`,
  JSON.stringify({
    name: pkg.name,
    version: pkg.version,
    main: "dist/main.cjs",
  }),
);
for (const name of ["LICENSE", "NOTICE"])
  await cp(name, `${resources}/${name}`);
for (const name of ["ANTIGRAVITY.md", "UPSTREAM.md"])
  await cp(`docs/${name}`, `${resources}/docs/${name}`);
for (const name of ["LICENSE", "LICENSES.chromium.html"])
  await cp(`node_modules/electron/dist/${name}`, `${resources}/docs/electron/${name}`);
await cp("assets/icon.icns", `${output}/Contents/Resources/icon.icns`);
await rm(`${output}/Contents/Resources/electron.icns`, { force: true });
const plist = `${output}/Contents/Info.plist`;
for (const [key, value] of Object.entries({
  CFBundleName: "Cindy Status",
  CFBundleDisplayName: "Cindy Status",
  CFBundleIconFile: "icon.icns",
  CFBundleIdentifier: "app.cindy-status.monitor",
  CFBundleShortVersionString: pkg.version,
  CFBundleVersion: pkg.buildVersion,
  NSHumanReadableCopyright:
    "Based on Cindy, Copyright 2026 XD Inc.; Apache-2.0",
})) {
  try {
    execFileSync("/usr/libexec/PlistBuddy", [
      "-c",
      `Set :${key} ${value}`,
      plist,
    ]);
  } catch {
    execFileSync("/usr/libexec/PlistBuddy", [
      "-c",
      `Add :${key} string ${value}`,
      plist,
    ]);
  }
}
execFileSync("codesign", ["--force", "--deep", "--sign", "-", output], {
  stdio: "inherit",
});
console.log(`Built ${output} (${pkg.buildVersion})`);
