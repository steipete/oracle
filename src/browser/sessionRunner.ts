import chalk from "chalk";
import type { RunOracleOptions, UsageSummary } from "../oracle.js";
import { formatTokenSummary } from "../oracle/runUtils.js";
import { formatFinishLine } from "../oracle/finishLine.js";
import type {
  BrowserModelSelectionEvidence,
  BrowserRunWarning,
  BrowserSessionConfig,
  BrowserRuntimeMetadata,
  SessionArtifact,
} from "../sessionStore.js";
import { resolveBrowserExecutor, type BrowserExecutor } from "./executor.js";
import type { BrowserRunOptions, BrowserRunResult } from "../browserMode.js";
import { DEFAULT_BROWSER_CONFIG } from "./config.js";
import { redactBrowserConfigForDebugLog } from "./configLogging.js";
import {
  assembleBrowserPrompt,
  cleanupGeneratedBrowserBundles,
  materializeBrowserFallback,
} from "./prompt.js";
import { BrowserAutomationError, BrowserRunCancelledError } from "../oracle/errors.js";
import type { BrowserLogger } from "./types.js";
import {
  appendArtifacts,
  saveBrowserTranscriptArtifact,
  saveDeepResearchReportArtifact,
} from "./artifacts.js";
import {
  formatBrowserModelSelectionEvidence,
  formatBrowserThinkingSelectionEvidence,
  formatBrowserModelTarget,
  resolveBrowserModelDisplayName,
} from "./modelDisplay.js";

export interface BrowserExecutionResult extends Pick<
  BrowserRunResult,
  | "archive"
  | "modelSelection"
  | "thinkingSelection"
  | "providerNativeCapture"
  | "warnings"
  | "answerText"
  | "artifacts"
  | "savedFiles"
  | "noFocus"
> {
  usage: UsageSummary;
  fileCount?: number;
  elapsedMs: number;
  runtime: BrowserRuntimeMetadata;
}

interface RunBrowserSessionArgs {
  runOptions: RunOracleOptions;
  browserConfig: BrowserSessionConfig;
  cwd: string;
  log: (message?: string) => void;
  signal?: AbortSignal;
}

export interface BrowserSessionRunnerDeps {
  assemblePrompt?: typeof assembleBrowserPrompt;
  executeBrowser?: BrowserExecutor;
  persistRuntimeHint?: (
    runtime: BrowserRuntimeMetadata,
    modelSelection?: BrowserModelSelectionEvidence,
  ) => Promise<void> | void;
}

const LARGE_PRO_FAST_INPUT_TOKEN_THRESHOLD = 25_000;
const LARGE_PRO_FAST_ELAPSED_MS_THRESHOLD = 120_000;

function buildUnavailableModelSelectionEvidence(
  browserConfig: BrowserSessionConfig,
): BrowserModelSelectionEvidence | undefined {
  if (!browserConfig.desiredModel) {
    return undefined;
  }
  return {
    requestedModel: browserConfig.desiredModel,
    resolvedLabel: null,
    strategy: browserConfig.modelStrategy,
    status: "unavailable",
    verified: false,
    source: "config",
    capturedAt: new Date().toISOString(),
  };
}

function isRequestedProBrowserRun(
  runOptions: RunOracleOptions,
  browserConfig: BrowserSessionConfig,
  evidence?: BrowserModelSelectionEvidence,
): boolean {
  const candidates = [
    runOptions.model,
    browserConfig.desiredModel,
    evidence?.requestedModel,
    evidence?.resolvedLabel,
  ];
  return candidates.some((value) => typeof value === "string" && /\bpro\b/i.test(value));
}

export function buildBrowserRunWarnings(args: {
  runOptions: RunOracleOptions;
  browserConfig: BrowserSessionConfig;
  inputTokens: number;
  elapsedMs: number;
  modelSelection?: BrowserModelSelectionEvidence;
}): BrowserRunWarning[] {
  if (
    !isRequestedProBrowserRun(args.runOptions, args.browserConfig, args.modelSelection) ||
    args.inputTokens < LARGE_PRO_FAST_INPUT_TOKEN_THRESHOLD ||
    args.elapsedMs >= LARGE_PRO_FAST_ELAPSED_MS_THRESHOLD
  ) {
    return [];
  }
  return [
    {
      code: "browser-pro-fast-large-run",
      severity: "warning",
      message: `Large browser Pro run completed quickly (${(args.elapsedMs / 1000).toFixed(0)}s for ~${args.inputTokens.toLocaleString()} input tokens); verify the stored model selection evidence before claiming Pro Extended output.`,
      details: {
        inputTokens: args.inputTokens,
        elapsedMs: args.elapsedMs,
        requestedModel: args.modelSelection?.requestedModel ?? args.browserConfig.desiredModel,
        resolvedLabel: args.modelSelection?.resolvedLabel ?? null,
      },
    },
  ];
}

