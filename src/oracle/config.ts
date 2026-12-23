import { createRequire } from "node:module";
import type {
  ModelConfig,
  ModelName,
  KnownModelName,
  ProModelName,
  ReasoningEffort,
  TokenizerFn,
} from "./types.js";
import { stringifyTokenizerInput } from "./tokenStringifier.js";

const require = createRequire(import.meta.url);
let countTokensGpt5Impl: TokenizerFn | undefined;
let countTokensGpt5ProImpl: TokenizerFn | undefined;
let countTokensAnthropicImpl: ((input: string) => number) | undefined;

export const DEFAULT_MODEL: ModelName = "gpt-6.3-astra";
export const DEFAULT_CLAUDE_MODEL: ModelName = "claude-opus-5-6";
export const DEFAULT_GEMINI_MODEL: ModelName = "gemini-4-carbon";
export const PRO_MODELS = new Set<ProModelName>([
  "gpt-5.5-pro",
  "gpt-5.4-pro",
  "gpt-5.1-pro",
  "gpt-5-pro",
  "gpt-5.2-pro",
  "claude-4.6-sonnet",
  "claude-4.1-opus",
]);

const countTokensGpt5: TokenizerFn = (
  input: unknown,
  options?: Record<string, unknown>,
): number => {
  countTokensGpt5Impl ??= require("gpt-tokenizer/model/gpt-5").countTokens as TokenizerFn;
  return countTokensGpt5Impl(input, options);
};

export const countTokensGpt5Pro: TokenizerFn = (
  input: unknown,
  options?: Record<string, unknown>,
): number => {
  countTokensGpt5ProImpl ??= require("gpt-tokenizer/model/gpt-5-pro").countTokens as TokenizerFn;
  return countTokensGpt5ProImpl(input, options);
};

const countTokensAnthropic: TokenizerFn = (input: unknown): number => {
  countTokensAnthropicImpl ??= require("@anthropic-ai/tokenizer").countTokens as (
    input: string,
  ) => number;
  return countTokensAnthropicImpl(stringifyTokenizerInput(input));
};

// Input above this boundary is billed at the long-context rate.
const BASE_RATE_INPUT_LIMIT = 272_000;

function pricing(input: number, output: number) {
  return { inputPerToken: input / 1_000_000, outputPerToken: output / 1_000_000 };
}

function openAiReasoningModel(
  model: ModelName,
  input: number,
  output: number,
  cache?: { read: number; write: number },
): ModelConfig {
  return {
    model,
    provider: "openai",
    tokenizer: countTokensGpt5,
    inputLimit: BASE_RATE_INPUT_LIMIT,
    maxOutputTokens: 128_000,
    pricing: {
      ...pricing(input, output),
      ...(cache && {
        cachedInputPerToken: cache.read / 1_000_000,
        cacheWritePerToken: cache.write / 1_000_000,
      }),
    },
    reasoning: { effort: "medium" },
    searchToolType: "web_search",
  };
}

// Haiku has a 1M context, but crossing 100K raises every token rate for the request.
const HAIKU_BASE_RATE_INPUT_LIMIT = 100_000;

function claudePricing(input: number, output: number, cacheRead: number) {
  return {
    ...pricing(input, output),
    cachedInputPerToken: cacheRead / 1_000_000,
    cacheWritePerToken: (input * 1.25) / 1_000_000,
    cacheWrite1hPerToken: (input * 2) / 1_000_000,
  };
}

function claudeModel(
  model: KnownModelName,
  input: number,
  output: number,
  cacheRead: number,
  effort: "high" | "medium" = "medium",
): ModelConfig & { openRouterId: string } {
  const haiku = model === "claude-haiku-5-5";
  return {
    model,
    openRouterId: `anthropic/${model.replace(/-(\d+)-(\d+)$/, "-$1.$2")}`,
    provider: "anthropic",
    tokenizer: countTokensAnthropic,
    inputLimit: haiku ? HAIKU_BASE_RATE_INPUT_LIMIT : 1_000_000,
    maxOutputTokens: 128_000,
    pricing: {
      ...claudePricing(input, output, cacheRead),
      ...(haiku && {
        longContext: { aboveInputTokens: HAIKU_BASE_RATE_INPUT_LIMIT, multiplier: 5 },
      }),
    },
    reasoning: { effort },
    supportsBackground: false,
    supportsSearch: false,
  };
}

