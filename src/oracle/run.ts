import chalk from "chalk";
import kleur from "kleur";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { performance } from "node:perf_hooks";
import type {
  ClientLike,
  ModelConfig,
  OracleResponse,
  ResponseStreamLike,
  RunOracleDeps,
  RunOracleOptions,
  RunOracleResult,
  ModelName,
} from "./types.js";
import { DEFAULT_MODEL, DEFAULT_SYSTEM_PROMPT, TOKENIZER_OPTIONS } from "./config.js";
import { readFiles } from "./files.js";
import { buildPrompt, buildRequestBody } from "./request.js";
import { estimateRequestTokens } from "./tokenEstimate.js";
import { formatElapsed } from "./format.js";
import { formatFinishLine } from "./finishLine.js";
import { getFileTokenStats, printFileTokenStats } from "./tokenStats.js";
import {
  OracleResponseError,
  OracleTransportError,
  PromptValidationError,
  describeTransportError,
  toTransportError,
} from "./errors.js";
import { isCustomBaseUrl } from "./baseUrl.js";
import { createDefaultClientFactory } from "./client.js";
import { maskApiKey } from "./logging.js";
import { startHeartbeat } from "../heartbeat.js";
import { startOscProgress } from "./oscProgress.js";
import { createFsAdapter } from "./fsAdapter.js";
import { resolveGeminiModelId } from "./gemini.js";
import { resolveClaudeModelId } from "./claude.js";
import { renderMarkdownAnsi } from "../cli/markdownRenderer.js";
import { createMarkdownStreamer } from "markdansi";
import { executeBackgroundResponse } from "./background.js";
import { formatTokenEstimate, formatTokenValue, resolvePreviewMode } from "./runUtils.js";
import { estimateUsdCost } from "tokentally";
import {
  isOpenRouterBaseUrl,
  isProModel,
  resolveModelConfig,
  resolveOverriddenApiModel,
} from "./modelResolver.js";
import { validateProviderRouting } from "./providerRouting.js";
import {
  formatRouteTargetForLog,
  resolveProviderRoute,
  type ResolvedProviderRoute,
} from "./providerRoutePlan.js";

type MarkdownStreamer = ReturnType<typeof createMarkdownStreamer>;

