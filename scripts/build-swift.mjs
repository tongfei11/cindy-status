import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { PROVIDERS } from "../src/providers.ts";
import { providerLogoSvg } from "../src/providerLogos.ts";

const pkg = JSON.parse(await readFile("package.json", "utf8"));
const app = process.argv.includes("--staging") ? "dist/swift/Cindy Status Swift.app" : "dist/Cindy Status Swift.app";
const resources = app + "/Contents/Resources";
await mkdir("dist/swift", { recursive: true });
await copyFile("native/agent-island.swift", "dist/swift/main.swift");
execFileSync("swiftc", [
  "-O", "-D", "CINDY_NATIVE", "dist/swift/main.swift",
  ...(await readdir("native/status")).filter(f => f.endsWith(".swift")).sort().map(f => "native/status/" + f),
  "-o", "dist/swift/CindyStatus",
], { stdio: "inherit" });
await rm(app, { recursive: true, force: true });
await mkdir(resources, { recursive: true });
await mkdir(app + "/Contents/MacOS");
await copyFile("dist/swift/CindyStatus", app + "/Contents/MacOS/CindyStatus");
await copyFile("assets/icon.icns", resources + "/icon.icns");
for (const file of ["LICENSE", "NOTICE", "docs/UPSTREAM.md"])
  await copyFile(file, resources + "/" + file.split("/").pop());
const logos = Object.fromEntries([...PROVIDERS.map(p => p.id), "workbuddy", "codebuddy", "?"].map(id =>
  [id, providerLogoSvg(id, "#F3F4F6", undefined, true)]));
await writeFile(resources + "/logos.json", JSON.stringify(logos));
const services = Object.fromEntries(PROVIDERS.map(({id, name, dashboard}) => [id, {name, dashboard}]));
await writeFile(resources + "/services.json", JSON.stringify(services));
const info = {
  CFBundleIdentifier: "app.cindystatus.swift",
  CFBundleExecutable: "CindyStatus",
  CFBundleName: "Cindy Status Swift",
  CFBundleIconFile: "icon.icns",
  CFBundlePackageType: "APPL",
  CFBundleShortVersionString: pkg.version,
  CFBundleVersion: pkg.buildVersion,
  LSUIElement: true,
  NSLocalNetworkUsageDescription: "设备桥接使用本地网络连接已配对的设备。",
  NSHighResolutionCapable: true,
};
execFileSync("plutil", ["-convert", "xml1", "-o", app + "/Contents/Info.plist", "-"], { input: JSON.stringify(info) });
execFileSync("codesign", ["--force", "--sign", "-", app], { stdio: "inherit" });
console.log(app);
