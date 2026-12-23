import fs from "node:fs/promises";
import type {
  BuildRequestBodyParams,
  FileContent,
  ModelConfig,
  MinimalFsModule,
  OracleRequestBody,
  RunOracleOptions,
  ToolConfig,
} from "./types.js";
import { DEFAULT_SYSTEM_PROMPT } from "./config.js";
import { isProModel } from "./modelResolver.js";
import { createFileSections, readFiles } from "./files.js";
import { formatFileSections } from "./markdown.js";
import { createFsAdapter } from "./fsAdapter.js";

export function buildPrompt(basePrompt: string, files: FileContent[], cwd = process.cwd()): string {
  if (!files.length) {
    return basePrompt;
  }
  const sections = createFileSections(files, cwd);
  const sectionText = formatFileSections(sections, { includeFileIndex: true });
  return `${basePrompt.trim()}\n\n${sectionText}`;
}

export function buildRunRequest(
  options: RunOracleOptions,
  modelConfig: ModelConfig,
  userPrompt: string,
): OracleRequestBody {
  const background =
    modelConfig.supportsBackground !== false &&
    (options.background ?? (isProModel(options.model) || options.reasoningMode === "pro"));
  return buildRequestBody({
    modelConfig,
    reasoningEffort: options.reasoningEffort,
    reasoningMode: options.reasoningMode,
    systemPrompt: options.system?.trim() || DEFAULT_SYSTEM_PROMPT,
    userPrompt,
    searchEnabled: options.search !== false,
    maxOutputTokens: options.maxOutput,
    background,
    storeResponse: background || Boolean(options.previousResponseId),
    previousResponseId: options.previousResponseId,
  });
}

export function buildRequestBody({
  modelConfig,
  reasoningEffort,
  reasoningMode,
  systemPrompt,
  userPrompt,
  searchEnabled,
  maxOutputTokens,
  background,
  storeResponse,
  previousResponseId,
}: BuildRequestBodyParams): OracleRequestBody {
  const searchToolType: ToolConfig["type"] = modelConfig.searchToolType ?? "web_search_preview";
  const reasoning =
    modelConfig.reasoning || reasoningEffort || reasoningMode
      ? {
          ...(modelConfig.reasoning ?? {}),
          ...(reasoningEffort ? { effort: reasoningEffort } : {}),
          ...(reasoningMode ? { mode: reasoningMode } : {}),
        }
      : undefined;
  return {
    model: modelConfig.apiModel ?? modelConfig.model,
    previous_response_id: previousResponseId ? previousResponseId : undefined,
    instructions: systemPrompt,
    input: [
      {
        role: "user",
        content: [
          {
            type: "input_text",
            text: userPrompt,
          },
        ],
      },
    ],
    tools:
      searchEnabled && modelConfig.supportsSearch !== false
        ? [{ type: searchToolType }]
        : undefined,
    reasoning,
    max_output_tokens: maxOutputTokens,
    background: background ? true : undefined,
    store: storeResponse ? true : undefined,
  };
}

export async function renderPromptMarkdown(
  options: Pick<RunOracleOptions, "prompt" | "file" | "system" | "maxFileSizeBytes">,
  deps: { cwd?: string; fs?: MinimalFsModule } = {},
): Promise<string> {
  const cwd = deps.cwd ?? process.cwd();
  const fsModule = deps.fs ?? createFsAdapter(fs);
  const files = await readFiles(options.file ?? [], {
    cwd,
    fsModule,
    maxFileSizeBytes: options.maxFileSizeBytes,
  });
  const sections = createFileSections(files, cwd);
  const systemPrompt = options.system?.trim() || DEFAULT_SYSTEM_PROMPT;
  const userPrompt = (options.prompt ?? "").trim();
  const lines = ["[SYSTEM]", systemPrompt, ""];
  lines.push("[USER]", userPrompt, "");
  lines.push(formatFileSections(sections));
  return lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
}
