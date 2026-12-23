import type {
  ModelConfig,
  ModelName,
  KnownModelName,
  ProModelName,
  ModelOverridesConfig,
  ReasoningEffort,
} from "./types.js";
import { countTokensGpt5Pro, getBundledModelConfig, MODEL_CONFIGS, PRO_MODELS } from "./config.js";
import { pricingFromUsdPerToken } from "tokentally";

const OPENROUTER_DEFAULT_BASE = "https://openrouter.ai/api/v1";
const OPENROUTER_MODELS_ENDPOINT = "https://openrouter.ai/api/v1/models";
type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export function isKnownModel(model: string): model is KnownModelName {
  return Object.hasOwn(MODEL_CONFIGS, model);
}

export function isOpenRouterBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const url = new URL(baseUrl);
    return url.hostname.includes("openrouter.ai");
  } catch {
    return false;
  }
}

export function defaultOpenRouterBaseUrl(): string {
  return OPENROUTER_DEFAULT_BASE;
}

export function normalizeOpenRouterBaseUrl(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    // If user passed the responses endpoint, trim it so the client does not double-append.
    if (url.pathname.endsWith("/responses")) {
      url.pathname = url.pathname.replace(/\/responses\/?$/, "");
    }
    return url.toString().replace(/\/+$/, "");
  } catch {
    return baseUrl;
  }
}

