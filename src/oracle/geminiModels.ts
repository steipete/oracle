import type { ModelName } from "./types.js";

export function resolveGeminiModelId(modelName: ModelName): string {
  // Both public aliases use the replacement for the retired 3 Pro preview.
  return modelName === "gemini-3-pro" || modelName === "gemini-3.1-pro"
    ? "gemini-3.1-pro-preview"
    : modelName;
}
