import { z } from "zod";
import { THINKING_TIME_INPUT_VALUES, normalizeThinkingTimeLevel } from "../oracle/thinkingTime.js";
import type { ThinkingTimeLevel } from "../oracle/types.js";

const CONSULT_PRESETS = ["chatgpt-pro-heavy"] as const;

export const browserThinkingTimeRawSchema = z.enum(THINKING_TIME_INPUT_VALUES);

export const browserThinkingTimeInputSchema = browserThinkingTimeRawSchema.transform(
  (value): ThinkingTimeLevel => {
    const normalized = normalizeThinkingTimeLevel(value);
    if (!normalized) {
      throw new Error(`Unknown browserThinkingTime value: ${value}`);
    }
    return normalized;
  },
);

// Registration needs a JSON schema. Normalize aliases only after the server receives a call.
export const consultInputShape = {
  preset: z
    .enum(CONSULT_PRESETS)
    .optional()
    .describe(
      'Optional MCP convenience preset. "chatgpt-pro-heavy" selects ChatGPT browser mode, the current Pro model alias, and Pro Extended thinking unless overridden.',
    ),
  prompt: z.string().min(1, "Prompt is required.").describe("User prompt to run."),
  files: z
    .array(z.string())
    .default([])
    .describe(
      "Optional file paths or glob patterns (like the CLI `--file`). Resolved relative to the MCP server working directory.",
    ),
  model: z
    .string()
    .optional()
    .describe(
      "Single model name/label. If `engine` is omitted, Oracle follows CLI defaults: config/ORACLE_ENGINE first, then `api` when OPENAI_API_KEY is set, otherwise `browser`. Prefer setting `engine` explicitly to avoid default surprises.",
    ),
  models: z
    .array(z.string())
    .optional()
    .describe("Multi-model fan-out (API engine only). Cannot be combined with browser automation."),
  engine: z
    .enum(["api", "browser"])
    .optional()
    .describe(
      "Execution engine. `api` uses provider APIs. `browser` uses ChatGPT automation or the local Gemini web client according to the model. Picker labels apply to ChatGPT only. When omitted, Oracle follows CLI defaults: config/ORACLE_ENGINE first, then `api` when OPENAI_API_KEY is set, otherwise `browser`.",
    ),
  browserModelLabel: z
    .string()
    .optional()
    .describe(
      "Browser-only: ChatGPT UI label for custom model IDs. Recognized GPT models use their verified model mapping.",
    ),
  browserAttachments: z
    .enum(["auto", "never", "always"])
    .optional()
    .describe(
      'Browser-only: how to deliver `files`. Use "always" for real ChatGPT file uploads (including images/PDFs). Use "never" to paste file contents inline. "auto" chooses based on prompt size.',
    ),
  browserBundleFiles: z
    .boolean()
    .optional()
    .describe(
      "Browser-only: force one upload bundle; auto/zip includes all resolved files. Multiple text/source uploads already bundle by default (flattened text unless ZIP is selected).",
    ),
  browserBundleFormat: z
    .enum(["auto", "text", "zip"])
    .optional()
    .describe(
      'Browser-only: bundle upload format. Defaults to "auto", which keeps flattened text for text-only uploads and uses ZIP when raw files are present; "zip" forces a byte-preserving archive.',
    ),
  browserThinkingTime: browserThinkingTimeRawSchema
    .optional()
    .describe("Browser-only: set ChatGPT thinking time when supported by the chosen model."),
  browserModelStrategy: z
    .enum(["select", "strict", "current", "ignore"])
    .optional()
    .describe(
      "Browser-only: model picker strategy. Mirrors the CLI --browser-model-strategy flag.",
    ),
  browserResearchMode: z
    .enum(["search", "deep"])
    .optional()
    .describe("Browser-only: explicitly select ChatGPT Web Search or Deep Research."),
  browserArchive: z
    .enum(["auto", "always", "never"])
    .optional()
    .describe(
      'Browser-only: archive completed ChatGPT conversations after local artifacts are saved. "auto" archives successful non-project one-shots only.',
    ),
  browserFollowUps: z
    .array(z.string())
    .optional()
    .describe(
      "Browser-only: additional prompts to submit sequentially in the same ChatGPT conversation after the initial answer.",
    ),
  browserKeepBrowser: z
    .boolean()
    .optional()
    .describe("Browser-only: keep Chrome running after completion (useful for debugging)."),
  generateImage: z
    .string()
    .optional()
    .describe(
      "Browser-only: save generated image(s) to this file path. For ChatGPT browser mode this enables the image-aware wait/download path used by CLI --generate-image.",
    ),
  outputPath: z
    .string()
    .optional()
    .describe(
      "Browser-only image output fallback path, mirroring the CLI --output option for image operations.",
    ),
  waitForCompletion: z
    .boolean()
    .optional()
    .describe(
      "When false, start the Oracle run in a detached worker and return its sessionId immediately. Use the wait tool to block for completion without agent-side polling. Defaults to true for compatibility.",
    ),
  dryRun: z
    .boolean()
    .optional()
    .describe(
      "Preview the resolved Oracle run without creating a session or touching the browser.",
    ),
  search: z
    .boolean()
    .optional()
    .describe("API-only: enable/disable the provider search tool (browser engine ignores this)."),
  slug: z
    .string()
    .optional()
    .describe("Optional human-friendly session id (used for later `oracle sessions` lookups)."),
} satisfies z.ZodRawShape;

export const consultInputSchema = z.strictObject({
  ...consultInputShape,
  browserThinkingTime: browserThinkingTimeInputSchema.optional(),
});

export type ConsultInput = z.infer<typeof consultInputSchema>;

export function applyConsultPreset(input: ConsultInput): ConsultInput {
  if (input.preset !== "chatgpt-pro-heavy") return input;
  if (input.models?.length) {
    throw new Error('MCP consult preset "chatgpt-pro-heavy" cannot be combined with models.');
  }
  return {
    ...input,
    engine: input.engine ?? "browser",
    model: input.model ?? "gpt-5.5-pro",
    browserThinkingTime: input.browserThinkingTime ?? "extended",
  };
}

export function textContent(text: string) {
  return [{ type: "text" as const, text }];
}

export function toolError(error: unknown) {
  return {
    isError: true as const,
    content: textContent(error instanceof Error ? error.message : String(error)),
  };
}
