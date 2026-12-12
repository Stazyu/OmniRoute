import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Playground (API tab): on desktop the PlaygroundStudio wrapper is `md:overflow-hidden`,
// so each tab must own its scroller. ApiTab's root had `overflow-y-auto` but no height,
// so it grew with its content and the lower half was clipped with no way to scroll.

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const apiTab = join(
  root,
  "src",
  "app",
  "(dashboard)",
  "dashboard",
  "playground",
  "components",
  "tabs",
  "ApiTab.tsx"
);

test("ApiTab root is a full-height scroller", () => {
  const src = readFileSync(apiTab, "utf8");
  const rootClass = src.match(/<div className="(h-full space-y-5[^"]*)"/)?.[1] ?? "";
  assert.match(rootClass, /\bh-full\b/);
  assert.match(rootClass, /\boverflow-y-auto\b/);
});