export async function runBrowserSessionExecution(
  { runOptions, browserConfig, cwd, log, signal }: RunBrowserSessionArgs,
  deps: BrowserSessionRunnerDeps = {},
): Promise<BrowserExecutionResult> {
  const assemblePrompt = deps.assemblePrompt ?? assembleBrowserPrompt;
  const persistRuntimeHint = deps.persistRuntimeHint;
  const inputTimeoutMs = browserConfig.inputTimeoutMs ?? DEFAULT_BROWSER_CONFIG.inputTimeoutMs;
  let preparationAbandoned = false;
  let preparationTimeout: ReturnType<typeof setTimeout> | undefined;
  let removePreparationAbortListener: (() => void) | undefined;
  let promptArtifacts: Awaited<ReturnType<typeof assembleBrowserPrompt>>;
  if (signal?.aborted) {
    throw new BrowserRunCancelledError();
  }
  const executeBrowser = deps.executeBrowser ?? (await resolveBrowserExecutor(runOptions));
  try {
    promptArtifacts = await Promise.race([
      assemblePrompt(runOptions, { cwd }).then(async (artifacts) => {
        if (preparationAbandoned) await cleanupGeneratedBrowserBundles(artifacts);
        return artifacts;
      }),
      new Promise<never>((_, reject) => {
        preparationTimeout = setTimeout(() => {
          preparationAbandoned = true;
          reject(
            new BrowserAutomationError(
              `Browser prompt preparation timed out after ${inputTimeoutMs}ms; increase --browser-input-timeout if local files need more time.`,
              {
                stage: "prepare-prompt",
                code: "prompt-preparation-timeout",
                timeoutMs: inputTimeoutMs,
              },
            ),
          );
        }, inputTimeoutMs);
      }),
      new Promise<never>((_, reject) => {
        if (!signal) return;
        const abort = () => {
          preparationAbandoned = true;
          reject(new BrowserRunCancelledError());
        };
        if (signal.aborted) {
          abort();
          return;
        }
        signal.addEventListener("abort", abort, { once: true });
        removePreparationAbortListener = () => signal.removeEventListener("abort", abort);
      }),
    ]);
  } finally {
    if (preparationTimeout) {
      clearTimeout(preparationTimeout);
    }
    removePreparationAbortListener?.();
  }
  try {
    return await executeAssembledBrowserSession({
      runOptions,
      browserConfig,
      log,
      promptArtifacts,
      executeBrowser,
      persistRuntimeHint,
      signal,
    });
  } finally {
    await cleanupGeneratedBrowserBundles(promptArtifacts);
  }
}