const isStdoutTty = process.stdout.isTTY && chalk.level > 0;
const dim = (text: string): string => (isStdoutTty ? kleur.dim(text) : text);
// Default timeout for non-pro API runs (fast models) — give them up to 120s.
const DEFAULT_TIMEOUT_NON_PRO_MS = 120_000;
const DEFAULT_TIMEOUT_PRO_MS = 60 * 60 * 1000;
const GPT_5_6_API_MODELS = new Set(["gpt-5.6", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"]);
const REASONING_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);
const REASONING_MODES = new Set(["standard", "pro"]);
type ReasoningCapabilities = {
  efforts: ReadonlySet<string>;
  modes: ReadonlySet<string>;
};

// Astra has a narrower effort range than the GPT-5.6 API family. Keep this
// capability separate from GPT_5_6_API_MODELS so adding a model cannot
// accidentally inherit a family's exact option set.
const MODEL_REASONING_CAPABILITIES: ReadonlyMap<string, ReasoningCapabilities> = new Map([
  [
    "gpt-6.3-astra",
    { efforts: new Set(["low", "medium", "high", "xhigh", "max"]), modes: new Set(["standard"]) },
  ],
  ...[
    "gpt-6.2-astra",
    "gpt-6.2-sol",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6-sol",
    "gpt-6-luna",
  ].map((model): [string, ReasoningCapabilities] => [
    model,
    { efforts: new Set(["low", "medium", "high", "xhigh", "max"]), modes: REASONING_MODES },
  ]),
  ...["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"].map(
    (model): [string, ReasoningCapabilities] => [
      model,
      { efforts: new Set(["low", "medium", "high", "xhigh", "max"]), modes: new Set() },
    ],
  ),
  [
    "gpt-6-astra",
    { efforts: new Set(["low", "medium", "high", "xhigh", "max"]), modes: REASONING_MODES },
  ],
]);

const defaultWait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function formatProviderRouteLogLine(route: ResolvedProviderRoute, keySource: string): string {
  if (route.isAzureOpenAI) {
    return `Provider: Azure OpenAI | endpoint: ${formatRouteTargetForLog(route.azureEndpoint)} | deployment: ${route.azureDeploymentName || "none"} | key: ${keySource}`;
  }

  return `Provider: ${route.providerLabel} | base: ${route.base} | key: ${keySource}`;
}

function runtimeKeySource({
  route,
  providerMode,
  optionsApiKey,
}: {
  route: ResolvedProviderRoute;
  providerMode: string;
  optionsApiKey?: string;
}): string {
  if (
    optionsApiKey &&
    (route.isAzureOpenAI ||
      providerMode === "openai" ||
      route.provider === "openai" ||
      route.providerLabel === "OpenAI-compatible")
  ) {
    return "apiKey option";
  }
  if (route.isAzureOpenAI) {
    return "AZURE_OPENAI_API_KEY|OPENAI_API_KEY";
  }
  if (providerMode === "openai") {
    return "OPENAI_API_KEY";
  }
  if (isOpenRouterBaseUrl(route.baseUrl) || route.openRouterFallback || route.model.includes("/")) {
    return "OPENROUTER_API_KEY";
  }
  if (route.model.startsWith("gpt")) return "OPENAI_API_KEY";
  if (route.model.startsWith("gemini")) return "GEMINI_API_KEY";
  if (route.model.startsWith("claude")) return "ANTHROPIC_API_KEY";
  if (route.model.startsWith("grok")) return "XAI_API_KEY";
  return optionsApiKey ? "apiKey option" : route.keySource;
}

export function assertSupportedReasoningMode(
  model: ModelName,
  reasoningMode: NonNullable<RunOracleOptions["reasoningMode"]>,
  reasoningEffort?: RunOracleOptions["reasoningEffort"],
): void {
  const capabilities = MODEL_REASONING_CAPABILITIES.get(model);
  if (capabilities && !capabilities.modes.has(reasoningMode)) {
    const guidance =
      model === "gpt-6.3-astra" && reasoningMode === "pro"
        ? " Use --model gpt-6.2-astra --reasoning-mode pro to keep Pro."
        : "";
    throw new PromptValidationError(
      `Reasoning mode "${reasoningMode}" is not supported for ${model}.${guidance}`,
      { model, reasoningEffort, reasoningMode },
    );
  }
}

function validateReasoningOptions(
  options: RunOracleOptions,
  route: ResolvedProviderRoute,
  modelConfig?: Pick<ModelConfig, "reasoning">,
): void {
  const { reasoningEffort, reasoningMode } = options;
  const capabilities = GPT_5_6_API_MODELS.has(options.model)
    ? { efforts: REASONING_EFFORTS, modes: REASONING_MODES }
    : MODEL_REASONING_CAPABILITIES.get(options.model);
  const effectiveEffort = reasoningEffort ?? modelConfig?.reasoning?.effort;
  if (!reasoningEffort && !reasoningMode && !effectiveEffort) return;
  if (reasoningEffort && !REASONING_EFFORTS.has(reasoningEffort)) {
    throw new PromptValidationError(
      `Invalid reasoning effort "${reasoningEffort}". Expected none, low, medium, high, xhigh, or max.`,
      { model: options.model, reasoningEffort },
    );
  }
  if (reasoningMode && !REASONING_MODES.has(reasoningMode)) {
    throw new PromptValidationError(
      `Invalid reasoning mode "${reasoningMode}". Expected standard or pro.`,
      { model: options.model, reasoningMode },
    );
  }
  if ((reasoningEffort || reasoningMode) && !capabilities) {
    const option = reasoningMode
      ? `Reasoning mode "${reasoningMode}"`
      : `Reasoning effort "${reasoningEffort}"`;
    const guidance = reasoningMode
      ? `Use --model gpt-6.2-astra --reasoning-mode ${reasoningMode}.`
      : `Use --model ${DEFAULT_MODEL} --reasoning-effort ${reasoningEffort}.`;
    throw new PromptValidationError(`${option} is unavailable for ${options.model}. ${guidance}`, {
      model: options.model,
      reasoningEffort,
      reasoningMode,
    });
  }
  if (effectiveEffort && capabilities && !capabilities.efforts.has(effectiveEffort)) {
    throw new PromptValidationError(
      `Reasoning effort "${effectiveEffort}" is not supported for ${options.model}. Expected low, medium, high, xhigh, or max.`,
      { model: options.model, reasoningEffort: effectiveEffort, reasoningMode },
    );
  }
  if (reasoningMode) assertSupportedReasoningMode(options.model, reasoningMode, reasoningEffort);
  if (
    reasoningMode &&
    !route.isAzureOpenAI &&
    (route.openRouterFallback ||
      isOpenRouterBaseUrl(route.baseUrl) ||
      isCustomBaseUrl(route.baseUrl))
  ) {
    throw new PromptValidationError(
      "--reasoning-mode requires the OpenAI or Azure OpenAI Responses API; OpenRouter and custom --base-url routes use the Chat Completions adapter.",
      { model: options.model, reasoningMode },
    );
  }
}

export async function runOracle(
  options: RunOracleOptions,
  deps: RunOracleDeps = {},
): Promise<RunOracleResult> {
  const {
    apiKey: optionsApiKey = options.apiKey,
    cwd = process.cwd(),
    fs: fsModule = createFsAdapter(fs),
    log = console.log,
    write: sinkWrite = (_text: string) => true,
    allowStdout = true,
    stdoutWrite: stdoutWriteDep,
    now = () => performance.now(),
    clientFactory = createDefaultClientFactory(),
    client,
    wait = defaultWait,
  } = deps;
  const stdoutWrite = allowStdout
    ? (stdoutWriteDep ?? process.stdout.write.bind(process.stdout))
    : () => true;
  const isTty = allowStdout && isStdoutTty;
  const previewMode = resolvePreviewMode(options.previewMode ?? options.preview);
  const isPreview = Boolean(previewMode);

  const providerMode = options.provider ?? "auto";
  validateProviderRouting(
    {
      model: options.model,
      providerMode,
      azure: options.azure,
    },
    {
      onAzureDeploymentMissing: (state) => {
        if (!isPreview && !options.suppressHeader) {
          log(
            dim(
              `Provider: Azure OpenAI | endpoint: ${formatRouteTargetForLog(state.azureEndpoint)} | deployment: none | key: ${
                optionsApiKey ? "apiKey option" : "AZURE_OPENAI_API_KEY|OPENAI_API_KEY"
              }`,
            ),
          );
        }
      },
    },
  );
  const route = resolveProviderRoute({
    model: options.model,
    providerMode,
    azure: options.azure,
    baseUrl: options.baseUrl,
    apiKey: optionsApiKey,
    env: process.env,
  });
  const { isAzureOpenAI, azureDeploymentName } = route;
  const baseUrl = route.baseUrl;
  const openRouterFallback = route.openRouterFallback;
  validateReasoningOptions(options, route);

  const logVerbose = (message: string): void => {
    if (options.verbose) {
      log(dim(`[verbose] ${message}`));
    }
  };

  const apiKey = route.apiKey;
  if (!apiKey) {
    const envVar = isAzureOpenAI
      ? "AZURE_OPENAI_API_KEY (or OPENAI_API_KEY)"
      : providerMode === "openai"
        ? "OPENAI_API_KEY"
        : isOpenRouterBaseUrl(baseUrl) || openRouterFallback
          ? "OPENROUTER_API_KEY"
          : route.keySource;
    const browserModeHint = options.model.startsWith("gpt")
      ? ' If you have a ChatGPT Pro subscription, retry with --engine browser (or MCP engine:"browser" / preset:"chatgpt-pro-heavy"); browser mode uses your signed-in ChatGPT session instead of an API key.'
      : "";
    throw new PromptValidationError(
      `Missing ${envVar}. Set it via the environment or a .env file.${browserModeHint}`,
      {
        env: envVar,
      },
    );
  }

  const envVar = runtimeKeySource({ route, providerMode, optionsApiKey });

  const minPromptLength = Number.parseInt(process.env.ORACLE_MIN_PROMPT_CHARS ?? "10", 10);
  const promptLength = options.prompt?.trim().length ?? 0;
  // Enforce the short-prompt guardrail on pro-tier models because they're costly; cheaper models can run short prompts without blocking.
  const isProTierModel = isProModel(options.model) || options.reasoningMode === "pro";
  if (isProTierModel && !Number.isNaN(minPromptLength) && promptLength < minPromptLength) {
    throw new PromptValidationError(
      `Prompt is too short (<${minPromptLength} chars). This was likely accidental; please provide more detail.`,
      { minPromptLength, promptLength },
    );
  }

  const resolverOpenRouterApiKey =
    openRouterFallback || isOpenRouterBaseUrl(baseUrl) ? apiKey : undefined;
  const modelConfig = await resolveModelConfig(options.model, {
    baseUrl,
    openRouterApiKey: resolverOpenRouterApiKey,
    modelOverrides: options.modelOverrides,
  });
  if (modelConfig.lifecycle === "retired") {
    throw new PromptValidationError(
      `${options.model} retired on ${modelConfig.retirementDate}. Select a current model explicitly.`,
      { model: options.model },
    );
  }
  if (
    options.maxOutput &&
    modelConfig.maxOutputTokens &&
    options.maxOutput > modelConfig.maxOutputTokens
  ) {
    throw new PromptValidationError(
      `${options.model} supports at most ${modelConfig.maxOutputTokens} output tokens.`,
      { model: options.model, maxOutput: options.maxOutput },
    );
  }
  // Validate the resolved default as well as explicit flags. This catches a
  // model override such as Astra + reasoning.effort=none, while allowing an
  // explicit supported effort to replace an invalid bundled/overridden default.
  validateReasoningOptions(options, route, modelConfig);
  const isLongRunningModel = isProTierModel;
  const supportsBackground = modelConfig.supportsBackground !== false;
  const useBackground = supportsBackground ? (options.background ?? isLongRunningModel) : false;

  const inputTokenBudget = options.maxInput ?? modelConfig.inputLimit;
  const files = await readFiles(options.file ?? [], {
    cwd,
    fsModule,
    maxFileSizeBytes: options.maxFileSizeBytes,
  });
  const searchEnabled = options.search !== false;
  logVerbose(`cwd: ${cwd}`);
  let pendingNoFilesTip: string | null = null;
  let pendingShortPromptTip: string | null = null;
  if (files.length > 0) {
    const displayPaths = files
      .map((file) => path.relative(cwd, file.path) || file.path)
      .slice(0, 10)
      .join(", ");
    const extra = files.length > 10 ? ` (+${files.length - 10} more)` : "";
    logVerbose(`Attached files (${files.length}): ${displayPaths}${extra}`);
  } else {
    logVerbose("No files attached.");
    if (!isPreview) {
      pendingNoFilesTip =
        "Tip: no files attached — Oracle works best with project context. Add files via --file path/to/code or docs.";
    }
  }
  const shortPrompt = (options.prompt?.trim().length ?? 0) < 80;
  if (!isPreview && shortPrompt) {
    pendingShortPromptTip =
      "Tip: brief prompts often yield generic answers — aim for 6–30 sentences and attach key files.";
  }
  const fileTokenInfo = getFileTokenStats(files, {
    cwd,
    tokenizer: modelConfig.tokenizer,
    tokenizerOptions: TOKENIZER_OPTIONS,
    inputTokenBudget,
  });
  const totalFileTokens = fileTokenInfo.totalTokens;
  logVerbose(`Attached files use ${totalFileTokens.toLocaleString()} tokens`);

  const systemPrompt = options.system?.trim() || DEFAULT_SYSTEM_PROMPT;
  const promptWithFiles = buildPrompt(options.prompt, files, cwd);
  const fileCount = files.length;
  const richTty = allowStdout && process.stdout.isTTY && chalk.level > 0;
  const renderPlain = Boolean(options.renderPlain);
  const timeoutSeconds =
    options.timeoutSeconds === undefined || options.timeoutSeconds === "auto"
      ? isLongRunningModel
        ? DEFAULT_TIMEOUT_PRO_MS / 1000
        : DEFAULT_TIMEOUT_NON_PRO_MS / 1000
      : options.timeoutSeconds;
  const timeoutMs = timeoutSeconds * 1000;
  const httpTimeoutMs =
    typeof options.httpTimeoutMs === "number" &&
    Number.isFinite(options.httpTimeoutMs) &&
    options.httpTimeoutMs > 0
      ? options.httpTimeoutMs
      : timeoutMs;
  // Track the concrete model id we dispatch to (especially for Gemini preview aliases)
  const effectiveModelId =
    azureDeploymentName ??
    options.effectiveModelId ??
    // A user-config apiModel override (known models only) wins over Gemini alias remapping.
    resolveOverriddenApiModel(options.model, options.modelOverrides) ??
    (options.model.startsWith("gemini")
      ? resolveGeminiModelId(options.model)
      : (modelConfig.apiModel ?? modelConfig.model));
  if (!isPreview && options.previousResponseId) {
    log(dim(`Continuing from response ${options.previousResponseId}`));
  }
  const requestBody = buildRequestBody({
    modelConfig,
    reasoningEffort: options.reasoningEffort,
    reasoningMode: options.reasoningMode,
    systemPrompt,
    userPrompt: promptWithFiles,
    searchEnabled,
    maxOutputTokens: options.maxOutput,
    background: useBackground,
    // Storing makes follow-ups possible (Responses API chaining relies on stored response state).
    storeResponse: useBackground || Boolean(options.previousResponseId),
    previousResponseId: options.previousResponseId,
  });
  requestBody.model = effectiveModelId;
  const estimatedInputTokens = estimateRequestTokens(requestBody, modelConfig);
  const tokenLabel = formatTokenEstimate(estimatedInputTokens, (text) =>
    richTty ? chalk.green(text) : text,
  );
  const fileLabel = richTty ? chalk.magenta(fileCount.toString()) : fileCount.toString();
  const filesPhrase = fileCount === 0 ? "no files" : `${fileLabel} files`;
  const headerModelLabelBase = richTty ? chalk.cyan(modelConfig.model) : modelConfig.model;
  const headerModelSuffix =
    effectiveModelId !== modelConfig.model
      ? richTty
        ? chalk.gray(` (API: ${effectiveModelId})`)
        : ` (API: ${effectiveModelId})`
      : "";
  const headerLine = `Calling ${headerModelLabelBase}${headerModelSuffix} — ${tokenLabel} tokens, ${filesPhrase}.`;
  const shouldReportFiles =
    (options.filesReport || fileTokenInfo.totalTokens > inputTokenBudget) &&
    fileTokenInfo.stats.length > 0;
  if (!isPreview) {
    if (!options.suppressHeader) {
      log(headerLine);
      log(dim(formatProviderRouteLogLine(route, envVar)));
    }
    const maskedKey = maskApiKey(apiKey);
    if (maskedKey && options.verbose) {
      const resolvedSuffix =
        effectiveModelId !== modelConfig.model ? ` (API: ${effectiveModelId})` : "";
      log(dim(`Using ${envVar}=${maskedKey} for model ${modelConfig.model}${resolvedSuffix}`));
    }
    if (
      !options.suppressHeader &&
      (modelConfig.model === "gpt-5.1-pro" || modelConfig.model === "gpt-5.2-pro") &&
      effectiveModelId === "gpt-5.5-pro"
    ) {
      log(
        dim(
          `Note: \`${modelConfig.model}\` is a stable CLI alias; OpenAI API uses \`gpt-5.5-pro\`.`,
        ),
      );
    }
    if (effectiveModelId !== modelConfig.model) {
      log(dim(`Resolved model: ${modelConfig.model} → ${effectiveModelId}`));
    }
    if (options.background && !supportsBackground) {
      log(
        dim("Background runs are not supported for this model; streaming in foreground instead."),
      );
    }
    if (options.reasoningMode) {
      log(dim(`Reasoning mode: ${options.reasoningMode}`));
    }
    if (options.reasoningEffort) {
      log(dim(`Reasoning effort: ${options.reasoningEffort}`));
    }
    if (!options.suppressTips) {
      if (pendingNoFilesTip) {
        log(dim(pendingNoFilesTip));
      }
      if (pendingShortPromptTip) {
        log(dim(pendingShortPromptTip));
      }
    }
    if (isLongRunningModel) {
      log(dim("This model can take up to 60 minutes (usually replies much faster)."));
    }
    if (options.verbose || isLongRunningModel || httpTimeoutMs < timeoutMs) {
      const timeoutLine = `Timeouts | overall: ${formatElapsed(timeoutMs)} | transport: ${formatElapsed(httpTimeoutMs)}`;
      const timeoutNote =
        httpTimeoutMs < timeoutMs ? " | note: transport can fail before overall timeout" : "";
      log(dim(`${timeoutLine}${timeoutNote}`));
    }
    if (options.verbose || isLongRunningModel) {
      log(dim("Press Ctrl+C to cancel."));
    }
  }
  if (shouldReportFiles) {
    printFileTokenStats(fileTokenInfo, { inputTokenBudget, log });
  }
  if (estimatedInputTokens > inputTokenBudget) {
    throw new PromptValidationError(
      `Input too large (${estimatedInputTokens.toLocaleString()} tokens). Limit is ${inputTokenBudget.toLocaleString()} tokens.`,
      { estimatedInputTokens, inputTokenBudget },
    );
  }

  logVerbose(`Estimated tokens (request body): ${estimatedInputTokens.toLocaleString()}`);

  if (isPreview && previewMode) {
    if (previewMode === "json" || previewMode === "full") {
      log("Request JSON");
      log(JSON.stringify(requestBody, null, 2));
      log("");
    }
    if (previewMode === "full") {
      log("Assembled Prompt");
      log(promptWithFiles);
      log("");
    }
    log(
      `Estimated input tokens: ${estimatedInputTokens.toLocaleString()} / ${inputTokenBudget.toLocaleString()} (model: ${modelConfig.model})`,
    );
    return {
      mode: "preview",
      previewMode,
      requestBody,
      estimatedInputTokens,
      inputTokenBudget,
    };
  }

  const proxyCompatibleBaseUrl =
    !isAzureOpenAI && baseUrl && (isOpenRouterBaseUrl(baseUrl) || isCustomBaseUrl(baseUrl))
      ? baseUrl
      : undefined;
  const apiEndpoint = isAzureOpenAI
    ? undefined
    : modelConfig.model.startsWith("gemini")
      ? proxyCompatibleBaseUrl
      : proxyCompatibleBaseUrl
        ? proxyCompatibleBaseUrl
        : modelConfig.model.startsWith("claude")
          ? baseUrl
          : baseUrl;
  const clientInstance: ClientLike =
    client ??
    clientFactory(apiKey, {
      baseUrl: apiEndpoint,
      azure: isAzureOpenAI ? options.azure : undefined,
      model: options.model,
      resolvedModelId: modelConfig.model.startsWith("claude")
        ? resolveClaudeModelId(effectiveModelId)
        : modelConfig.model.startsWith("gemini")
          ? resolveGeminiModelId(effectiveModelId as ModelName)
          : effectiveModelId,
      httpTimeoutMs,
    });
  logVerbose("Dispatching request to API...");
  if (options.verbose) {
    log(""); // ensure verbose section is separated from Answer stream
  }
  const stopOscProgress = startOscProgress({
    label: useBackground ? "Waiting for API (background)" : "Waiting for API",
    targetMs: useBackground ? timeoutMs : Math.min(timeoutMs, 10 * 60_000),
    indeterminate: true,
    write: sinkWrite,
  });

  const runStart = now();
  let response: OracleResponse | null = null;
  let elapsedMs = 0;
  let sawTextDelta = false;
  let answerHeaderPrinted = false;
  const allowAnswerHeader = options.suppressAnswerHeader !== true;
  const timeoutExceeded = (): boolean => now() - runStart >= timeoutMs;
  const throwIfTimedOut = () => {
    if (timeoutExceeded()) {
      throw new OracleTransportError(
        "client-timeout",
        `Timed out waiting for API response after ${formatElapsed(timeoutMs)}.`,
      );
    }
  };
  const ensureAnswerHeader = () => {
    if (options.silent || answerHeaderPrinted) return;
    // Always add a separating newline for readability; optionally include the label depending on caller needs.
    log("");
    if (allowAnswerHeader) {
      log(chalk.bold("Answer:"));
    }
    answerHeaderPrinted = true;
  };

  try {
    if (useBackground) {
      response = await executeBackgroundResponse({
        client: clientInstance,
        requestBody,
        log,
        wait,
        heartbeatIntervalMs: options.heartbeatIntervalMs,
        now,
        maxWaitMs: timeoutMs,
      });
      elapsedMs = now() - runStart;
    } else {
      let stream: ResponseStreamLike;
      try {
        stream = await clientInstance.responses.stream(requestBody);
      } catch (streamInitError) {
        const transportError = toTransportError(streamInitError, requestBody.model);
        log(chalk.yellow(describeTransportError(transportError, timeoutMs)));
        throw transportError;
      }
      let heartbeatActive = false;
      let stopHeartbeat: (() => void) | null = null;
      const stopHeartbeatNow = () => {
        if (!heartbeatActive) {
          return;
        }
        heartbeatActive = false;
        stopHeartbeat?.();
        stopHeartbeat = null;
      };
      if (options.heartbeatIntervalMs && options.heartbeatIntervalMs > 0) {
        heartbeatActive = true;
        stopHeartbeat = startHeartbeat({
          intervalMs: options.heartbeatIntervalMs,
          log: (message) => log(message),
          isActive: () => heartbeatActive,
          makeMessage: (elapsedMs) => {
            const elapsedText = formatElapsed(elapsedMs);
            const remainingMs = Math.max(timeoutMs - elapsedMs, 0);
            const remainingLabel =
              remainingMs >= 60_000
                ? `${Math.ceil(remainingMs / 60_000)} min`
                : `${Math.max(1, Math.ceil(remainingMs / 1000))}s`;
            return `API connection active — ${elapsedText} elapsed. Timeout in ~${remainingLabel} if no response.`;
          },
        });
      }
      let markdownStreamer: MarkdownStreamer | null = null;
      const flushMarkdownStreamer = () => {
        if (!markdownStreamer) return;
        const rendered = markdownStreamer.finish();
        markdownStreamer = null;
        if (rendered) {
          stdoutWrite(rendered);
        }
      };
      try {
        markdownStreamer =
          isTty && !renderPlain
            ? createMarkdownStreamer({
                render: renderMarkdownAnsi,
                spacing: "single",
                mode: "hybrid",
              })
            : null;

        for await (const event of stream) {
          throwIfTimedOut();
          const isTextDelta = event.type === "chunk" || event.type === "response.output_text.delta";
          if (!isTextDelta) continue;

          stopOscProgress();
          stopHeartbeatNow();
          sawTextDelta = true;
          ensureAnswerHeader();
          if (options.silent || typeof event.delta !== "string") continue;

          // Always keep the log/bookkeeping sink up to date.
          sinkWrite(event.delta);
          if (renderPlain) {
            // Plain mode: stream directly to stdout regardless of write sink.
            stdoutWrite(event.delta);
            continue;
          }

          if (markdownStreamer) {
            const rendered = markdownStreamer.push(event.delta);
            if (rendered) {
              stdoutWrite(rendered);
            }
            continue;
          }

          // Non-TTY streams should still surface output; fall back to raw stdout.
          stdoutWrite(event.delta);
        }

        flushMarkdownStreamer();
        throwIfTimedOut();
      } catch (streamError) {
        // stream.abort() is not available on the interface
        flushMarkdownStreamer();
        stopHeartbeatNow();
        const transportError = toTransportError(streamError, requestBody.model);
        log(chalk.yellow(describeTransportError(transportError, timeoutMs)));
        throw transportError;
      }
      response = await stream.finalResponse();
      throwIfTimedOut();
      stopHeartbeatNow();
      elapsedMs = now() - runStart;
    }
  } finally {
    stopOscProgress();
  }

  if (!response) {
    throw new Error("API did not return a response.");
  }

  // We only add spacing when streamed text was printed.
  if (sawTextDelta && !options.silent) {
    if (renderPlain) {
      // Plain streaming already wrote chunks; ensure clean separation.
      stdoutWrite("\n");
    } else {
      // Separate streamed output from logs.
      log("");
    }
  }

  logVerbose(`Response status: ${response.status ?? "completed"}`);

  if (response.status && response.status !== "completed") {
    // API can reply `in_progress` even after the stream closes; give it a brief grace poll.
    if (response.id && response.status === "in_progress") {
      const polishingStart = now();
      const pollIntervalMs = 2_000;
      const maxWaitMs = 180_000;
      log(chalk.dim("Response still in_progress; polling until completion..."));
      // Short polling loop — we don't want to hang forever, just catch late finalization.
      while (now() - polishingStart < maxWaitMs) {
        throwIfTimedOut();
        await wait(pollIntervalMs);
        const refreshed = await clientInstance.responses.retrieve(response.id);
        if (refreshed.status === "completed") {
          response = refreshed;
          break;
        }
      }
    }

    if (response.status !== "completed") {
      const detail =
        response.error?.message || response.incomplete_details?.reason || response.status;
      log(
        chalk.yellow(
          `API ended the run early (status=${response.status}${response.incomplete_details?.reason ? `, reason=${response.incomplete_details.reason}` : ""}).`,
        ),
      );
      throw new OracleResponseError(`Response did not complete: ${detail}`, response);
    }
  }

  const answerText = extractTextOutput(response);
  if (!options.silent) {
    // Flag flips to true when streaming events arrive.
    if (sawTextDelta) {
      // Already handled above (rendered or streamed); avoid double-printing.
    } else {
      ensureAnswerHeader();
      // Render markdown to ANSI in rich TTYs unless the caller opts out with --render-plain.
      const printable = answerText
        ? renderPlain || !richTty
          ? answerText
          : renderMarkdownAnsi(answerText)
        : chalk.dim("(no text output)");
      sinkWrite(printable);
      if (!printable.endsWith("\n")) {
        sinkWrite("\n");
      }
      stdoutWrite(printable);
      if (!printable.endsWith("\n")) {
        stdoutWrite("\n");
      }
      log("");
    }
  }

  const rawUsage = response.usage ?? {};
  // The Responses API nests reasoning under output_tokens_details.
  const usage = {
    ...rawUsage,
    reasoning_tokens: rawUsage.reasoning_tokens ?? rawUsage.output_tokens_details?.reasoning_tokens,
  };
  const inputTokens = usage.input_tokens ?? estimatedInputTokens;
  const reasoningTokens = usage.reasoning_tokens ?? 0;
  // OpenAI counts reasoning inside output_tokens. xAI reports it outside output_tokens, so its
  // total is input plus output plus reasoning, and bills it at the output rate. Gateways that
  // fold reasoning into output_tokens break that sum.
  const reasoningOutsideOutput =
    modelConfig.provider === "xai" &&
    usage.total_tokens === (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0) + reasoningTokens;
  const outputTokens = (usage.output_tokens ?? 0) + (reasoningOutsideOutput ? reasoningTokens : 0);
  const totalTokens = usage.total_tokens ?? inputTokens + outputTokens;
  const pricing = modelConfig.pricing ?? undefined;
  const cachedInputTokens = Math.min(
    inputTokens,
    Math.max(0, usage.input_tokens_details?.cached_tokens ?? 0),
  );
  const cacheCreationInputTokens = Math.min(
    inputTokens - cachedInputTokens,
    Math.max(0, usage.input_tokens_details?.cache_write_tokens ?? 0),
  );
  const cost = pricing
    ? estimateUsdCost({
        usage: {
          inputTokens,
          uncachedInputTokens: inputTokens - cachedInputTokens - cacheCreationInputTokens,
          cachedInputTokens,
          cacheCreationInputTokens,
          outputTokens,
          reasoningTokens,
          totalTokens,
        },
        pricing: {
          inputUsdPerToken: pricing.inputPerToken,
          cachedInputUsdPerToken: pricing.cachedInputPerToken,
          cacheCreationInputUsdPerToken: pricing.cacheWritePerToken,
          outputUsdPerToken: pricing.outputPerToken,
        },
      })?.totalUsd
    : undefined;

  const effortLabel = options.reasoningEffort ?? modelConfig.reasoning?.effort;
  const reasoningLabel = [options.reasoningMode, effortLabel].filter(Boolean).join("/");
  const modelLabel = reasoningLabel ? `${modelConfig.model}[${reasoningLabel}]` : modelConfig.model;
  const sessionIdContainsModel =
    typeof options.sessionId === "string" &&
    options.sessionId.toLowerCase().includes(modelConfig.model.toLowerCase());
  const tokensDisplay = [inputTokens, outputTokens, reasoningTokens, totalTokens]
    .map((value, index) => formatTokenValue(value, usage, index))
    .join("/");
  const tokensPart = (() => {
    const parts = tokensDisplay.split("/");
    if (parts.length !== 4) return tokensDisplay;
    return `↑${parts[0]} ↓${parts[1]} ↻${parts[2]} Δ${parts[3]}`;
  })();

  const modelPart = sessionIdContainsModel ? null : modelLabel;
  const actualInput = usage.input_tokens;
  const estActualPart = (() => {
    if (!options.verbose) return null;
    if (actualInput === undefined) return null;
    const delta = actualInput - estimatedInputTokens;
    const deltaText =
      delta === 0
        ? ""
        : delta > 0
          ? ` (+${delta.toLocaleString()})`
          : ` (${delta.toLocaleString()})`;
    return `est→actual=${estimatedInputTokens.toLocaleString()}→${actualInput.toLocaleString()}${deltaText}`;
  })();

  const { line1, line2 } = formatFinishLine({
    elapsedMs,
    model: modelPart,
    costUsd: cost ?? null,
    tokensPart,
    summaryExtraParts: options.sessionId ? [`sid=${options.sessionId}`] : null,
    detailParts: [
      estActualPart,
      !searchEnabled ? "search=off" : null,
      files.length > 0 ? `files=${files.length}` : null,
    ],
  });

  if (!options.silent) {
    log("");
  }
  log(chalk.blue(line1));
  if (line2) {
    log(dim(line2));
  }

  return {
    mode: "live",
    response,
    usage: {
      inputTokens,
      outputTokens,
      reasoningTokens,
      totalTokens,
      ...(cost != null ? { cost } : {}),
    },
    elapsedMs,
  };
}

export function extractTextOutput(response: OracleResponse): string {
  if (Array.isArray(response.output_text) && response.output_text.length > 0) {
    return response.output_text.join("\n");
  }
  if (Array.isArray(response.output)) {
    const segments: string[] = [];
    for (const item of response.output) {
      if (Array.isArray(item.content)) {
        for (const chunk of item.content) {
          if (chunk && (chunk.type === "output_text" || chunk.type === "text") && chunk.text) {
            segments.push(chunk.text);
          }
        }
      } else if (typeof item.text === "string") {
        segments.push(item.text);
      }
    }
    return segments.join("\n");
  }
  return "";
}
