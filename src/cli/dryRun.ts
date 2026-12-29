import chalk from "chalk";
import {
  TOKENIZER_OPTIONS,
  estimateRequestTokens,
  buildPrompt,
  readFiles,
  getFileTokenStats,
  printFileTokenStats,
  type RunOracleOptions,
  type PreviewMode,
} from "../oracle.js";
import { resolveModelConfig } from "../oracle/modelResolver.js";
import { buildRunRequest } from "../oracle/request.js";
import {
  assembleBrowserPrompt,
  cleanupGeneratedBrowserBundles,
  type BrowserPromptArtifacts,
} from "../browser/prompt.js";

import type { BrowserSessionConfig } from "../sessionStore.js";
import { buildTokenEstimateSuffix, formatAttachmentLabel } from "../browser/promptSummary.js";
import { buildCookiePlan } from "../browser/policies.js";
import { describeBrowserControlPlan, formatBrowserControlPlan } from "../browser/controlPlan.js";
import { formatBrowserModelTarget } from "../browser/modelDisplay.js";

interface DryRunDeps {
  readFilesImpl?: typeof readFiles;
  assembleBrowserPromptImpl?: typeof assembleBrowserPrompt;
}

interface DryRunOptions {
  engine: "api" | "browser";
  runOptions: RunOracleOptions;
  cwd: string;
  version: string;
  log: (message: string) => void;
  writeJson?: (json: string) => void;
  browserConfig?: BrowserSessionConfig;
  previewMode?: PreviewMode;
}

export async function runDryRunSummary(
  options: DryRunOptions,
  deps: DryRunDeps = {},
): Promise<void> {
  if (options.engine === "browser") return runBrowserDryRun(options, deps);
  const { runOptions, cwd, version, log, writeJson = log, previewMode } = options;
  const readFilesImpl = deps.readFilesImpl ?? readFiles;
  const files = await readFilesImpl(runOptions.file ?? [], {
    cwd,
    maxFileSizeBytes: runOptions.maxFileSizeBytes,
  });
  const combinedPrompt = buildPrompt(runOptions.prompt ?? "", files, cwd);
  // Omit credentials so preview never fetches a provider catalog.
  const modelConfig = await resolveModelConfig(runOptions.model, {
    modelOverrides: runOptions.modelOverrides,
  });
  const request = buildRunRequest(runOptions, modelConfig, combinedPrompt);
  const tokenEstimate = estimateRequestTokens(request, modelConfig);
  const inputBudget = runOptions.maxInput ?? modelConfig.inputLimit;
  const stats = getFileTokenStats(files, {
    cwd,
    tokenizer: modelConfig.tokenizer,
    tokenizerOptions: TOKENIZER_OPTIONS,
    inputTokenBudget: inputBudget,
  });
  if (previewMode === "json") {
    writeJson(
      JSON.stringify(
        {
          engine: "api",
          model: runOptions.model,
          models: runOptions.models,
          systemPrompt: request.instructions,
          prompt: combinedPrompt,
          files: stats.stats.map(({ displayPath, tokens }) => ({ displayPath, tokens })),
          tokenEstimate,
          inputTokenBudget: inputBudget,
        },
        null,
        2,
      ),
    );
    return;
  }
  const headerLine = `[dry-run] Oracle (${version}) would call ${runOptions.model} with ~${tokenEstimate.toLocaleString()} tokens and ${files.length} files.`;
  log(chalk.cyan(headerLine));
  if (files.length === 0) {
    log(chalk.dim("[dry-run] No files matched the provided --file patterns."));
  }
  printFileTokenStats(stats, { inputTokenBudget: inputBudget, log });
  if (previewMode === "full") {
    log(chalk.bold("System Prompt"));
    log(request.instructions);
    log(chalk.bold("Assembled Prompt"));
    log(combinedPrompt);
  }
}

