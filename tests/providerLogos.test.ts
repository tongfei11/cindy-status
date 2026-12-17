import test from "node:test";
import assert from "node:assert/strict";
import { PROVIDERS } from "../src/providers.js";
import { providerLogoSvg } from "../src/providerLogos.js";

test("all providers render dedicated SVG icons without letter fallback", () => {
  for (const provider of PROVIDERS) {
    const svg = providerLogoSvg(provider.id);
    assert.match(svg, /^<svg[^>]+viewBox="0 0 28 28"/);
    assert.doesNotMatch(svg, /<\/text>(?!.*circle)/);
  }
});

test("Magpie provider icons are embedded and marked colored", () => {
  for (const id of [
    "kiro",
    "qoder",
    "qoder-cn",
    "loomy",
    "qwenwork",
    "doubao",
    "muse-web",
    "ai-studio",
  ] as const) {
    const svg = providerLogoSvg(id);
    assert.match(svg, /cindy-color="true"/);
    assert.ok(svg.length > 350);
  }
});

test("account badges render colored numbers at the icon corner and preserve color", () => {
  const svg = providerLogoSvg("codex", "#E5E7EB", 3);
  assert.match(svg, /cindy-color="true"/);
  assert.match(svg, /<circle cx="22\.5" cy="22\.5" r="5\.5" fill="#f97316"/);
  assert.match(svg, />3<\/text>/);
});
