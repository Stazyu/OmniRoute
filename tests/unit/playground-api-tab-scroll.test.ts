import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Playground (API tab): the API tab and Config pane expand to their natural height
// without inner scrollbars so the outer dashboard shell owns vertical scrolling,
// while Chat/Compare/Build remain bounded.

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const playgroundDir = join(root, "src", "app", "(dashboard)", "dashboard", "playground");
const apiTab = join(playgroundDir, "components", "tabs", "ApiTab.tsx");
const studio = join(playgroundDir, "PlaygroundStudio.tsx");
const configPane = join(playgroundDir, "components", "StudioConfigPane.tsx");

test("ApiTab root flows naturally without an inner scroller", () => {
  const src = readFileSync(apiTab, "utf8");
  const rootClass = src.match(/<div className="([^"]*space-y-5[^"]*)"/)?.[1] ?? "";
  assert.ok(rootClass.length > 0, "ApiTab root wrapper className should exist");
  assert.doesNotMatch(rootClass, /\bh-full\b/);
  assert.doesNotMatch(rootClass, /\boverflow-y-auto\b/);
});

test("PlaygroundStudio removes height/overflow traps for API tab and passes flowScroll", () => {
  const src = readFileSync(studio, "utf8");
  assert.match(src, /const isFlowScrollTab = effectiveTab === "api";/);
  assert.match(src, /flowScroll=\{isFlowScrollTab\}/);
  assert.match(src, /isFlowScrollTab \? "min-h-full gap-0 pb-6"/);
  assert.match(src, /isFlowScrollTab\s*\?\s*"min-w-0 flex-1"/);
});

test("StudioConfigPane drops inner scroll and mobile max-height when flowScroll is enabled", () => {
  const src = readFileSync(configPane, "utf8");
  assert.match(src, /flowScroll\?: boolean;/);
  const flowBranch = src.match(/flowScroll\s*\?\s*"([^"]+)"\s*:\s*"([^"]+)"/)?.[1] ?? "";
  assert.ok(flowBranch.length > 0, "StudioConfigPane flowScroll branch should exist");
  assert.doesNotMatch(flowBranch, /\boverflow-y-auto\b/);
  assert.doesNotMatch(flowBranch, /\bmax-h-\[45vh\]\b/);
});
