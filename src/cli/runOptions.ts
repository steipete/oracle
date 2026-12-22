import type { RunOracleOptions, ModelName, AzureOptions, ModelOverridesConfig } from "../oracle.js";
import { DEFAULT_MODEL, MODEL_CONFIGS } from "../oracle.js";
import type { UserConfig } from "../config.js";
import type { EngineMode } from "./engine.js";
import { resolveEngine } from "./engine.js";
import {
  normalizeModelOption,
  inferModelFromLabel,
  resolveApiModel,
  resolveEngineModel,
  normalizeBaseUrl,
} from "./options.js";
import { resolveGeminiModelId } from "../oracle/gemini.js";
import { resolveBrowserProvider } from "../browser/provider.js";
import { resolveOverriddenApiModel } from "../oracle/modelResolver.js";
import { PromptValidationError } from "../oracle/errors.js";
import { DEFAULT_BROWSER_MODEL, normalizeChatGptModelForBrowser } from "./browserConfig.js";
import { resolveConfiguredMaxFileSizeBytes } from "./fileSize.js";
import { isAzureOpenAICandidateModel } from "../oracle/providerRouting.js";

export interface ResolveRunOptionsInput {
  prompt: string;
  files?: string[];
  model?: string;
  models?: string[];
  engine?: EngineMode;
  userConfig?: UserConfig;
  env?: NodeJS.ProcessEnv;
}

export interface ResolvedRunOptions {
  runOptions: RunOracleOptions;
  resolvedEngine: EngineMode;
  engineCoercedToApi?: boolean;
}

