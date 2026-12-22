import chalk from "chalk";
import {
  MODEL_CONFIGS,
  TOKENIZER_OPTIONS,
  DEFAULT_SYSTEM_PROMPT,
  buildPrompt,
  readFiles,
  getFileTokenStats,
  printFileTokenStats,
  type RunOracleOptions,
  type PreviewMode,
} from "../oracle.js";
import { isKnownModel } from "../oracle/modelResolver.js";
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
  browserConfig?: BrowserSessionConfig;
  previewMode?: PreviewMode;
}

export async function runDryRunSummary(
  options: DryRunOptions,
  deps: DryRunDeps = {},
): Promise<void> {
  if (options.engine === "browser") return runBrowserDryRun(options, deps);
  const { runOptions, cwd, version, log } = options;
  const readFilesImpl = deps.readFilesImpl ?? readFiles;
  const files = await readFilesImpl(runOptions.file ?? [], { cwd });
  const systemPrompt = runOptions.system?.trim() || DEFAULT_SYSTEM_PROMPT;
  const combinedPrompt = buildPrompt(runOptions.prompt ?? "", files, cwd);
  const modelConfig = isKnownModel(runOptions.model)
    ? MODEL_CONFIGS[runOptions.model]
    : MODEL_CONFIGS["gpt-5.1"];
  const tokenizer = modelConfig.tokenizer;
  const estimatedInputTokens = tokenizer(
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: combinedPrompt },
    ],
    TOKENIZER_OPTIONS,
  );
  const headerLine = `[dry-run] Oracle (${version}) would call ${runOptions.model} with ~${estimatedInputTokens.toLocaleString()} tokens and ${files.length} files.`;
  log(chalk.cyan(headerLine));
  if (files.length === 0) {
    log(chalk.dim("[dry-run] No files matched the provided --file patterns."));
    return;
  }
  const inputBudget = runOptions.maxInput ?? modelConfig.inputLimit;
  const stats = getFileTokenStats(files, {
    cwd,
    tokenizer,
    tokenizerOptions: TOKENIZER_OPTIONS,
    inputTokenBudget: inputBudget,
  });
  printFileTokenStats(stats, { inputTokenBudget: inputBudget, log });
}

async function runBrowserDryRun(
  { runOptions, cwd, version, log, browserConfig, previewMode }: DryRunOptions,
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
      log(JSON.stringify(previewPayload, null, 2));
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