export function safeModelSlug(model: string): string {
  return model.replace(/[/\\]/g, "__").replace(/[:*?"<>|]/g, "_");
}

interface OpenRouterModelInfo {
  id: string;
  context_length?: number;
  pricing?: {
    prompt?: string | number;
    completion?: string | number;
  };
}

function openRouterPricing(pricing: OpenRouterModelInfo["pricing"]): ModelConfig["pricing"] {
  const parsePrice = (value: string | number | undefined): number | null => {
    const parsed =
      typeof value === "number"
        ? value
        : typeof value === "string" && value.trim() !== ""
          ? Number(value)
          : NaN;
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  };

  const inputUsdPerToken = parsePrice(pricing?.prompt);
  const outputUsdPerToken = parsePrice(pricing?.completion);
  if (inputUsdPerToken === null || outputUsdPerToken === null) return null;

  const normalized = pricingFromUsdPerToken({ inputUsdPerToken, outputUsdPerToken });
  return {
    inputPerToken: normalized.inputUsdPerToken,
    outputPerToken: normalized.outputUsdPerToken,
  };
}

const catalogCache = new Map<string, { fetchedAt: number; models: OpenRouterModelInfo[] }>();
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 20;

function pruneCatalogCache(now: number): void {
  for (const [key, entry] of catalogCache) {
    if (now - entry.fetchedAt >= CACHE_TTL_MS) {
      catalogCache.delete(key);
    }
  }
  if (catalogCache.size > MAX_CACHE_ENTRIES) {
    const entries = [...catalogCache.entries()].sort((a, b) => a[1].fetchedAt - b[1].fetchedAt);
    const toRemove = entries.slice(0, catalogCache.size - MAX_CACHE_ENTRIES);
    for (const [key] of toRemove) {
      catalogCache.delete(key);
    }
  }
}

async function fetchOpenRouterCatalog(
  apiKey: string,
  fetcher: FetchFn,
): Promise<OpenRouterModelInfo[]> {
  const now = Date.now();
  const cached = catalogCache.get(apiKey);
  if (cached && now - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.models;
  }
  const response = await fetcher(OPENROUTER_MODELS_ENDPOINT, {
    headers: {
      authorization: `Bearer ${apiKey}`,
    },
  });
  if (!response.ok) {
    throw new Error(`Failed to load OpenRouter models (${response.status})`);
  }
  const json = (await response.json()) as { data?: OpenRouterModelInfo[] };
  const models = json?.data ?? [];
  catalogCache.set(apiKey, { fetchedAt: now, models });
  pruneCatalogCache(now);
  return models;
}

function mapToOpenRouterId(
  candidate: string,
  catalog: OpenRouterModelInfo[],
  providerHint?: string,
): string {
  if (candidate.includes("/")) return candidate;
  const byExact = catalog.find((entry) => entry.id === candidate);
  if (byExact) return byExact.id;
  const bySuffix = catalog.find((entry) => entry.id.endsWith(`/${candidate}`));
  if (bySuffix) return bySuffix.id;
  if (providerHint) {
    return `${providerHint}/${candidate}`;
  }
  return candidate;
}

export async function resolveModelConfig(
  model: ModelName,
  options: {
    baseUrl?: string;
    openRouterApiKey?: string;
    fetcher?: FetchFn;
    modelOverrides?: ModelOverridesConfig;
  } = {},
): Promise<ModelConfig> {
  const known = getBundledModelConfig(model);
  const { openRouterApiKey, baseUrl, modelOverrides } = options;
  if (known && !openRouterApiKey && !isOpenRouterBaseUrl(baseUrl)) {
    return applyModelOverride(known, model, modelOverrides);
  }

  const config: ModelConfig = {
    ...(known ?? { model, tokenizer: countTokensGpt5Pro, inputLimit: 200_000, reasoning: null }),
    provider: known?.provider ?? "other",
    supportsBackground: known?.supportsBackground ?? true,
    supportsSearch: known?.supportsSearch ?? true,
    pricing: known?.pricing ?? null,
  };
  // A bundled OpenRouter ID is usable even if the catalog is unavailable.
  if (known?.openRouterId) config.apiModel = known.openRouterId;
  if (openRouterApiKey) {
    const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
    try {
      const catalog = await fetchOpenRouterCatalog(openRouterApiKey, fetcher);
      const targetId = known?.openRouterId ?? mapToOpenRouterId(model, catalog, known?.provider);
      const info = catalog.find((entry) => entry.id === targetId);
      const pricing = info && openRouterPricing(info.pricing);
      config.apiModel = targetId;
      config.openRouterId = targetId;
      if (info?.context_length != null) {
        config.inputLimit = config.pricing?.longContext
          ? Math.min(config.inputLimit, info.context_length)
          : info.context_length;
      }
      // The catalog's base rates alone don't describe Claude cache or long-context pricing.
      if (pricing) {
        config.pricing = known?.openRouterId ? { ...config.pricing, ...pricing } : pricing;
      }
    } catch {
      // Keep the locally resolved ID and rates when the catalog is unavailable.
    }
  }
  return applyModelOverride(config, model, modelOverrides);
}

export function isProModel(model: ModelName): boolean {
  return isKnownModel(model) && PRO_MODELS.has(model as KnownModelName & ProModelName);
}

const VALID_REASONING_EFFORTS: readonly ReasoningEffort[] = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveOverriddenApiModel(
  model: ModelName,
  overrides?: ModelOverridesConfig,
): string | undefined {
  if (!overrides || !getBundledModelConfig(model)) return undefined;
  const override: unknown = overrides[model];
  if (!isRecord(override)) return undefined;
  if (typeof override.apiModel === "string" && override.apiModel.trim() !== "") {
    return override.apiModel.trim();
  }
  return undefined;
}

// Overrides come from JSON5. Ignore malformed fields without discarding valid siblings.
export function applyModelOverride(
  base: ModelConfig,
  model: ModelName,
  overrides?: ModelOverridesConfig,
): ModelConfig {
  if (!overrides || !getBundledModelConfig(model)) return base;
  const override: unknown = overrides[model];
  if (!isRecord(override)) return base;

  const result: ModelConfig = { ...base };

  const apiModel = resolveOverriddenApiModel(model, overrides);
  if (apiModel) {
    result.apiModel = apiModel;
  }

  if (Object.hasOwn(override, "reasoning")) {
    const reasoning = override.reasoning;
    if (reasoning === null) {
      result.reasoning = null;
    } else if (
      isRecord(reasoning) &&
      typeof reasoning.effort === "string" &&
      VALID_REASONING_EFFORTS.includes(reasoning.effort as ReasoningEffort)
    ) {
      result.reasoning = { effort: reasoning.effort as ReasoningEffort };
    }
  }

  if (
    typeof override.inputLimit === "number" &&
    Number.isSafeInteger(override.inputLimit) &&
    override.inputLimit > 0
  ) {
    result.inputLimit = override.inputLimit;
  }

  if (Object.hasOwn(override, "pricing")) {
    const pricing = override.pricing;
    if (pricing === null) {
      result.pricing = null;
    } else if (
      isRecord(pricing) &&
      typeof pricing.inputPerToken === "number" &&
      Number.isFinite(pricing.inputPerToken) &&
      pricing.inputPerToken >= 0 &&
      typeof pricing.outputPerToken === "number" &&
      Number.isFinite(pricing.outputPerToken) &&
      pricing.outputPerToken >= 0
    ) {
      result.pricing = {
        inputPerToken: pricing.inputPerToken,
        outputPerToken: pricing.outputPerToken,
      };
    }
  }

  return result;
}

export function resetOpenRouterCatalogCacheForTest(): void {
  catalogCache.clear();
}

export function getOpenRouterCatalogCacheSizeForTest(): number {
  return catalogCache.size;
}

export function getOpenRouterCatalogCacheMaxEntriesForTest(): number {
  return MAX_CACHE_ENTRIES;
}
