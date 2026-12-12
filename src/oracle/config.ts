import { createRequire } from "node:module";
import type { ModelConfig, ModelName, KnownModelName, ProModelName, TokenizerFn } from "./types.js";
import { stringifyTokenizerInput } from "./tokenStringifier.js";

const require = createRequire(import.meta.url);
let countTokensGpt5Impl: TokenizerFn | undefined;
let countTokensGpt5ProImpl: TokenizerFn | undefined;
let countTokensAnthropicImpl: ((input: string) => number) | undefined;

export const DEFAULT_MODEL: ModelName = "gpt-6.3-astra";
export const DEFAULT_CLAUDE_MODEL: ModelName = "claude-opus-5-5";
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

const countTokensGpt5Pro: TokenizerFn = (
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

// GPT-5.6 applies higher rates to requests above 272K input tokens. Keep the
// supported limit at the base-rate boundary until cost estimation supports tiers.
const GPT_5_6_BASE_RATE_INPUT_LIMIT = 272_000;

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
    // Stay within the short-context price tier. Provider maximum input is 922K.
    inputLimit: 272_000,
    maxOutputTokens: 128_000,
    pricing: {
      inputPerToken: input / 1_000_000,
      outputPerToken: output / 1_000_000,
      ...(cache && {
        cachedInputPerToken: cache.read / 1_000_000,
        cacheWritePerToken: cache.write / 1_000_000,
      }),
    },
    reasoning: { effort: "medium" },
    searchToolType: "web_search",
  };
}

function claudeModel(model: ModelName, input: number, output: number): ModelConfig {
  return {
    model,
    provider: "anthropic",
    tokenizer: countTokensAnthropic,
    inputLimit: model === "claude-haiku-5-5" ? 100_000 : 1_000_000,
    maxOutputTokens: 128_000,
    pricing: { inputPerToken: input / 1_000_000, outputPerToken: output / 1_000_000 },
    reasoning: {
      effort: model === "claude-fable-5-2" || model === "claude-sonnet-5-5" ? "high" : "medium",
    },
    supportsBackground: false,
    supportsSearch: false,
  };
}

