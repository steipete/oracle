import { estimateUsdCost } from "tokentally";
import type { ModelConfig, OracleResponse } from "./types.js";

export function estimateModelCost(
  pricing: ModelConfig["pricing"],
  inputTokens: number,
  outputTokens: number,
  details?: NonNullable<OracleResponse["usage"]>["input_tokens_details"],
): number | undefined {
  if (!pricing) return undefined;
  const cached = Math.min(inputTokens, Math.max(0, details?.cached_tokens ?? 0));
  const writes = Math.min(inputTokens - cached, Math.max(0, details?.cache_write_tokens ?? 0));
  const hourWrites = Math.min(writes, Math.max(0, details?.cache_write_1h_tokens ?? 0));
  const estimate = estimateUsdCost({
    usage: {
      inputTokens,
      uncachedInputTokens: inputTokens - cached - writes,
      cachedInputTokens: cached,
      cacheCreationInputTokens: writes,
      outputTokens,
    },
    pricing: {
      inputUsdPerToken: pricing.inputPerToken,
      cachedInputUsdPerToken: pricing.cachedInputPerToken,
      cacheCreationInputUsdPerToken: pricing.cacheWritePerToken,
      outputUsdPerToken: pricing.outputPerToken,
    },
  });
  if (!estimate) return undefined;
  // The write total already includes one-hour writes at the default rate.
  const writeRate = pricing.cacheWritePerToken ?? pricing.inputPerToken;
  const hourPremium = hourWrites * ((pricing.cacheWrite1hPerToken ?? writeRate) - writeRate);
  const tier = pricing.longContext;
  const multiplier = tier && inputTokens > tier.aboveInputTokens ? tier.multiplier : 1;
  return (estimate.totalUsd + hourPremium) * multiplier;
}