async function executeAssembledBrowserSession({
  runOptions,
  browserConfig,
  log,
  promptArtifacts,
  executeBrowser,
  persistRuntimeHint,
  signal,
}: {
  runOptions: RunOracleOptions;
  browserConfig: BrowserSessionConfig;
  log: (message?: string) => void;
  promptArtifacts: Awaited<ReturnType<typeof assembleBrowserPrompt>>;
  executeBrowser: BrowserExecutor;
  persistRuntimeHint: BrowserSessionRunnerDeps["persistRuntimeHint"];
  signal?: AbortSignal;
}): Promise<BrowserExecutionResult> {
  if (runOptions.verbose) {
    log(
      chalk.dim(
        `[verbose] Browser config: ${JSON.stringify(
          redactBrowserConfigForDebugLog({
            ...browserConfig,
          }),
        )}`,
      ),
    );
    log(chalk.dim(`[verbose] Browser prompt length: ${promptArtifacts.composerText.length} chars`));
    if (promptArtifacts.attachments.length > 0) {
      const attachmentList = promptArtifacts.attachments
        .map((attachment) => attachment.displayPath)
        .join(", ");
      log(chalk.dim(`[verbose] Browser attachments: ${attachmentList}`));
      if (promptArtifacts.bundled) {
        log(
          chalk.yellow(
            `[browser] Bundled ${promptArtifacts.bundled.originalCount} files into ${promptArtifacts.bundled.bundlePath}.`,
          ),
        );
      }
    } else if (
      runOptions.file &&
      runOptions.file.length > 0 &&
      promptArtifacts.attachmentMode === "inline"
    ) {
      log(chalk.dim("[verbose] Browser will paste file contents inline (no uploads)."));
    }
  }
  if (promptArtifacts.bundled) {
    log(
      chalk.dim(
        `Packed ${promptArtifacts.bundled.originalCount} files into 1 bundle (contents counted in token estimate).`,
      ),
    );
  }
  const launchModel = formatBrowserModelTarget({
    model: runOptions.model,
    desiredModel: browserConfig.desiredModel,
    modelStrategy: browserConfig.modelStrategy,
  });
  const headerLine = `Launching browser mode (${launchModel}) with ~${promptArtifacts.estimatedInputTokens.toLocaleString()} tokens.`;
  const automationLogger: BrowserLogger = (message) => {
    if (typeof message !== "string") return;
    const shouldAlwaysPrint =
      message.startsWith("[browser] ") &&
      /archive|fallback|follow-up|retry|thinking|research|manual login|login probe|waiting for chatgpt|remote debugging approval|browser slot|browser control|browser guidance|model selection|model picker/i.test(
        message,
      );
    if (!runOptions.verbose && !shouldAlwaysPrint) return;
    log(message);
  };
  automationLogger.verbose = Boolean(runOptions.verbose);
  automationLogger.sessionLog = runOptions.verbose ? log : () => {};

  log(headerLine);
  log(chalk.dim("This run can take up to an hour (usually ~10 minutes)."));
  if (runOptions.verbose) {
    log(chalk.dim("Chrome automation does not stream output; this may take a minute..."));
  }
  let fallbackSubmission: BrowserRunOptions["fallbackSubmission"] = undefined;
  if (promptArtifacts.fallback) {
    fallbackSubmission = {
      prompt: promptArtifacts.fallback.composerText,
      attachments: promptArtifacts.fallback.attachments,
      pendingBundle: promptArtifacts.fallback.pendingBundle ?? undefined,
      prepare: async () => {
        const prepared = await materializeBrowserFallback(promptArtifacts);
        if (!prepared || !fallbackSubmission) return;
        fallbackSubmission.prompt = prepared.composerText;
        fallbackSubmission.attachments = prepared.attachments;
        fallbackSubmission.pendingBundle = undefined;
      },
    };
  }
  const executionBrowserConfig = runOptions.browserResumeConversationUrl
    ? { ...browserConfig, resumeConversationUrl: runOptions.browserResumeConversationUrl }
    : browserConfig;
  let browserResult: BrowserRunResult;
  try {
    browserResult = await executeBrowser({
      prompt: promptArtifacts.composerText,
      model: runOptions.model,
      attachments: promptArtifacts.attachments,
      fallbackSubmission,
      config: executionBrowserConfig,
      log: automationLogger,
      heartbeatIntervalMs: runOptions.heartbeatIntervalMs,
      verbose: runOptions.verbose,
      sessionId: runOptions.sessionId,
      generateImagePath: runOptions.generateImage,
      outputPath: runOptions.outputPath,
      followUpPrompts: runOptions.browserFollowUps,
      signal,
      closeOwnedTabOnCancel: !executionBrowserConfig.keepBrowser,
      runtimeHintCb: async (runtime, modelSelection) => {
        if (!persistRuntimeHint) return;
        const runtimeWithController = {
          ...runtime,
          controllerPid: runtime.controllerPid ?? process.pid,
        };
        if (modelSelection) {
          await persistRuntimeHint(runtimeWithController, modelSelection);
        } else {
          await persistRuntimeHint(runtimeWithController);
        }
      },
    });
  } catch (error) {
    if (error instanceof BrowserAutomationError || error instanceof BrowserRunCancelledError) {
      throw error;
    }
    const message = error instanceof Error ? error.message : "Browser automation failed.";
    throw new BrowserAutomationError(message, { stage: "execute-browser" }, error);
  }
  const modelSelection =
    browserResult.modelSelection ?? buildUnavailableModelSelectionEvidence(browserConfig);
  if (modelSelection) {
    log(
      `[browser] Model selection evidence: ${formatBrowserModelSelectionEvidence(modelSelection, runOptions.model)}`,
    );
  }
  const thinkingSelection = browserResult.thinkingSelection;
  if (thinkingSelection) {
    log(
      `[browser] Thinking effort evidence: ${formatBrowserThinkingSelectionEvidence(thinkingSelection)}`,
    );
  }
  const warnings = buildBrowserRunWarnings({
    runOptions,
    browserConfig,
    inputTokens: promptArtifacts.estimatedInputTokens,
    elapsedMs: browserResult.tookMs,
    modelSelection,
  });
  for (const warning of warnings) {
    log(chalk.yellow(`[browser] ${warning.message}`));
  }
  const answerText = browserResult.answerMarkdown || browserResult.answerText || "";
  if (!runOptions.silent) {
    log(chalk.bold("Answer:"));
    log(answerText || chalk.dim("(no text output)"));
    log("");
  }
  const savedArtifacts = await ensureSessionArtifacts({
    sessionId: runOptions.sessionId,
    prompt: promptArtifacts.composerText,
    answerMarkdown: answerText,
    conversationUrl: browserResult.tabUrl,
    browserConfig,
    existingArtifacts: browserResult.artifacts,
    logger: automationLogger,
  });
  const usage = {
    inputTokens: promptArtifacts.estimatedInputTokens,
    outputTokens: browserResult.answerTokens,
    reasoningTokens: 0,
    totalTokens: promptArtifacts.estimatedInputTokens + browserResult.answerTokens,
  };
  const { attachments, bundled, inlineFileCount } = promptArtifacts;
  // A generated bundle replaces one attachment, alongside any native uploads.
  const fileCount =
    inlineFileCount + attachments.length + (bundled ? bundled.originalCount - 1 : 0);
  const { line1, line2 } = formatFinishLine({
    elapsedMs: browserResult.tookMs,
    model: `${resolveBrowserModelDisplayName({ model: runOptions.model, evidence: modelSelection })}[browser]`,
    tokensPart: formatTokenSummary(usage),
    detailParts: [fileCount > 0 ? `files=${fileCount}` : null],
  });
  log(chalk.blue(line1));
  if (line2) {
    log(chalk.dim(line2));
  }
  return {
    usage,
    fileCount,
    elapsedMs: browserResult.tookMs,
    runtime: {
      browserTransport: browserResult.browserTransport,
      chromePid: browserResult.chromePid,
      chromePort: browserResult.chromePort,
      chromeHost: browserResult.chromeHost,
      chromeBrowserWSEndpoint: browserResult.chromeBrowserWSEndpoint,
      chromeProfileRoot: browserResult.chromeProfileRoot,
      userDataDir: browserResult.userDataDir,
      chromeTargetId: browserResult.chromeTargetId,
      ownedRecoveryTarget: browserResult.ownedRecoveryTarget,
      tabUrl: browserResult.tabUrl,
      conversationId: browserResult.conversationId,
      promptSubmitted: browserResult.promptSubmitted,
      submittedPromptHash: browserResult.submittedPromptHash,
      researchPlan: browserResult.researchPlan,
      controllerPid: browserResult.controllerPid ?? process.pid,
    },
    archive: browserResult.archive,
    modelSelection,
    thinkingSelection,
    providerNativeCapture: browserResult.providerNativeCapture,
    warnings,
    answerText,
    artifacts: savedArtifacts,
    savedFiles: browserResult.savedFiles,
    noFocus: browserResult.noFocus,
  };
}

