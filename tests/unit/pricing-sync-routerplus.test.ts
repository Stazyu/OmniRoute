import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// RouterPlus pricing sync source: per-model prices from
// https://app.routerplus.com/api/models.json (USD per 1M tokens, no auth).
// The catalog lists every provider of a model with its own price; RouterPlus
// routes to the cheapest deployment by default, so the cheapest priced provider
// is the rate stored. `reported_cost` rows bill per image/second/request and
// carry micro-dollar sentinels in the token fields, so they stay unpriced.

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-pricing-sync-rp-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const pricingSync = await import("../../src/lib/pricingSync.ts");
const settings = await import("../../src/lib/db/settings/pricing.ts");
const { resolvePricingRow } = await import("../../src/lib/usage/costCalculator.ts");
const { pricingSyncSourceSchema, pricingSyncRequestSchema } =
  await import("../../src/shared/validation/schemas/pricing.ts");

const originalFetch = globalThis.fetch;

function price(overrides: Record<string, unknown> = {}) {
  return { prompt: "1", cached_prompt: "0.1", completion: "5", ...overrides };
}

function model(id: string, providers: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    id,
    pricing_usd_per_million: providers[0]
      ? (providers[0] as { pricing_usd_per_million?: unknown }).pricing_usd_per_million
      : undefined,
    providers,
    ...overrides,
  };
}

function fixture() {
  return {
    gateway: "https://api.routerplus.com/v1",
    docs: "https://app.routerplus.com/docs",
    models: [
      // Two providers, the second cheaper by input+output: cheapest wins.
      model("z-ai/glm-5.3-flash", [
        {
          id: "morphllm",
          pricing_usd_per_million: price({
            prompt: "0.18",
            cached_prompt: "0.036",
            cache_write: "0",
            completion: "0.6",
          }),
        },
        {
          id: "wafer",
          pricing_usd_per_million: price({
            prompt: "0.05",
            cached_prompt: "0.03",
            completion: "0.2",
          }),
        },
      ]),
      // Only the model-level price is present.
      {
        id: "claude-haiku-4-5",
        providers: [],
        pricing_usd_per_million: price({
          prompt: "1",
          cached_prompt: "0.1",
          cache_write: "1.25",
          completion: "5",
        }),
      },
      // Declared 0/0: RouterPlus's own free decision model.
      model("routerplus/decider-2b", [
        {
          id: "routerplus",
          pricing_usd_per_million: { prompt: "0", cached_prompt: "0", completion: "0" },
        },
      ]),
      // Billed at the provider's reported cost: token fields are micro-dollar
      // sentinels, the real price lives in price_card (per image/second/request).
      {
        id: "bitdeer/seedream-5.0-lite",
        billing: "reported_cost",
        price_card: [{ unit: "image", cost_usd: "0.035", billable: "output_image" }],
        pricing_usd_per_million: { prompt: "0", completion: "1" },
        providers: [{ id: "bitdeer-media" }],
      },
      // Malformed rows must be skipped, never turned into invented prices.
      model("negative", [{ id: "x", pricing_usd_per_million: { prompt: "-1", completion: "1" } }]),
      model("missing-output", [{ id: "x", pricing_usd_per_million: { prompt: "1" } }]),
      { id: "", pricing_usd_per_million: { prompt: "1", completion: "1" } },
      "not-a-model",
    ],
  };
}