export const ADAPTIVE_CLAUDE_MODELS = {
  "claude-fable-5-2": claudeModel("claude-fable-5-2", 8, 40, 0.2, "high"),
  "claude-opus-5-6": claudeModel("claude-opus-5-6", 4, 20, 0.2),
  "claude-sonnet-5-6": claudeModel("claude-sonnet-5-6", 2, 10, 0.1),
  "claude-opus-5-5": claudeModel("claude-opus-5-5", 4, 20, 0.2),
  "claude-sonnet-5-5": claudeModel("claude-sonnet-5-5", 2, 10, 0.1, "high"),
  "claude-haiku-5-5": claudeModel("claude-haiku-5-5", 0.1, 0.5, 0.01),
};

function geminiModel(model: ModelName, input: number, output: number): ModelConfig {
  return {
    model,
    provider: "google",
    tokenizer: countTokensGpt5,
    // Gemini 4 shares its window between input and output; reserve the sync output maximum.
    inputLimit: model.startsWith("gemini-4-") ? 983_040 : 1_048_576,
    maxOutputTokens: 65_536,
    pricing: pricing(input, output),
    reasoning: null,
    supportsBackground: false,
    supportsSearch: true,
  };
}

function gpt5Model(
  model: KnownModelName,
  input: number,
  output: number,
  effort: ReasoningEffort | null,
  inputLimit = 196_000,
): ModelConfig {
  return {
    model,
    provider: "openai",
    tokenizer: model.endsWith("-pro") ? countTokensGpt5Pro : countTokensGpt5,
    inputLimit,
    pricing: pricing(input, output),
    reasoning: effort ? { effort } : null,
  };
}

// Older Gemini entries use the Pro tokenizer and have no configured output cap.
function gemini3Model(
  model: KnownModelName,
  input: number,
  output: number,
  inputLimit = 1_048_576,
): ModelConfig {
  return {
    model,
    provider: "google",
    tokenizer: countTokensGpt5Pro,
    inputLimit,
    pricing: pricing(input, output),
    reasoning: null,
    supportsBackground: false,
    supportsSearch: true,
  };
}

// Google's published promotional rates end on January 1, 2027.
const geminiFlashRate = Date.now() < Date.UTC(2027, 0, 1) ? 0.75 : 1.5;