export async function ensureSessionArtifacts(params: {
  sessionId?: string;
  prompt: string;
  answerMarkdown: string;
  conversationUrl?: string;
  browserConfig: BrowserSessionConfig;
  existingArtifacts?: SessionArtifact[];
  logger: BrowserLogger;
}): Promise<SessionArtifact[] | undefined> {
  if (!params.sessionId || !params.answerMarkdown.trim()) {
    return params.existingArtifacts;
  }
  let artifacts = params.existingArtifacts;
  const hasReport = artifacts?.some((artifact) => artifact.kind === "deep-research-report");
  if (params.browserConfig.researchMode === "deep" && !hasReport) {
    const report = await saveDeepResearchReportArtifact({
      sessionId: params.sessionId,
      reportMarkdown: params.answerMarkdown,
      conversationUrl: params.conversationUrl,
      logger: params.logger,
    }).catch(() => null);
    artifacts = appendArtifacts(artifacts, [report]);
  }
  const hasTranscript = artifacts?.some((artifact) => artifact.kind === "transcript");
  if (!hasTranscript) {
    const transcript = await saveBrowserTranscriptArtifact({
      sessionId: params.sessionId,
      prompt: params.prompt,
      answerMarkdown: params.answerMarkdown,
      conversationUrl: params.conversationUrl,
      artifacts,
      logger: params.logger,
    }).catch(() => null);
    artifacts = appendArtifacts(artifacts, [transcript]);
  }
  return artifacts;
}