export function resolveRunOptionsFromConfig({
  prompt,
  files = [],
  model,
  models,
  engine,
  userConfig,
  env = process.env,
}: ResolveRunOptionsInput): ResolvedRunOptions {
  const resolvedEngine = resolveEngine({
    engine,
    configEngine: userConfig?.engine,
    env,
  });
  const envEnginePreference = (env.ORACLE_ENGINE ?? "").trim().toLowerCase();
  const explicitApiEngineRequested = engine === "api" || (!engine && envEnginePreference === "api");
  const browserConfigured = userConfig?.engine === "browser" && !explicitApiEngineRequested;
  const envBrowserConfigured = !engine && envEnginePreference === "browser";
  const browserEngineRequested = engine === "browser" || browserConfigured || envBrowserConfigured;
  const requestedModelList = Array.isArray(models) ? models : [];
  const normalizedRequestedModels = requestedModelList
    .map((entry) => normalizeModelOption(entry))
    .filter(Boolean);

  const uniqueMultiModels = Array.from(new Set(normalizedRequestedModels.map(resolveApiModel)));
  const requestedModel = uniqueMultiModels[0] ?? normalizeModelOption(model ?? userConfig?.model);
  const cliModelArg = requestedModel || DEFAULT_MODEL;
  const singleBrowserModel = resolvedEngine === "browser" && !uniqueMultiModels.length;
  const engineModel =
    uniqueMultiModels[0] ??
    (singleBrowserModel ? resolveEngineModel(cliModelArg) : resolveApiModel(cliModelArg));
  // Browser label inference is intentionally engine-scoped: API model ids such as
  // gpt-5.6-luna must remain provider values even though browser mode rejects
  // unrecognized GPT-5.6 picker variants.
  const browserModel = singleBrowserModel
    ? normalizeChatGptModelForBrowser(inferModelFromLabel(cliModelArg))
    : engineModel;
  const isCodex = engineModel.startsWith("gpt-5.1-codex");
  const isClaude = engineModel.startsWith("claude");
  const isGrok = engineModel.startsWith("grok");

  const allModels = uniqueMultiModels.length ? uniqueMultiModels : [engineModel];
  const browserCompatibilityModels = uniqueMultiModels.length ? uniqueMultiModels : [browserModel];
  const hasNonBrowserCompatibleTarget =
    browserEngineRequested && browserCompatibilityModels.some((m) => !resolveBrowserProvider(m));
  if (hasNonBrowserCompatibleTarget) {
    throw new PromptValidationError(
      "Browser engine only supports GPT and Gemini models. Re-run with --engine api for Grok, Claude, or other models.",
      { engine: "browser", models: allModels },
    );
  }

  const azure = resolveAzureOptions(userConfig, env);
  const azureAutoApi =
    Boolean(azure?.endpoint) &&
    !browserEngineRequested &&
    allModels.some(isAzureOpenAICandidateModel);
  const engineCoercedToApi =
    resolvedEngine === "browser" && (isCodex || isClaude || isGrok || azureAutoApi);
  const fixedEngine: EngineMode =
    engineCoercedToApi || uniqueMultiModels.length > 0 ? "api" : resolvedEngine;
  const chosenModel =
    fixedEngine === "browser"
      ? requestedModel
        ? browserModel
        : DEFAULT_BROWSER_MODEL
      : (uniqueMultiModels[0] ?? (engineCoercedToApi ? resolveApiModel(cliModelArg) : engineModel));
  const promptWithSuffix =
    userConfig?.promptSuffix && userConfig.promptSuffix.trim().length > 0
      ? `${prompt.trim()}\n${userConfig.promptSuffix}`
      : prompt;

  const search = userConfig?.search !== "off";

  const heartbeatIntervalMs =
    userConfig?.heartbeatSeconds !== undefined ? userConfig.heartbeatSeconds * 1000 : 30_000;
  const maxFileSizeBytes = resolveConfiguredMaxFileSizeBytes(userConfig, env);

  // Each panel member resolves its own provider environment in resolveProviderRoute.
  const providerUrl = isClaude
    ? env.ANTHROPIC_BASE_URL
    : isGrok
      ? env.XAI_BASE_URL
      : env.OPENAI_BASE_URL;
  const baseUrl = normalizeBaseUrl(
    userConfig?.apiBaseUrl ?? (uniqueMultiModels.length ? undefined : providerUrl),
  );
  const apiModelOverrides = fixedEngine === "api" ? userConfig?.modelOverrides : undefined;
  const effectiveModelId = resolveEffectiveModelId(chosenModel, apiModelOverrides);

  const runOptions: RunOracleOptions = {
    prompt: promptWithSuffix,
    model: chosenModel,
    models: uniqueMultiModels.length > 0 ? uniqueMultiModels : undefined,
    file: files ?? [],
    maxFileSizeBytes,
    search,
    heartbeatIntervalMs,
    filesReport: userConfig?.filesReport,
    background: userConfig?.background,
    baseUrl,
    azure,
    effectiveModelId,
    modelOverrides: apiModelOverrides,
  };

  return { runOptions, resolvedEngine: fixedEngine, engineCoercedToApi };
}

function resolveAzureOptions(
  userConfig: UserConfig | undefined,
  env: NodeJS.ProcessEnv,
): AzureOptions | undefined {
  const endpoint = env.AZURE_OPENAI_ENDPOINT ?? userConfig?.azure?.endpoint;
  if (!endpoint?.trim()) {
    return undefined;
  }
  return {
    endpoint,
    deployment: env.AZURE_OPENAI_DEPLOYMENT ?? userConfig?.azure?.deployment,
    apiVersion: env.AZURE_OPENAI_API_VERSION ?? userConfig?.azure?.apiVersion,
  };
}

function resolveEffectiveModelId(model: ModelName, modelOverrides?: ModelOverridesConfig): string {
  // A user-config override of a known model's apiModel must win, since this id
  // becomes the on-wire request model id in run.ts (including for Gemini aliases).
  const overridden = resolveOverriddenApiModel(model, modelOverrides);
  if (overridden) {
    return overridden;
  }
  if (typeof model === "string" && model.startsWith("gemini")) {
    return resolveGeminiModelId(model);
  }
  const config = MODEL_CONFIGS[model as keyof typeof MODEL_CONFIGS];
  return config?.apiModel ?? model;
}