function geminiModel(model: ModelName, input: number, output: number): ModelConfig {
  return {
    model,
    provider: "google",
    tokenizer: countTokensGpt5,
    // Gemini 4 shares its window between input and output; reserve the sync output maximum.
    inputLimit: model.startsWith("gemini-4-") ? 983_040 : 1_048_576,
    maxOutputTokens: 65_536,
    pricing: { inputPerToken: input / 1_000_000, outputPerToken: output / 1_000_000 },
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
  "claude-fable-5-2": claudeModel("claude-fable-5-2", 8, 40),
  "claude-opus-5-5": claudeModel("claude-opus-5-5", 4, 20),
  "claude-sonnet-5-5": claudeModel("claude-sonnet-5-5", 2, 10),
  "claude-haiku-5-5": claudeModel("claude-haiku-5-5", 0.1, 0.5),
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
    model: "gpt-6-astra",
    provider: "openai",
    tokenizer: countTokensGpt5 as TokenizerFn,
    // Conservative base-rate budget, not Astra's maximum context window.
    // https://developers.openai.com/api/docs/models/gpt-6-astra
    inputLimit: 272_000,
    maxOutputTokens: 128_000,
    pricing: {
      inputPerToken: 10 / 1_000_000,
      outputPerToken: 50 / 1_000_000,
    },
    reasoning: { effort: "xhigh" },
    searchToolType: "web_search",
  },
  "gpt-5.6": {
    model: "gpt-5.6",
    apiModel: "gpt-5.6-sol",
    provider: "openai",
    tokenizer: countTokensGpt5 as TokenizerFn,
    inputLimit: GPT_5_6_BASE_RATE_INPUT_LIMIT,
    pricing: {
      inputPerToken: 5 / 1_000_000,
      outputPerToken: 30 / 1_000_000,
    },
    reasoning: { effort: "xhigh" },
  },
  "gpt-5.6-sol": {
    model: "gpt-5.6-sol",
    provider: "openai",
    tokenizer: countTokensGpt5 as TokenizerFn,
    inputLimit: GPT_5_6_BASE_RATE_INPUT_LIMIT,
    pricing: {
      inputPerToken: 5 / 1_000_000,
      outputPerToken: 30 / 1_000_000,
    },
    reasoning: { effort: "xhigh" },
  },
  "gpt-5.5-pro": {
    model: "gpt-5.5-pro",
    provider: "openai",
    tokenizer: countTokensGpt5Pro as TokenizerFn,
    inputLimit: 1_050_000,
    pricing: {
      inputPerToken: 30 / 1_000_000,
      outputPerToken: 180 / 1_000_000,
    },
    reasoning: { effort: "xhigh" },
  },
  "gpt-5.5": {
    model: "gpt-5.5",
    provider: "openai",
    tokenizer: countTokensGpt5 as TokenizerFn,
    inputLimit: 1_050_000,
    pricing: {
      inputPerToken: 5 / 1_000_000,
      outputPerToken: 30 / 1_000_000,
    },
    reasoning: { effort: "xhigh" },
  },
  "gpt-5.1-pro": {
    model: "gpt-5.1-pro",
    apiModel: "gpt-5.5-pro",
    provider: "openai",
    tokenizer: countTokensGpt5Pro as TokenizerFn,
    inputLimit: 196000,
    pricing: {
      inputPerToken: 30 / 1_000_000,
      outputPerToken: 180 / 1_000_000,
    },
    reasoning: null,
  },
  "gpt-5-pro": {
    model: "gpt-5-pro",
    provider: "openai",
    tokenizer: countTokensGpt5Pro as TokenizerFn,
    inputLimit: 196000,
    pricing: {
      inputPerToken: 15 / 1_000_000,
      outputPerToken: 120 / 1_000_000,
    },
    reasoning: null,
    lifecycle: "deprecated",
    retirementDate: "2026-12-11",
  },
  "gpt-5.1": {
    model: "gpt-5.1",
    provider: "openai",
    tokenizer: countTokensGpt5 as TokenizerFn,
    inputLimit: 196000,
    pricing: {
      inputPerToken: 1.25 / 1_000_000,
      outputPerToken: 10 / 1_000_000,
    },
    reasoning: { effort: "high" },
    lifecycle: "deprecated",
    retirementDate: "2027-04-01",
  },
  "gpt-5.1-codex": {
    model: "gpt-5.1-codex",
    provider: "openai",
    tokenizer: countTokensGpt5 as TokenizerFn,
    inputLimit: 196000,
    pricing: {
      inputPerToken: 1.25 / 1_000_000,
      outputPerToken: 10 / 1_000_000,
    },
    reasoning: { effort: "high" },
  },
  "gpt-5.4": {
    model: "gpt-5.4",
    provider: "openai",
    tokenizer: countTokensGpt5 as TokenizerFn,
    inputLimit: 196000,
    pricing: {
      inputPerToken: 2.5 / 1_000_000,
      outputPerToken: 15 / 1_000_000,
    },
    reasoning: { effort: "xhigh" },
  },
  "gpt-5.4-pro": {
    model: "gpt-5.4-pro",
    provider: "openai",
    tokenizer: countTokensGpt5Pro as TokenizerFn,
    inputLimit: 196000,
    pricing: {
      inputPerToken: 30 / 1_000_000,
      outputPerToken: 180 / 1_000_000,
    },
    reasoning: { effort: "xhigh" },
  },
  "gpt-5.2": {
    model: "gpt-5.2",
    provider: "openai",
    tokenizer: countTokensGpt5 as TokenizerFn,
    inputLimit: 196000,
    pricing: {
      inputPerToken: 1.75 / 1_000_000,
      outputPerToken: 14 / 1_000_000,
    },
    reasoning: { effort: "xhigh" },
  },
  "gpt-5.2-instant": {
    model: "gpt-5.2-instant",
    apiModel: "gpt-5.2-chat-latest",
    provider: "openai",
    tokenizer: countTokensGpt5 as TokenizerFn,
    inputLimit: 196000,
    pricing: {
      inputPerToken: 1.75 / 1_000_000,
      outputPerToken: 14 / 1_000_000,
    },
    reasoning: null,
  },
  "gpt-5.2-pro": {
    model: "gpt-5.2-pro",
    apiModel: "gpt-5.5-pro",
    provider: "openai",
    tokenizer: countTokensGpt5Pro as TokenizerFn,
    inputLimit: 196000,
    pricing: {
      inputPerToken: 30 / 1_000_000,
      outputPerToken: 180 / 1_000_000,
    },
    reasoning: { effort: "xhigh" },
  },
  "gemini-3.1-pro": {
    model: "gemini-3.1-pro",
    provider: "google",
    tokenizer: countTokensGpt5Pro as TokenizerFn,
    inputLimit: 200000,
    pricing: {
      inputPerToken: 2 / 1_000_000,
      outputPerToken: 12 / 1_000_000,
    },
    reasoning: null,
    supportsBackground: false,
    supportsSearch: true,
  },
  "gemini-3.5-flash": {
    model: "gemini-3.5-flash",
    provider: "google",
    tokenizer: countTokensGpt5Pro as TokenizerFn,
    inputLimit: 1_048_576,
    pricing: {
      inputPerToken: geminiFlashRate / 1_000_000,
      outputPerToken: (geminiFlashRate * 5) / 1_000_000,
    },
    reasoning: null,
    supportsBackground: false,
    supportsSearch: true,
  },
  "gemini-3.1-flash-lite": {
    model: "gemini-3.1-flash-lite",
    provider: "google",
    tokenizer: countTokensGpt5Pro as TokenizerFn,
    inputLimit: 1_048_576,
    pricing: {
      inputPerToken: 0.25 / 1_000_000,
      outputPerToken: 1.5 / 1_000_000,
    },
    reasoning: null,
    supportsBackground: false,
    supportsSearch: true,
  },
  "gemini-3-pro": {
    model: "gemini-3-pro",
    provider: "google",
    tokenizer: countTokensGpt5Pro as TokenizerFn,
    inputLimit: 200000,
    pricing: {
      inputPerToken: 2 / 1_000_000,
      outputPerToken: 12 / 1_000_000,
    },
    reasoning: null,
    supportsBackground: false,
    supportsSearch: true,
  },
  "claude-4.6-sonnet": {
    model: "claude-4.6-sonnet",
    apiModel: "claude-sonnet-4-6",
    provider: "anthropic",
    tokenizer: countTokensAnthropic,
    inputLimit: 1_000_000,
    maxOutputTokens: 128_000,
    pricing: {
      inputPerToken: 3 / 1_000_000,
      outputPerToken: 15 / 1_000_000,
    },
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
    pricing: {
      inputPerToken: 15 / 1_000_000,
      outputPerToken: 75 / 1_000_000,
    },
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
    tokenizer: countTokensGpt5Pro as TokenizerFn,
    inputLimit: 2_000_000,
    pricing: {
      inputPerToken: 0.2 / 1_000_000,
      outputPerToken: 0.5 / 1_000_000,
    },
    reasoning: null,
    supportsBackground: false,
    supportsSearch: true,
    searchToolType: "web_search",
  },
};

export const DEFAULT_SYSTEM_PROMPT = [
  "You are Oracle, a focused one-shot problem solver.",
  "Emphasize direct answers and cite referenced files as path:line or path:line-line when line numbers are available.",
].join(" ");

export const TOKENIZER_OPTIONS = { allowedSpecial: "all" } as const;
