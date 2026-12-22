import type { GeminiWebModelId } from "./models.js";

export type GeminiExecutionMode = "dom" | "http";

export interface GeminiExecutionModeSelection {
  mode: GeminiExecutionMode;
  reasons: string[];
}

export interface GeminiExecutionModeInput {
  model: GeminiWebModelId;
  browserMode?: "auto" | "http" | "dom";
  attachmentPaths: string[];
  generateImagePath?: string;
  editImagePath?: string;
}

export function selectGeminiExecutionMode(
  input: GeminiExecutionModeInput,
): GeminiExecutionModeSelection {
  const reasons: string[] = [];
  if (input.browserMode === "http") {
    return { mode: "http", reasons: ["explicit"] };
  }
  if (
    input.browserMode === "dom" &&
    !["gemini-3.1-pro", "gemini-3-pro-deep-think"].includes(input.model)
  ) {
    throw new Error(
      "Gemini DOM mode supports only gemini-3.1-pro (Extended Thinking) and gemini-3-deep-think.",
    );
  }
  if (input.browserMode !== "dom" && input.model !== "gemini-3-pro-deep-think") {
    return { mode: "http", reasons: ["model"] };
  }

  if (input.attachmentPaths.length > 0) {
    reasons.push("attachments");
  }
  if (input.generateImagePath) {
    reasons.push("image-generation");
  }
  if (input.editImagePath) {
    reasons.push("image-edit");
  }

  if (input.browserMode === "dom" && reasons.length > 0) {
    throw new Error(
      `Gemini DOM mode is text-only; remove ${reasons.join(", ")} or explicitly select HTTP mode.`,
    );
  }
  return reasons.length === 0 ? { mode: "dom", reasons: [] } : { mode: "http", reasons };
}
