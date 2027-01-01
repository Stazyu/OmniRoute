import { buildOpenAiCompatibleRegistryEntry } from "../../shared.ts";

const API_ROOT = "https://api.routerplus.com/v1";

/**
 * RouterPlus — prepaid OpenAI-compatible gateway (https://app.routerplus.com).
 *
 * One virtual key (`tm_vk_...`) calls every catalog model on the
 * OpenAI-compatible surface; the gateway translates to each model's native
 * dialect. Live catalog via `modelsUrl` and `passthroughModels: true`; the
 * seed entries require the `routerplus/` prefix so bare IDs never shadow
 * another provider's models.
 */
export const routerplusProvider = buildOpenAiCompatibleRegistryEntry({
  id: "routerplus",
  alias: "routerplus",
  baseUrl: `${API_ROOT}/chat/completions`,
  modelsUrl: `${API_ROOT}/models`,
  passthroughModels: true,
  models: [
    {
      id: "claude-haiku-4-5",
      name: "Claude Haiku 4.5",
      requiresProviderPrefix: true,
    },
    {
      id: "claude-sonnet-5",
      name: "Claude Sonnet 5",
      requiresProviderPrefix: true,
    },
    {
      id: "gpt-4o-mini",
      name: "GPT-4o mini",
      requiresProviderPrefix: true,
    },
    {
      id: "deepseek/deepseek-v4-flash",
      name: "DeepSeek V4 Flash",
      requiresProviderPrefix: true,
    },
    {
      id: "z-ai/glm-5.2",
      name: "GLM 5.2",
      requiresProviderPrefix: true,
    },
    {
      id: "moonshotai/kimi-k2.6",
      name: "Kimi K2.6",
      requiresProviderPrefix: true,
    },
  ],
});