test.after(() => {
  globalThis.fetch = originalFetch;
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("routerplus is an accepted sync source in the request schema", () => {
  assert.equal(pricingSyncSourceSchema.safeParse("routerplus").success, true);
  assert.equal(pricingSyncSourceSchema.safeParse("litellm").success, true);
  assert.equal(pricingSyncRequestSchema.safeParse({ sources: ["routerplus"] }).success, true);
});

test("the default sync sources include routerplus alongside litellm", () => {
  const sources = pricingSync.getSyncStatus().sources;
  assert.ok(sources.includes("litellm"), `litellm missing from ${JSON.stringify(sources)}`);
  assert.ok(sources.includes("routerplus"), `routerplus missing from ${JSON.stringify(sources)}`);
});

test("transformRouterPlusPrices keeps the cheapest provider, USD per 1M, skips reported_cost rows", () => {
  const out = pricingSync.transformRouterPlusPrices(fixture());
  assert.deepEqual(Object.keys(out), ["routerplus"]);
  assert.deepEqual(out.routerplus["z-ai/glm-5.3-flash"], {
    input: 0.05,
    output: 0.2,
    cached: 0.03,
  });
  assert.deepEqual(out.routerplus["claude-haiku-4-5"], {
    input: 1,
    output: 5,
    cached: 0.1,
    cache_creation: 1.25,
  });
  // Declared 0/0 is a real free model, not a missing price.
  assert.deepEqual(out.routerplus["routerplus/decider-2b"], { input: 0, output: 0, cached: 0 });
  assert.equal(out.routerplus["bitdeer/seedream-5.0-lite"], undefined);
  assert.equal(out.routerplus.negative, undefined);
  assert.equal(out.routerplus["missing-output"], undefined);
  assert.equal(out.routerplus[""], undefined);
});

test("transformRouterPlusPrices keeps a declared zero cache_write and rejects bad shapes", () => {
  const out = pricingSync.transformRouterPlusPrices({
    models: [
      {
        id: "z-ai/glm-5.2",
        providers: [
          {
            id: "morphllm",
            pricing_usd_per_million: {
              prompt: "1.4",
              cached_prompt: "0.26",
              cache_write: "0",
              completion: "4.4",
            },
          },
        ],
      },
    ],
  });
  assert.equal(out.routerplus["z-ai/glm-5.2"].cache_creation, 0);

  assert.throws(() => pricingSync.transformRouterPlusPrices({ nope: true }), /RouterPlus/);
  assert.throws(() => pricingSync.transformRouterPlusPrices(null), /RouterPlus/);
  // A catalog whose only rows are reported_cost has no token price to store.
  assert.throws(
    () =>
      pricingSync.transformRouterPlusPrices({
        models: [
          {
            id: "video/model",
            billing: "reported_cost",
            pricing_usd_per_million: { prompt: "0", completion: "1" },
          },
        ],
      }),
    /RouterPlus/
  );
});

test("sync from routerplus stores prices under the provider alias and user overrides win", async () => {
  let requestedUrl = "";
  globalThis.fetch = (async (url: string | URL | Request) => {
    requestedUrl = String(url);
    return new Response(JSON.stringify(fixture()), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const result = await pricingSync.syncPricingFromSources({ sources: ["routerplus"] });
  assert.equal(result.success, true, result.error);
  assert.equal(requestedUrl, "https://app.routerplus.com/api/models.json");
  assert.equal(result.modelCount, 3);

  const row = await settings.getPricingForModel("routerplus", "z-ai/glm-5.3-flash");
  assert.equal(row?.input, 0.05);
  assert.equal(row?.output, 0.2);
  // Nested model ids resolve through the cost calculator's exact id first.
  const viaCost = await resolvePricingRow("routerplus", "z-ai/glm-5.3-flash");
  assert.equal(viaCost?.input, 0.05);

  // A user-set price always wins over the synced one.
  await settings.updatePricing({
    routerplus: { "claude-haiku-4-5": { input: 9, output: 9 } },
  });
  const overridden = await settings.getPricingForModel("routerplus", "claude-haiku-4-5");
  assert.equal(overridden?.input, 9);
  assert.equal(overridden?.output, 9);
});

test("a routerplus-only sync keeps previously synced litellm rows and the freetheai bucket", async () => {
  const litellmBody = {
    "openai/gpt-4o": {
      input_cost_per_token: 0.0000025,
      output_cost_per_token: 0.00001,
      litellm_provider: "openai",
      mode: "chat",
    },
  };
  globalThis.fetch = (async (url: string | URL | Request) => {
    const host = new URL(String(url)).hostname;
    const body =
      host === "app.routerplus.com"
        ? fixture()
        : host === "freetheai.org"
          ? { models: [{ slug: "glm-5.3", input_usd_per_mtok: 0.6, output_usd_per_mtok: 2.2 }] }
          : litellmBody;
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;

  assert.equal((await pricingSync.syncPricingFromSources({ sources: ["litellm"] })).success, true);
  assert.equal((await pricingSync.syncPricingFromSources({ sources: ["freetheai"] })).success, true);
  const third = await pricingSync.syncPricingFromSources({ sources: ["routerplus"] });
  assert.equal(third.success, true, third.error);

  const stored = pricingSync.getSyncedPricing();
  assert.equal(stored.openai?.["gpt-4o"]?.input, 2.5, "litellm rows must survive");
  assert.equal(stored.fta?.["glm-5.3"]?.input, 0.6, "freetheai rows must survive");
  assert.equal(stored.routerplus?.["z-ai/glm-5.3-flash"]?.input, 0.05);
});

test("an empty or all-invalid routerplus catalog is rejected and keeps stored prices", async () => {
  globalThis.fetch = (async (url: string | URL | Request) =>
    new Response(
      JSON.stringify(
        String(url).includes("routerplus.com")
          ? { models: [{ id: "bad", pricing_usd_per_million: { prompt: "-1", completion: "1" } }] }
          : {
              "openai/gpt-4o": {
                input_cost_per_token: 0.0000025,
                output_cost_per_token: 0.00001,
                litellm_provider: "openai",
                mode: "chat",
              },
            }
      ),
      { status: 200 }
    )) as typeof fetch;

  const before = pricingSync.getSyncedPricing();
  const result = await pricingSync.syncPricingFromSources({ sources: ["litellm", "routerplus"] });
  assert.equal(result.success, false);
  assert.match(String(result.error), /RouterPlus/);
  assert.deepEqual(pricingSync.getSyncedPricing().routerplus, before.routerplus);
});

test("a truncated routerplus-only run is rejected against the stored routerplus bucket", async () => {
  const many = Array.from({ length: 10 }, (_, i) => ({
    id: `model-${i}`,
    pricing_usd_per_million: { prompt: "1", completion: "2" },
  }));
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ models: many }), { status: 200 })) as typeof fetch;
  assert.equal(
    (await pricingSync.syncPricingFromSources({ sources: ["routerplus"] })).success,
    true
  );

  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ models: many.slice(0, 2) }), {
      status: 200,
    })) as typeof fetch;
  const result = await pricingSync.syncPricingFromSources({ sources: ["routerplus"] });
  assert.equal(result.success, false);
  assert.match(String(result.error), /Fetched price map rejected/);
});

test("routerplus fetch failure and invalid JSON surface as a failed sync, not a partial write", async () => {
  globalThis.fetch = (async () =>
    new Response("nope", { status: 503, statusText: "Service Unavailable" })) as typeof fetch;
  const failed = await pricingSync.syncPricingFromSources({
    sources: ["routerplus"],
    dryRun: true,
  });
  assert.equal(failed.success, false);
  assert.match(String(failed.error), /RouterPlus/);

  globalThis.fetch = (async () => new Response("<html>", { status: 200 })) as typeof fetch;
  const bad = await pricingSync.syncPricingFromSources({ sources: ["routerplus"], dryRun: true });
  assert.equal(bad.success, false);
  assert.match(String(bad.error), /invalid JSON/);
});