async function runBrowserDryRun(
  { runOptions, cwd, version, log, writeJson = log, browserConfig, previewMode }: DryRunOptions,
  deps: DryRunDeps,
): Promise<void> {
  const followUps = runOptions.browserFollowUps ?? [];
  const count = followUps.filter((entry) => entry.trim()).length;
  if (count > 0 && browserConfig?.researchMode === "deep") {
    throw new Error(
      "Browser follow-ups are not supported with Deep Research mode. Put the full research plan into the initial prompt or run a normal browser consult for multi-turn review.",
    );
  }
  const assemblePromptImpl = deps.assembleBrowserPromptImpl ?? assembleBrowserPrompt;
  const artifacts = await assemblePromptImpl(runOptions, { cwd });
  try {
    const suffix = buildTokenEstimateSuffix(artifacts);
    const displayModel = formatBrowserModelTarget({
      model: runOptions.model,
      desiredModel: browserConfig?.desiredModel,
      modelStrategy: browserConfig?.modelStrategy,
    });
    const label = previewMode ? "preview" : "dry-run";
    const action = previewMode ? "" : "would launch ";
    const headerLine = `[${label}] Oracle (${version}) ${action}browser mode (${displayModel}) with ~${artifacts.estimatedInputTokens.toLocaleString()} tokens${suffix}.`;
    log(chalk.cyan(headerLine));
    for (const line of formatBrowserControlPlan(describeBrowserControlPlan(browserConfig), label)) {
      log(chalk.dim(line));
    }
    logBrowserFollowUpSummary(count, log, label);
    if (browserConfig) log(chalk.bold(`[${label}] ${buildCookiePlan(browserConfig).description}`));
    if (!previewMode) {
      const mode = browserConfig?.archiveConversations ?? "auto";
      log(chalk.dim(`[dry-run] ChatGPT archive policy: ${mode}.`));
    }
    if (browserConfig?.completionMode === "observe") {
      log(
        chalk.dim(
          `[${label}] Browser answer wait: observe (stream progress wakes the standard completion check).`,
        ),
      );
    }
    logBrowserFileSummary(artifacts, log, label);
    if (previewMode === "json" || previewMode === "full") {
      const attachmentSummary = artifacts.attachments.map((attachment) => ({
        path: attachment.path,
        displayPath: attachment.displayPath,
        sizeBytes: attachment.sizeBytes,
      }));
      const previewPayload = {
        model: runOptions.model,
        engine: "browser",
        composerText: artifacts.composerText,
        attachments: attachmentSummary,
        inlineFileCount: artifacts.inlineFileCount,
        bundled: artifacts.bundled,
        tokenEstimate: artifacts.estimatedInputTokens,
        browserFollowUps: followUps,
      };
      log("");
      log(chalk.bold("Preview JSON"));
      writeJson(JSON.stringify(previewPayload, null, 2));
    }
    if (previewMode === "full") {
      log("");
      log(chalk.bold("Composer Text"));
      log(artifacts.composerText || chalk.dim("(empty prompt)"));
    }
  } finally {
    await cleanupGeneratedBrowserBundles(artifacts);
  }
}

function logBrowserFileSummary(
  artifacts: BrowserPromptArtifacts,
  log: (message: string) => void,
  label: string,
) {
  if (artifacts.attachments.length > 0) {
    const prefix = artifacts.bundled
      ? `[${label}] Bundled upload:`
      : `[${label}] Attachments to upload:`;
    log(chalk.bold(prefix));
    for (const attachment of artifacts.attachments) {
      log(`  • ${formatAttachmentLabel(attachment)}`);
    }
    if (artifacts.bundled) {
      log(
        chalk.dim(
          `  (bundled ${artifacts.bundled.originalCount} files into ${artifacts.bundled.bundlePath})`,
        ),
      );
    }
    return;
  }
  if (artifacts.inlineFileCount > 0) {
    log(chalk.bold(`[${label}] Inline file content:`));
    log(
      `  • ${artifacts.inlineFileCount} file${artifacts.inlineFileCount === 1 ? "" : "s"} pasted directly into the composer.`,
    );
    return;
  }
  log(chalk.dim(`[${label}] No files attached.`));
}

function logBrowserFollowUpSummary(
  count: number,
  log: (message: string) => void,
  label: string,
): void {
  if (count > 0) {
    log(chalk.bold(`[${label}] Browser follow-ups: ${count} additional prompt(s).`));
    log(
      chalk.dim(
        `[${label}] Multi-turn is explicit only: Oracle will send these prompts in order, but it never invents follow-ups automatically.`,
      ),
    );
  }
}