export const MODEL_CONFIGS: Record<KnownModelName, ModelConfig> = {
  "gpt-6.3-astra": openAiReasoningModel("gpt-6.3-astra", 8, 40, { read: 0.4, write: 10 }),
  "gpt-6.2-astra": openAiReasoningModel("gpt-6.2-astra", 8, 40),
  "gpt-6.2-sol": openAiReasoningModel("gpt-6.2-sol", 2, 10),
  "gpt-6.1-sol": openAiReasoningModel("gpt-6.1-sol", 2, 10),
  "gpt-6.1-terra": openAiReasoningModel("gpt-6.1-terra", 1, 5),
  "gpt-6-sol": openAiReasoningModel("gpt-6-sol", 2, 10),
  "gpt-6-luna": openAiReasoningModel("gpt-6-luna", 0.1, 0.5),
  "gpt-5.6-terra": openAiReasoningModel("gpt-5.6-terra", 2, 12),
  "gpt-5.6-luna": openAiReasoningModel("gpt-5.6-luna", 0.2, 1.2),
  ...ADAPTIVE_CLAUDE_MODELS,
  "gemini-4-carbon": geminiModel("gemini-4-carbon", 4, 20),
  "gemini-4-neon": geminiModel("gemini-4-neon", 3, 15),
  "gemini-4-hydrogen": geminiModel("gemini-4-hydrogen", 1.5, 7.5),
  "gemini-4-argon": {
    ...geminiModel("gemini-4-argon", 4, 20),
    lifecycle: "deprecated",
    retirementDate: "2026-12-15",
  },
  "gemini-3.8-flash": geminiModel("gemini-3.8-flash", geminiFlashRate, geminiFlashRate * 5),
  "gemini-3.6-flash": geminiModel("gemini-3.6-flash", geminiFlashRate, geminiFlashRate * 5),
  "gemini-3.5-flash-lite": geminiModel("gemini-3.5-flash-lite", 0.3, 2.5),
  "gpt-6-astra": {
    ...openAiReasoningModel("gpt-6-astra", 10, 50),
    reasoning: { effort: "xhigh" },
  },
  "gpt-5.6": {
    ...gpt5Model("gpt-5.6", 5, 30, "xhigh", BASE_RATE_INPUT_LIMIT),
    apiModel: "gpt-5.6-sol",
  },
  "gpt-5.6-sol": gpt5Model("gpt-5.6-sol", 5, 30, "xhigh", BASE_RATE_INPUT_LIMIT),
  "gpt-5.5-pro": gpt5Model("gpt-5.5-pro", 30, 180, "xhigh", 1_050_000),
  "gpt-5.5": gpt5Model("gpt-5.5", 5, 30, "xhigh", 1_050_000),
  "gpt-5.1-pro": {
    ...gpt5Model("gpt-5.1-pro", 30, 180, null),
    apiModel: "gpt-5.5-pro",
  },
  "gpt-5-pro": {
    ...gpt5Model("gpt-5-pro", 15, 120, null),
    lifecycle: "deprecated",
    retirementDate: "2026-12-11",
  },
  "gpt-5.1": {
    ...gpt5Model("gpt-5.1", 1.25, 10, "high"),
    lifecycle: "deprecated",
    retirementDate: "2027-04-01",
  },
  "gpt-5.1-codex": gpt5Model("gpt-5.1-codex", 1.25, 10, "high"),
  "gpt-5.4": gpt5Model("gpt-5.4", 2.5, 15, "xhigh"),
  "gpt-5.4-pro": gpt5Model("gpt-5.4-pro", 30, 180, "xhigh"),
  "gpt-5.2": gpt5Model("gpt-5.2", 1.75, 14, "xhigh"),
  "gpt-5.2-instant": {
    ...gpt5Model("gpt-5.2-instant", 1.75, 14, null),
    apiModel: "gpt-5.2-chat-latest",
  },
  "gpt-5.2-pro": {
    ...gpt5Model("gpt-5.2-pro", 30, 180, "xhigh"),
    apiModel: "gpt-5.5-pro",
  },
  "gemini-3.1-pro": gemini3Model("gemini-3.1-pro", 2, 12, 200_000),
  "gemini-3.5-flash": gemini3Model("gemini-3.5-flash", geminiFlashRate, geminiFlashRate * 5),
  "gemini-3.1-flash-lite": gemini3Model("gemini-3.1-flash-lite", 0.25, 1.5),
  "gemini-3-pro": gemini3Model("gemini-3-pro", 2, 12, 200_000),
  "claude-4.6-sonnet": {
    model: "claude-4.6-sonnet",
    apiModel: "claude-sonnet-4-6",
    provider: "anthropic",
    tokenizer: countTokensAnthropic,
    inputLimit: 1_000_000,
    maxOutputTokens: 128_000,
    pricing: claudePricing(3, 15, 0.3),
    reasoning: null,
    supportsBackground: false,
    supportsSearch: false,
  },
  "claude-4.1-opus": {
    model: "claude-4.1-opus",
    apiModel: "claude-opus-4-1",
    provider: "anthropic",
    tokenizer: countTokensAnthropic,
    inputLimit: 200000,
    pricing: pricing(15, 75),
    reasoning: { effort: "high" },
    supportsBackground: false,
    supportsSearch: false,
    lifecycle: "retired",
    retirementDate: "2026-08-05",
  },
  "grok-4.1": {
    model: "grok-4.1",
    apiModel: "grok-4-1-fast-reasoning",
    provider: "xai",
    tokenizer: countTokensGpt5Pro,
    inputLimit: 2_000_000,
    pricing: pricing(0.2, 0.5),
    reasoning: null,
    supportsBackground: false,
    supportsSearch: true,
    searchToolType: "web_search",
  },
};

export function getBundledModelConfig(model: string): ModelConfig | undefined {
  if (Object.hasOwn(MODEL_CONFIGS, model)) return MODEL_CONFIGS[model as KnownModelName];
  const claude = Object.values(ADAPTIVE_CLAUDE_MODELS).find(
    (entry) => entry.openRouterId === model,
  );
  return claude && { ...claude, model, apiModel: model };
}

export const DEFAULT_SYSTEM_PROMPT = [
  "You are Oracle, a focused one-shot problem solver.",
  "Emphasize direct answers and cite referenced files as path:line or path:line-line when line numbers are available.",
].join(" ");

export const TOKENIZER_OPTIONS = { allowedSpecial: "all" } as const;
