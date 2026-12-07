import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { manifest } from "../manifest.ts";

// Claim words the packaged function does not back, plus words public copy must not use.
const REMOVED_CLAIMS = [
  "bidirectional", "Maker-Checker", "MC-gated", "Ridge", "Pathmaker", "ticket lifecycle", "OAuth 2.0", "Stack tables", "outbound ticket",
];
const BANNED = ["coming soon", "product", "honest", "W" + "2", "W" + "6", "§", "ce" + "ment", "Anchor-class"];

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const openapi = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");

const freeText: Record<string, string> = {
  "manifest.description": manifest.description,
  "listing.tagline": manifest.listing?.tagline ?? "",
  "listing.description": manifest.listing?.description ?? "",
  "listing.keywords": (manifest.listing?.keywords ?? []).join(" "),
  "listing.categories": (manifest.listing?.categories_secondary ?? []).join(" "),
  "feature_flags": (manifest.feature_flags ?? []).map((f) => f.description).join("\n"),
  "package.description": pkg.description,
  "openapi.yaml": openapi,
};

describe("public listing states only what the extension serves", () => {
  test("tagline is at most 64 characters", () => {
    expect((manifest.listing?.tagline ?? "x".repeat(999)).length).toBeLessThanOrEqual(64);
  });

  test("documentation_url is the docs folder of this extension's repository", () => {
    expect((manifest.listing as { documentation_url?: string } | undefined)?.documentation_url).toBe(`https://github.com/k9o-community/k9o-${manifest.slug}/docs/`);
  });

  for (const [where, text] of Object.entries(freeText)) {
    test(`${where}: no removed claim and no banned word`, () => {
      const lower = text.toLowerCase();
      for (const w of [...REMOVED_CLAIMS, ...BANNED]) expect([w, new RegExp(`(?<![\\w-])${w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`).test(lower)]).toEqual([w, false]);
    });
  }

  test("every openapi operation except the webhook says no handler is registered", () => {
    const served = new Set(["/zendesk"]);
    const blocks = openapi.split(/\n(?=  \/)/).slice(1);
    expect(blocks.length).toBeGreaterThan(2);
    for (const b of blocks) {
      const path = b.slice(2, b.indexOf(":"));
      if (served.has(path)) expect(b).not.toContain("No handler is registered for this operation.");
      else expect([path, b.includes("No handler is registered for this operation.")]).toEqual([path, true]);
    }
  });

  test("no listing text or openapi text carries status language", () => {
    for (const [where, text] of Object.entries(freeText)) {
      for (const re of [/not served/i, /this release/i, /later release/i, /coming soon/i, /declared and not/i]) expect([where, re.source, re.test(text)]).toEqual([where, re.source, false]);
    }
    expect(/\byet\b/i.test(manifest.listing?.description ?? "")).toBe(false);
  });

  test("versions agree across manifest, package and the listing's own files", () => {
    expect(pkg.version).toBe(manifest.version);
  });
});
