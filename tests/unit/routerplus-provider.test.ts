import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { routerplusProvider } from "../../open-sse/config/providers/registry/routerplus/index.ts";
import {
  assertProviderFactCoverage,
  parseProviderProvenance,
} from "../../scripts/quality/providerProvenance.ts";
import { PROVIDER_ENDPOINTS } from "../../src/shared/constants/config.ts";
import { isValidModel } from "../../src/shared/constants/models.ts";
import { APIKEY_PROVIDERS } from "../../src/shared/constants/providers.ts";
import { DEFAULT_PRICING_INFERENCE } from "../../src/shared/constants/pricing/inference-hosts.ts";

const ROUTERPLUS_CHAT_URL = "https://api.routerplus.com/v1/chat/completions";
const ROUTERPLUS_MODELS_URL = "https://api.routerplus.com/v1/models";

test("routerplus is registered as an API-key gateway provider", () => {
  const entry = APIKEY_PROVIDERS.routerplus;
  assert.ok(entry, "APIKEY_PROVIDERS.routerplus must be defined");
  assert.equal(entry.id, "routerplus");
  assert.equal(entry.alias, "routerplus");
  assert.equal(entry.name, "RouterPlus");
  assert.equal(entry.website, "https://app.routerplus.com");
  assert.equal(entry.passthroughModels, true);
});

test("routerplus exposes the OpenAI-compatible chat completions endpoint", () => {
  assert.equal(PROVIDER_ENDPOINTS.routerplus, ROUTERPLUS_CHAT_URL);
});

test("routerplus registry entry exposes canonical /v1 endpoint, provenance, and prefixed seed models", () => {
  assert.equal(routerplusProvider.id, "routerplus");
  assert.equal(routerplusProvider.alias, "routerplus");
  assert.equal(routerplusProvider.format, "openai");
  assert.equal(routerplusProvider.executor, "default");
  assert.equal(routerplusProvider.authType, "apikey");
  assert.equal(routerplusProvider.authHeader, "bearer");
  assert.equal(routerplusProvider.baseUrl, ROUTERPLUS_CHAT_URL);
  assert.equal(routerplusProvider.modelsUrl, ROUTERPLUS_MODELS_URL);
  assert.equal(routerplusProvider.passthroughModels, true);
  assert.ok(routerplusProvider.models.length >= 6);
  for (const model of routerplusProvider.models) {
    assert.equal(model.requiresProviderPrefix, true, model.id);
    assert.ok(
      Object.hasOwn(DEFAULT_PRICING_INFERENCE.routerplus, model.id),
      `missing pricing for ${model.id}`
    );
  }

  const manifest = parseProviderProvenance(
    JSON.parse(
      readFileSync(
        new URL("../../config/quality/provider-provenance.json", import.meta.url),
        "utf8"
      )
    )
  );
  assert.ok(manifest.added.some(({ providerId }) => providerId === "routerplus"));
  assertProviderFactCoverage(manifest, "routerplus", [
    { scope: "provider", field: "baseUrl" },
    { scope: "provider", field: "modelsUrl" },
    { scope: "provider", field: "authType" },
    ...routerplusProvider.models.map(
      (m) => ({ scope: "model", modelId: m.id, field: "id" }) as const
    ),
  ]);
});

test("routerplus accepts catalog model ids via passthrough (Claude, GPT, DeepSeek, GLM behind one key)", () => {
  assert.equal(isValidModel("routerplus", "claude-haiku-4-5"), true);
  assert.equal(isValidModel("routerplus", "gpt-4o-mini"), true);
  assert.equal(isValidModel("routerplus", "deepseek/deepseek-v4-flash"), true);
  assert.equal(isValidModel("routerplus", "z-ai/glm-5.2"), true);
  assert.equal(isValidModel("routerplus", "gpt-5-mini"), true);
});
