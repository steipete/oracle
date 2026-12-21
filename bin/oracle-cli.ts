#!/usr/bin/env node
import { scopeSessionPathOption } from "../src/cli/sessionPathParsing.js";
import "dotenv/config";
import { fileURLToPath } from "node:url";
import { Command, Option } from "commander";
import type { OptionValues } from "commander";
import { resolveEngine, type EngineMode, defaultWaitPreference } from "../src/cli/engine.js";
import { shouldRequirePrompt } from "../src/cli/promptRequirement.js";
import { resolveDashPrompt } from "../src/cli/stdin.js";
import chalk from "chalk";
import type { SessionMetadata, SessionMode, BrowserSessionConfig } from "../src/sessionStore.js";
import { sessionStore, pruneOldSessions } from "../src/sessionStore.js";
import { DEFAULT_MODEL, MODEL_CONFIGS } from "../src/oracle/config.js";
import { isKnownModel, resolveOverriddenApiModel } from "../src/oracle/modelResolver.js";
import type {
  ApiProviderMode,
  ModelName,
  ModelOverridesConfig,
  PreviewMode,
  ReasoningEffort,
  ReasoningMode,
  RunOracleOptions,
} from "../src/oracle/types.js";
import { CHATGPT_URL } from "../src/browser/constants.js";
import { applyHelpStyling } from "../src/cli/help.js";
import {
  collectPaths,
  collectModelList,
  collectTextValues,
  parseFloatOption,
  parseIntOption,
  parseSearchOption,
  parseThinkingTimeOption,
  usesDefaultStatusFilters,
  resolvePreviewMode,
  normalizeModelOption,
  normalizeBaseUrl,
  resolveApiModel,
  resolveModelForEngineDiscovery,
  inferModelFromLabel,
  parseHeartbeatOption,
  parseTimeoutOption,
  parseDurationOption,
  mergePathLikeOptions,
  dedupePathInputs,
} from "../src/cli/options.js";
import { copyToClipboard } from "../src/cli/clipboard.js";
import { DEFAULT_BROWSER_MODEL } from "../src/cli/browserConfig.js";
import { buildMarkdownBundle } from "../src/cli/markdownBundle.js";
import {
  detachedCancellationExitCode,
  shouldDetachSession,
  shouldExitAfterTopLevelSigint,
  stopDetachedWorker,
} from "../src/cli/detach.js";
import {
  clearDetachedSessionCancellation,
  detachedSessionCancellationPath,
  launchDetachedSession,
  requestDetachedSessionCancellation,
  waitForDetachedSessionCancellation,
} from "../src/cli/detachedSession.js";
import { applyHiddenAliases } from "../src/cli/hiddenAliases.js";
import type { BrowserSessionRunnerDeps } from "../src/browser/sessionRunner.js";
import { isMediaFile } from "../src/browser/prompt.js";
import { formatCompactNumber } from "../src/cli/format.js";
import { formatIntroLine } from "../src/cli/tagline.js";
import { warnIfOversizeBundle } from "../src/cli/bundleWarnings.js";
import { formatRenderedMarkdown } from "../src/cli/renderOutput.js";
import { resolveRenderFlag, resolveRenderPlain } from "../src/cli/renderFlags.js";
import { resolveGeminiModelId } from "../src/oracle/geminiModels.js";
import type { StatusOptions } from "../src/cli/sessionCommand.js";
import { formatCliError, isErrorLogged } from "../src/cli/errorUtils.js";
import { resolveOutputPath } from "../src/cli/writeOutputPath.js";
import { getCliVersion } from "../src/version.js";
import {
  resolveNotificationSettings,
  deriveNotificationSettingsFromMetadata,
  type NotificationSettings,
} from "../src/cli/notifier.js";
import { loadUserConfig, type UserConfig } from "../src/config.js";
import { shouldBlockDuplicatePrompt } from "../src/cli/duplicatePromptGuard.js";
import { resolveRemoteServiceConfig } from "../src/remote/remoteServiceConfig.js";
import { resolveConfiguredMaxFileSizeBytes } from "../src/cli/fileSize.js";
import {
  isAzureOpenAICandidateModel,
  validateProviderRouting,
} from "../src/oracle/providerRouting.js";
import { buildSessionLifecycle, formatSessionLifecycleBlock } from "../src/cli/sessionLifecycle.js";
import {
  buildDetachedPerfTraceEnv,
  createPerfTrace,
  isTraceValueFlag,
} from "../src/cli/perfTrace.js";
import { resolveBrowserFollowupReference } from "../src/cli/followup.js";
import { BrowserRunCancelledError } from "../src/oracle/errors.js";

interface CliOptions extends OptionValues {
  prompt?: string;
  message?: string;
  file?: string[];
  maxFileSizeBytes?: number;
  include?: string[];
  files?: string[];
  path?: string[];
  paths?: string[];
  render?: boolean;
  model: string;
  models?: string[];
  reasoningEffort?: ReasoningEffort;
  reasoningMode?: ReasoningMode;
  force?: boolean;
  slug?: string;
  filesReport?: boolean;
  maxInput?: number;
  maxOutput?: number;
  system?: string;
  silent?: boolean;
  search?: boolean;
  preview?: boolean | string;
  previewMode?: PreviewMode;
  apiKey?: string;
  session?: string;
  execSession?: string;
  followup?: string;
  followupModel?: string;
  notify?: boolean;
  notifySound?: boolean;
  renderMarkdown?: boolean;
  sessionId?: string;
  engine?: EngineMode;
  browser?: boolean;
  timeout?: number | "auto";
  background?: boolean;
  httpTimeout?: number;
  zombieTimeout?: number;
  zombieLastActivity?: boolean;
  browserChromeProfile?: string;
  browserChromePath?: string;
  browserCookiePath?: string;
  browserAttachRunning?: boolean;
  chatgptUrl?: string;
  browserUrl?: string;
  browserTimeout?: string;
  browserInputTimeout?: string;
  browserApprovalWait?: string;
  browserAttachmentTimeout?: string;
  browserProfileLockTimeout?: string;
  browserMaxConcurrentTabs?: string;
  browserCookieWait?: string;
  browserCookieSync?: boolean;
  browserNoCookieSync?: boolean;
  browserInlineCookiesFile?: string;
  browserCookieNames?: string;
  browserInlineCookies?: string;
  browserHeadless?: boolean;
  browserHideWindow?: boolean;
  browserNoFocus?: boolean;
  browserKeepBrowser?: boolean;
  browserTab?: string;
  browserModelStrategy?: "select" | "current" | "ignore";
  browserManualLogin?: boolean;
  browserManualLoginProfileDir?: string;
  copyProfile?: string;
  browserThinkingTime?: "light" | "standard" | "extended" | "extra-high" | "pro" | "heavy";
  browserCaptureProviderNative?: boolean;
  browserResearch?: "off" | "search" | "deep";
  browserFollowUp?: string[];
  browserAllowCookieErrors?: boolean;
  browserAttachments?: string;
  browserInlineFiles?: boolean;
  browserBundleFiles?: boolean;
  browserBundleFormat?: "auto" | "text" | "zip";
  remoteChrome?: string;
  browserPort?: number;
  browserDebugPort?: number;
  remoteHost?: string;
  remoteToken?: string;
  youtube?: string;
  generateImage?: string;
  editImage?: string;
  output?: string;
  aspect?: string;
  geminiShowThoughts?: boolean;
  geminiFallback?: boolean;
  geminiBrowserMode?: "auto" | "http" | "dom";
  copyMarkdown?: boolean;
  copy?: boolean;
  verbose?: boolean;
  debugHelp?: boolean;
  heartbeat?: number;
  status?: boolean;
  dryRun?: boolean;
  route?: boolean;
  preflight?: boolean;
  perfTrace?: boolean;
  perfTracePath?: string;
  // tri-state: `true` (forced wait), `false` (forced detach), `undefined` (auto)
  wait?: boolean;
  provider?: ApiProviderMode;
  baseUrl?: string;
  azure?: boolean;
  azureEndpoint?: string;
  azureDeployment?: string;
  azureApiVersion?: string;
  showModelId?: boolean;
  retainHours?: number;
  writeOutput?: string;
  writeArtifacts?: boolean;
  writeOutputPath?: string;
  allowPartial?: boolean;
  partial?: "fail" | "ok";
}

type ResolvedCliOptions = Omit<CliOptions, "model"> & {
  model: ModelName;
  models?: ModelName[];
  effectiveModelId?: string;
  modelOverrides?: ModelOverridesConfig;
  writeOutputPath?: string;
  previousResponseId?: string;
  followupSessionId?: string;
  followupModel?: string;
  browserResumeConversationUrl?: string;
};

interface RestartCommandOptions {
  // tri-state: `true` (forced wait), `false` (forced detach), `undefined` (auto)
  wait?: boolean;
  remoteHost?: string;
  remoteToken?: string;
}

const VERSION = getCliVersion();
const CLI_ENTRYPOINT = fileURLToPath(import.meta.url);
const LEGACY_FLAG_ALIASES = new Map<string, string>([
  ["--[no-]notify", "--notify"],
  ["--[no-]notify-sound", "--notify-sound"],
  ["--[no-]background", "--background"],
]);
const legacyNormalizedArgv = process.argv.map((arg, index) => {
  if (index < 2) return arg;
  return LEGACY_FLAG_ALIASES.get(arg) ?? arg;
});
const rawCliArgs = legacyNormalizedArgv.slice(2);
const hasCliEntrypointArg = rawCliArgs[0] === CLI_ENTRYPOINT;
const originalUserCliArgs = hasCliEntrypointArg ? rawCliArgs.slice(1) : rawCliArgs;
const perfTraceArgs = normalizePerfTraceArgs(originalUserCliArgs);
const userCliArgs = perfTraceArgs.args;
const normalizedArgv = [
  ...legacyNormalizedArgv.slice(0, 2),
  ...(hasCliEntrypointArg ? [CLI_ENTRYPOINT] : []),
  ...userCliArgs,
];
const routingCliArgs = stripPerfTraceArgs(userCliArgs);
const isTty = process.stdout.isTTY;
const perfTrace = createPerfTrace({
  value: perfTraceArgs.value,
  argv: userCliArgs,
  version: VERSION,
});
process.once("exit", (code) => {
  try {
    perfTrace.flush(code);
  } catch (error) {
    console.error(`Failed to write perf trace: ${error instanceof Error ? error.message : error}`);
  }
});

function stripPerfTraceArgs(args: string[]): string[] {
  const stripped: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--perf-trace") continue;
    if (arg === "--perf-trace-path") {
      index += 1;
      continue;
    }
    if (arg.startsWith("--perf-trace-path=")) continue;
    stripped.push(arg);
  }
  return stripped;
}

function normalizePerfTraceArgs(args: string[]): {
  args: string[];
  error?: string;
  value?: boolean | string;
} {
  const normalized: string[] = [];
  let skipNextValue = false;
  let value: boolean | string | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (skipNextValue) {
      normalized.push(arg);
      skipNextValue = false;
      continue;
    }
    if (arg === "--") {
      normalized.push(...args.slice(index));
      break;
    }
    if (arg.startsWith("--perf-trace=")) {
      const tracePath = arg.slice("--perf-trace=".length);
      if (tracePath) {
        normalized.push("--perf-trace", "--perf-trace-path", tracePath);
        value = tracePath;
      } else {
        normalized.push("--perf-trace");
        value = true;
      }
      continue;
    }
    if (arg === "--perf-trace-path") {
      const tracePath = args[index + 1];
      if (!tracePath || tracePath.startsWith("-")) {
        return { args: normalized, error: "option '--perf-trace-path <path>' argument missing" };
      }
      normalized.push(arg, tracePath);
      value = tracePath;
      index += 1;
      continue;
    }
    if (arg.startsWith("--perf-trace-path=") && !arg.slice("--perf-trace-path=".length)) {
      return { args: normalized, error: "option '--perf-trace-path <path>' argument missing" };
    }
    if (arg.startsWith("--perf-trace-path=")) {
      value = arg.slice("--perf-trace-path=".length);
    } else if (arg === "--perf-trace") {
      value ??= true;
    }

    normalized.push(arg);
    const equalsIndex = arg.indexOf("=");
    const flag = equalsIndex >= 0 ? arg.slice(0, equalsIndex) : arg;
    skipNextValue = equalsIndex < 0 && isTraceValueFlag(flag);
  }

  return { args: normalized, value };
}

const doctorArgIndex = routingCliArgs.indexOf("doctor");
const doctorJsonRequested =
  doctorArgIndex >= 0 && routingCliArgs.slice(doctorArgIndex).includes("--json");
const docsArgIndex = routingCliArgs.indexOf("docs");
const docsCheckRequested = docsArgIndex >= 0 && routingCliArgs[docsArgIndex + 1] === "check";
const suppressIntro =
  doctorJsonRequested ||
  docsCheckRequested ||
  (routingCliArgs[0] === "bridge" &&
    (routingCliArgs[1] === "codex-config" || routingCliArgs[1] === "claude-config"));

const program = new Command();
let introPrinted = false;
program.hook("preAction", (_thisCommand, actionCommand) => {
  perfTrace.mark("pre-action", { command: actionCommand.name() || "root" });
  if (suppressIntro) return;
  if (introPrinted) return;
  console.log(formatIntroLine(VERSION, { env: process.env, richTty: isTty }));
  introPrinted = true;
});
applyHelpStyling(program, VERSION, isTty);
program.hook("preAction", async (thisCommand, actionCommand) => {
  if (actionCommand !== program) {
    return;
  }
  if (routingCliArgs.some((arg) => arg === "--help" || arg === "-h")) {
    return;
  }
  if (routingCliArgs.length === 0) {
    // Let the root action handle zero-arg entry (help + hint to `oracle tui`).
    return;
  }
  const opts = thisCommand.optsWithGlobals() as CliOptions;
  applyHiddenAliases(opts, (key, value) => thisCommand.setOptionValue(key, value));
  const positional = thisCommand.args?.[0] as string | undefined;
  if (!opts.prompt && positional) {
    opts.prompt = positional;
    thisCommand.setOptionValue("prompt", positional);
  }
  const resolvedPrompt = await resolveDashPrompt(opts.prompt);
  if (resolvedPrompt !== opts.prompt) {
    opts.prompt = resolvedPrompt;
    thisCommand.setOptionValue("prompt", resolvedPrompt);
  }
  if (shouldRequirePrompt(routingCliArgs, opts)) {
    console.log(
      chalk.yellow('Prompt is required. Provide it via --prompt "<text>" or positional [prompt].'),
    );
    thisCommand.help({ error: true });
    return;
  }
});
program
  .name("oracle")
  .description(
    "One-shot GPT-5.5 Pro / GPT-5.5 / GPT-5.1 Codex tool for hard questions that benefit from large file context and server-side search.",
  )
  .version(VERSION)
  .argument("[prompt]", "Prompt text (shorthand for --prompt).")
  .option("-p, --prompt <text>", "User prompt to send to the model.")
  .addOption(new Option("--message <text>", "Alias for --prompt.").hideHelp())
  .option(
    "--followup <sessionId|responseId>",
    "Continue a stored ChatGPT browser conversation or an OpenAI/Azure Responses API run.",
  )
  .option(
    "--followup-model <model>",
    "For multi-model API sessions, choose which model response to continue from.",
  )
  .option(
    "-f, --file <paths...>",
    "Files/directories or glob patterns to attach (prefix with !pattern to exclude). Oversized files are rejected automatically (default cap: 1 MB; configurable via ORACLE_MAX_FILE_SIZE_BYTES or config.maxFileSizeBytes).",
    collectPaths,
    [],
  )
  .option(
    "--max-file-size-bytes <bytes>",
    "Reject files larger than this many bytes.",
    parseIntOption,
  )
  .addOption(
    new Option("--include <paths...>", "Alias for --file.")
      .argParser(collectPaths)
      .default([])
      .hideHelp(),
  )
  .addOption(
    new Option("--files <paths...>", "Alias for --file.")
      .argParser(collectPaths)
      .default([])
      .hideHelp(),
  )
  .addOption(
    new Option("--path <paths...>", "Alias for --file.")
      .argParser(collectPaths)
      .default([])
      .hideHelp(),
  )
  .addOption(
    new Option("--paths <paths...>", "Alias for --file.")
      .argParser(collectPaths)
      .default([])
      .hideHelp(),
  )
  .addOption(
    new Option(
      "--copy-markdown",
      "Copy the assembled markdown bundle to the clipboard; pair with --render to print it too.",
    ).default(false),
  )
  .addOption(new Option("--copy").hideHelp().default(false))
  .option("-s, --slug <words>", "Custom session slug (3-5 words).")
  .option(
    "-m, --model <model>",
    "Model to target (browser default: gpt-6-pro; API default follows the current model catalog). Explicit model IDs and provider aliases remain available. Browser models require matching visible picker evidence; see oracle docs models.",
    normalizeModelOption,
  )
  .addOption(
    new Option(
      "--models <models>",
      'Comma-separated API model list to query in parallel (e.g., "gpt-6.3-astra,gemini-4-carbon").',
    )
      .argParser(collectModelList)
      .default([]),
  )
  .addOption(
    new Option(
      "--reasoning-effort <effort>",
      "Reasoning effort for GPT-6, GPT-5.6, and Claude 5 API models (Astra requires low or higher).",
    ).choices(["none", "low", "medium", "high", "xhigh", "max"]),
  )
  .addOption(
    new Option(
      "--reasoning-mode <mode>",
      'Responses API reasoning mode ("standard" or "pro"). GPT-6.3 Astra supports standard only.',
    ).choices(["standard", "pro"]),
  )
  .addOption(
    new Option(
      "-e, --engine <mode>",
      "Execution engine (api | browser). Browser engine: GPT models automate ChatGPT; Gemini models use a cookie-based client for gemini.google.com. If omitted, oracle picks api when OPENAI_API_KEY is set, otherwise browser.",
    ).choices(["api", "browser"]),
  )
  .addOption(
    new Option("--mode <mode>", "Alias for --engine (api | browser).")
      .choices(["api", "browser"])
      .hideHelp(),
  )
  .option(
    "--files-report",
    "Show token usage per attached file (also prints automatically when files exceed the token budget).",
    false,
  )
  .option("-v, --verbose", "Enable verbose logging for all operations.", false)
  .addOption(
    new Option(
      "--notify",
      "Desktop notification when a session finishes (default on unless CI/SSH).",
    ).default(undefined),
  )
  .addOption(new Option("--no-notify", "Disable desktop notifications.").default(undefined))
  .addOption(
    new Option("--notify-sound", "Play a notification sound on completion (default off).").default(
      undefined,
    ),
  )
  .addOption(new Option("--no-notify-sound", "Disable notification sounds.").default(undefined))
  .addOption(
    new Option(
      "--timeout <seconds|duration|auto>",
      "Overall timeout before aborting the API call (auto = 60m for Pro models, 120s otherwise).",
    )
      .argParser(parseTimeoutOption)
      .default("auto"),
  )
  .addOption(
    new Option(
      "--background",
      "Use Responses API background mode (create + retrieve) for API runs.",
    ).default(undefined),
  )
  .addOption(
    new Option("--no-background", "Disable Responses API background mode.").default(undefined),
  )
  .addOption(
    new Option("--http-timeout <ms|s|m|h>", "HTTP client timeout for API requests (default 20m).")
      .argParser((value) => parseDurationOption(value, "HTTP timeout"))
      .default(undefined),
  )
  .addOption(
    new Option(
      "--zombie-timeout <ms|s|m|h>",
      "Override stale-session cutoff used by `oracle status` (default 60m).",
    )
      .argParser((value) => parseDurationOption(value, "Zombie timeout"))
      .default(undefined),
  )
  .option(
    "--zombie-last-activity",
    "Base stale-session detection on last log activity instead of start time.",
    false,
  )
  .addOption(
    new Option(
      "--preview [mode]",
      "(alias) Preview the request without calling the model (summary | json | full). Deprecated: use --dry-run instead.",
    )
      .hideHelp()
      .choices(["summary", "json", "full"])
      .preset("summary"),
  )
  .addOption(
    new Option("--dry-run [mode]", "Preview without calling the model (summary | json | full).")
      .choices(["summary", "json", "full"])
      .preset("summary")
      .default(false),
  )
  .option("--route", "Print API provider route plan and exit.", false)
  .option("--preflight", "Check API provider readiness for the requested model(s) and exit.", false)
  .addOption(
    new Option(
      "--perf-trace",
      "Write CLI performance timing trace JSON (or set ORACLE_PERF_TRACE=1/path).",
    ).default(false),
  )
  .addOption(
    new Option(
      "--perf-trace-path <path>",
      "Write CLI performance timing trace JSON to an explicit path.",
    ).default(undefined),
  )
  .addOption(new Option("--exec-session <id>").hideHelp())
  .addOption(new Option("--session <id>").hideHelp())
  .addOption(
    new Option("--status", "Show stored sessions (alias for `oracle status`).")
      .default(false)
      .hideHelp(),
  )
  .option(
    "--render-markdown",
    "Print the assembled markdown bundle for prompt + files and exit; pair with --copy to put it on the clipboard.",
    false,
  )
  .option("--render", "Alias for --render-markdown.", false)
  .option(
    "--render-plain",
    "Render markdown without ANSI/highlighting (use plain text even in a TTY).",
    false,
  )
  .option(
    "--write-output <path>",
    "Write only the final assistant message to this file (overwrites; multi-model appends .<model> before the extension).",
  )
  .option(
    "--write-artifacts",
    "Also export captured browser files beside --write-output without overwriting existing files (browser runs only).",
    false,
  )
  .option("--allow-partial", "Exit 0 for multi-model runs when at least one model succeeds.", false)
  .addOption(
    new Option("--partial <mode>", "Multi-model failure policy (fail | ok).")
      .choices(["fail", "ok"])
      .default(undefined),
  )
  .option("--verbose-render", "Show render/TTY diagnostics when replaying sessions.", false)
  .addOption(
    new Option("--search <mode>", "Set server-side search behavior (on/off).")
      .argParser(parseSearchOption)
      .hideHelp(),
  )
  .addOption(
    new Option("--max-input <tokens>", "Override the input token budget for the selected model.")
      .argParser(parseIntOption)
      .hideHelp(),
  )
  .addOption(
    new Option("--max-output <tokens>", "Override the max output tokens for the selected model.")
      .argParser(parseIntOption)
      .hideHelp(),
  )
  .option(
    "--base-url <url>",
    "Override the OpenAI-compatible base URL for API runs (e.g. LiteLLM proxy endpoint).",
  )
  .addOption(
    new Option(
      "--provider <provider>",
      "Choose API provider routing: auto, openai, or azure. Use openai to ignore Azure env/config.",
    )
      .choices(["auto", "openai", "azure"])
      .default("auto"),
  )
  .option("--no-azure", "Disable Azure OpenAI routing for this run (same as --provider openai).")
  .option(
    "--azure-endpoint <url>",
    "Azure OpenAI Endpoint (e.g. https://resource.openai.azure.com/).",
  )
  .option("--azure-deployment <name>", "Azure OpenAI Deployment Name.")
  .option("--azure-api-version <version>", "Azure OpenAI API Version.")
  .addOption(
    new Option("--browser", "(deprecated) Use --engine browser instead.").default(false).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-chrome-profile <name>",
      "Chrome profile name/path for cookie reuse.",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-chrome-path <path>",
      "Explicit Chrome or Chromium executable path.",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-cookie-path <path>",
      "Explicit Chrome/Chromium cookie DB path for session reuse.",
    ),
  )
  .addOption(
    new Option(
      "--browser-attach-running",
      "Attach to a running local browser session instead of launching Chrome (defaults to 127.0.0.1:9222; combine with --remote-chrome to hint a different host:port).",
    ),
  )
  .addOption(
    new Option(
      "--chatgpt-url <url>",
      `Override the ChatGPT web URL (e.g., workspace/folder like https://chatgpt.com/g/.../project; default ${CHATGPT_URL}).`,
    ),
  )
  .addOption(
    new Option(
      "--browser-url <url>",
      `Alias for --chatgpt-url (default ${CHATGPT_URL}).`,
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-timeout <ms|s|m>",
      "Maximum time to wait for an answer (default 1200s / 20m).",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-input-timeout <ms|s|m>",
      "Maximum time to wait for the prompt textarea (default 60s).",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-approval-wait <duration>",
      "Wait for each Chrome remote-debugging approval prompt (default 20s; e.g. 5m).",
    ).env("ORACLE_BROWSER_APPROVAL_WAIT"),
  )
  .addOption(
    new Option(
      "--browser-attachment-timeout <ms|s|m>",
      "Maximum time to wait for attachment upload/readiness before clicking send (default 45s).",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-recheck-delay <ms|s|m|h>",
      "After an assistant timeout, wait this long then revisit the conversation to retry capture.",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-recheck-timeout <ms|s|m|h>",
      "Time budget for the delayed recheck attempt (default 120s).",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-reuse-wait <ms|s|m|h>",
      "Wait for a shared Chrome profile to appear before launching a new one (helps parallel runs).",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-profile-lock-timeout <ms|s|m|h>",
      "Wait for the shared manual-login profile lock before sending (serializes parallel runs).",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-max-concurrent-tabs <n>",
      "Soft limit for concurrent ChatGPT tabs sharing one manual-login profile (default 3).",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-auto-reattach-delay <ms|s|m|h>",
      "Delay before starting periodic auto-reattach attempts after a timeout.",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-auto-reattach-interval <ms|s|m|h>",
      "Interval between auto-reattach attempts (0 disables).",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-auto-reattach-timeout <ms|s|m|h>",
      "Time budget for each auto-reattach attempt (default 120s).",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-cookie-wait <ms|s|m>",
      "Wait before retrying cookie sync when Chrome cookies are empty or locked.",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-port <port>",
      "Use a fixed Chrome DevTools port (helpful on WSL firewalls).",
    ).argParser(parseIntOption),
  )
  .addOption(
    new Option("--browser-debug-port <port>", "(alias) Use a fixed Chrome DevTools port.")
      .argParser(parseIntOption)
      .hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-cookie-names <names>",
      "Comma-separated cookie allowlist for sync.",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-inline-cookies <jsonOrBase64>",
      "Inline cookies payload (JSON array or base64-encoded JSON).",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-inline-cookies-file <path>",
      "Load inline cookies from file (JSON or base64 JSON).",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-cookie-sync",
      "Copy cookies from live Chrome (opt-in; token rotation may invalidate that session).",
    ),
  )
  .addOption(new Option("--browser-no-cookie-sync", "Skip copying cookies from Chrome.").hideHelp())
  .addOption(
    new Option(
      "--browser-manual-login",
      "Skip cookie copy; reuse a persistent automation profile and wait for manual ChatGPT login.",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-manual-login-profile-dir <path>",
      "Persistent Chrome profile directory for manual-login browser runs.",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--copy-profile <dir>",
      'Copy a signed-in Chrome user-data dir to a throwaway profile and run browser mode against it (login-free; auto-cleanup). e.g. "$HOME/Library/Application Support/Google/Chrome".',
    ),
  )
  .addOption(new Option("--browser-headless", "Launch Chrome in headless mode.").hideHelp())
  .addOption(
    new Option(
      "--browser-hide-window",
      "Hide the Chrome window after launch (macOS headful only).",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-no-focus",
      "Keep the automation Chrome in the background during launch, new tabs, and send (a reattach that falls back to relaunching Chrome can still activate it).",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--no-browser-no-focus",
      "Let Chrome come to the front during launch, new tabs, and send, as before (same as browser.noFocus: false).",
    ).hideHelp(),
  )
  .addOption(
    new Option("--browser-keep-browser", "Keep Chrome running after completion.").hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-model-strategy <mode>",
      "ChatGPT model picker strategy: select (default) switches models, strict also requires an observed model label, current keeps the active model, ignore skips the picker.",
    ).choices(["select", "strict", "current", "ignore"]),
  )
  .addOption(
    new Option(
      "--browser-thinking-time <level>",
      "Thinking time intensity for Thinking/Pro models: light, standard, extended, extra-high (Extra High), pro (Pro tier of the active model), heavy, or ChatGPT UI aliases.",
    )
      .argParser(parseThinkingTimeOption)
      .hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-research <mode>",
      "Browser research mode: search activates Web Search; deep activates Deep Research.",
    ).choices(["off", "search", "deep"]),
  )
  .option(
    "--browser-capture-provider-native",
    "Save ChatGPT’s full conversation record and independent text digests as private session artifacts (opt-in; includes prior turns).",
  )
  .option("--no-browser-capture-provider-native", "Disable provider-native evidence capture.")
  .addOption(
    new Option(
      "--browser-archive <mode>",
      "Archive completed ChatGPT browser conversations after local artifacts are saved (auto archives successful non-project one-shots only).",
    ).choices(["auto", "always", "never"]),
  )
  .addOption(
    new Option(
      "--browser-follow-up <prompt>",
      "Submit an additional prompt in the same ChatGPT browser conversation after the initial answer; repeat for multi-turn consults.",
    )
      .argParser(collectTextValues)
      .default([]),
  )
  .addOption(
    new Option(
      "--browser-allow-cookie-errors",
      "Continue even if Chrome cookies cannot be copied.",
    ).hideHelp(),
  )
  .addOption(
    new Option(
      "--browser-attachments <mode>",
      "How to deliver --file inputs in browser mode: auto (default) pastes text inline up to ~60k chars then uploads; never requires inline-compatible text files; always uploads.",
    )
      .choices(["auto", "never", "always"])
      .default("auto"),
  )
  .addOption(
    new Option(
      "--remote-chrome <host:port>",
      "Connect to remote Chrome DevTools Protocol, or when combined with --browser-attach-running use this host:port as the local attach hint.",
    ),
  )
  .option(
    "--browser-tab <ref>",
    "Reuse an existing ChatGPT tab by ref (current, target id, full URL, or title substring) instead of opening a new tab.",
  )
  .addOption(
    new Option(
      "--remote-host <host:port>",
      "Delegate browser runs to a remote `oracle serve` instance.",
    ),
  )
  .addOption(
    new Option("--remote-token <token>", "Access token for the remote `oracle serve` instance."),
  )
  .addOption(
    new Option(
      "--browser-inline-files",
      "Alias for --browser-attachments never (force pasting file contents inline).",
    ).default(false),
  )
  .addOption(
    new Option(
      "--browser-bundle-files",
      "Force one browser upload bundle; auto/zip includes all resolved files. Multi-file text/source uploads already bundle by default (flattened text unless ZIP is selected).",
    ).default(false),
  )
  .addOption(
    new Option(
      "--browser-bundle-format <format>",
      "Bundle format for browser uploads: auto (flattened text for text-only, ZIP when raw files are present), text, or zip.",
    )
      .choices(["auto", "text", "zip"])
      .default("auto"),
  )
  .addOption(
    new Option(
      "--youtube <url>",
      "YouTube video URL to analyze (Gemini web/cookie mode only; uses your signed-in Chrome cookies for gemini.google.com).",
    ),
  )
  .addOption(
    new Option(
      "--generate-image <file>",
      "Generate image and save to file (Gemini browser mode; ChatGPT browser mode saves downloadable image artifacts when present).",
    ),
  )
  .addOption(
    new Option(
      "--edit-image <file>",
      "Edit existing image (Gemini browser mode; for ChatGPT attach source images with --file and use --generate-image for output).",
    ),
  )
  .addOption(new Option("--output <file>", "Output file path for image operations."))
  .addOption(
    new Option(
      "--aspect <ratio>",
      "Aspect ratio for image generation: 16:9, 1:1, 4:3, 3:4 (Gemini web/cookie mode only).",
    ),
  )
  .addOption(
    new Option(
      "--gemini-show-thoughts",
      "Display Gemini thinking process (Gemini web/cookie mode only).",
    ).default(false),
  )
  .addOption(
    new Option(
      "--gemini-browser-mode <mode>",
      "Gemini browser transport: auto preserves existing routing; http forces the cookie client; dom explicitly opts into experimental text-only thinking UI automation (local Chrome only).",
    ).choices(["auto", "http", "dom"]),
  )
  .option(
    "--no-gemini-fallback",
    "Fail if the requested Gemini web model is unavailable instead of using Flash-Lite.",
  )
  .option(
    "--retain-hours <hours>",
    "Prune stored sessions older than this many hours before running (set 0 to disable).",
    parseFloatOption,
  )
  .option(
    "--force",
    "Force start a new session even if an identical prompt is already running.",
    false,
  )
  .option("--debug-help", "Show the advanced/debug option set and exit.", false)
  .option(
    "--heartbeat <seconds>",
    "Emit periodic in-progress updates (0 to disable).",
    parseHeartbeatOption,
    30,
  )
  .addOption(new Option("--wait").default(undefined))
  .addOption(new Option("--no-wait").default(undefined).hideHelp())
  .showHelpAfterError("(use --help for usage)");

program.on("afterHelp", ({ error }: { error: boolean }) => {
  if (!error && program.opts<CliOptions>().verbose) {
    console.log("");
    printDebugHelp(program.name());
  }
});

program.addHelpText(
  "after",
  `
Examples:
  # Quick API run with two files
  oracle --prompt "Summarize the risk register" --file docs/risk-register.md docs/risk-matrix.md

  # Browser run (no API key) + globbed TypeScript sources, excluding tests
  oracle --engine browser --prompt "Review the TS data layer" \\
    --file "src/**/*.ts" --file "!src/**/*.test.ts"

  # Build, print, and copy a markdown bundle (semi-manual)
  oracle --render --copy -p "Review the TS data layer" --file "src/**/*.ts" --file "!src/**/*.test.ts"
`,
);

program
  .command("serve")
  .description("Run Oracle browser automation as a remote service for other machines.")
  .option("--host <address>", "Interface to bind (default 0.0.0.0).")
  .option("--port <number>", "Port to listen on (default random).", parseIntOption)
  .option("--token <value>", "Access token clients must provide (random if omitted).")
  .option(
    "--max-concurrent-runs <count>",
    "Opt into concurrent runs and FIFO queueing; clamped to the host browser tab cap (default remains single-flight HTTP 409).",
  )
  .option(
    "--max-queued-runs <count>",
    "Waiting requests in opt-in queue mode (default 8; 0 disables waiting).",
  )
  .option(
    "--manual-login",
    "Use a dedicated Chrome profile for manual login (recommended when cookie sync is unavailable).",
    false,
  )
  .option(
    "--manual-login-profile-dir <path>",
    "Chrome profile directory for manual login (default ~/.oracle/browser-profile).",
  )
  .option(
    "--browser-cookie-sync",
    "Copy cookies from this host's live Chrome profile instead of using the dedicated profile.",
    false,
  )
  .action(async (commandOptions) => {
    const { serveRemote } = await import("../src/remote/server.js");
    const { buildServeBrowserConfig } = await import("../src/cli/serveBrowserConfig.js");
    const { config } = await loadUserConfig();
    const programOptions = program.opts<CliOptions>();
    await serveRemote({
      browserConfig: buildServeBrowserConfig(programOptions, config),
      host: commandOptions.host,
      port: commandOptions.port,
      token: commandOptions.token,
      maxConcurrentRuns:
        commandOptions.maxConcurrentRuns === undefined
          ? undefined
          : Number(commandOptions.maxConcurrentRuns),
      maxQueuedRuns:
        commandOptions.maxQueuedRuns === undefined
          ? undefined
          : Number(commandOptions.maxQueuedRuns),
      manualLoginDefault: commandOptions.manualLogin,
      manualLoginProfileDir: commandOptions.manualLoginProfileDir,
      cookieSyncDefault: Boolean(
        commandOptions.browserCookieSync || programOptions.browserCookieSync,
      ),
    });
  });

const projectSourcesCommand = program
  .command("project-sources")
  .description("Manage ChatGPT Project Sources as explicit shared project context.");

function addProjectSourcesCommonOptions(command: Command): Command {
  return command
    .option(
      "--chatgpt-url <url>",
      "ChatGPT project URL ending in /project (or browser.chatgptUrl config).",
    )
    .addOption(
      new Option("--browser-manual-login", "Reuse a persistent signed-in Chrome profile.").default(
        undefined,
      ),
    )
    .option("--browser-manual-login-profile-dir <path>", "Persistent Chrome profile directory.")
    .option("--browser-timeout <duration>", "Overall browser timeout (e.g. 10m, 1h).")
    .option("--browser-input-timeout <duration>", "Timeout waiting for the Project Sources UI.")
    .option("--browser-profile-lock-timeout <duration>", "Timeout waiting for profile launch lock.")
    .option("--browser-reuse-wait <duration>", "Wait for an existing shared Chrome to appear.")
    .option("--browser-max-concurrent-tabs <n>", "Concurrent tabs allowed for the shared profile.")
    .option("--browser-cookie-wait <duration>", "Wait before retrying cookie sync.")
    .option("--browser-chrome-profile <profile>", "Chrome profile name for cookie sync.")
    .option("--browser-chrome-path <path>", "Chrome/Chromium executable path.")
    .option("--browser-cookie-path <path>", "Explicit Chrome cookie DB path.")
    .option("--browser-inline-cookies <json>", "Inline ChatGPT cookies JSON.")
    .option("--browser-inline-cookies-file <path>", "File containing ChatGPT cookies JSON.")
    .option(
      "--browser-cookie-sync",
      "Copy cookies from live Chrome (opt-in; token rotation may invalidate that session).",
    )
    .option("--browser-no-cookie-sync", "Skip copying cookies from Chrome.")
    .option("--browser-keep-browser", "Keep Chrome running after completion.", false)
    .option("--browser-hide-window", "Hide Chrome window after launch on macOS.", false)
    .option("--browser-allow-cookie-errors", "Continue when cookie sync fails.", false)
    .option(
      "--max-file-size-bytes <bytes>",
      "Reject uploads larger than this many bytes.",
      parseIntOption,
    )
    .option("--json", "Print structured JSON.", false)
    .option("-v, --verbose", "Enable verbose browser logging.", false);
}

addProjectSourcesCommonOptions(
  projectSourcesCommand
    .command("list")
    .description("List sources already attached to a ChatGPT Project."),
).action(async function (this: Command) {
  const { runProjectSourcesCliCommand } = await import("../src/cli/projectSources.js");
  await runProjectSourcesCliCommand("list", this.optsWithGlobals());
});

addProjectSourcesCommonOptions(
  projectSourcesCommand
    .command("add")
    .description("Upload files into a ChatGPT Project's persistent Sources tab.")
    .option(
      "-f, --file <paths...>",
      "Files/directories or globs to add as project sources.",
      collectPaths,
      [],
    )
    .option(
      "--dry-run",
      "Validate files and show the upload plan without touching the browser.",
      false,
    ),
).action(async function (this: Command) {
  const { runProjectSourcesCliCommand } = await import("../src/cli/projectSources.js");
  await runProjectSourcesCliCommand("add", this.optsWithGlobals());
});

const bridgeCommand = program
  .command("bridge")
  .description("Bridge a Windows-hosted ChatGPT session to Linux clients.");

bridgeCommand
  .command("host")
  .description("Start a secure oracle serve host (optionally with an SSH reverse tunnel).")
  .option("--bind <host:port>", "Local bind address for the host service (default 127.0.0.1:9473).")
  .option("--token <token|auto>", "Service access token (default auto).")
  .option(
    "--write-connection <path>",
    "Write a connection artifact JSON (default ~/.oracle/bridge-connection.json).",
  )
  .option("--ssh <user@host>", "Maintain an SSH reverse tunnel to the Linux host (ssh -N -R ...).")
  .option(
    "--ssh-remote-port <port>",
    "Remote port to bind on the Linux host (default matches --bind port).",
    parseIntOption,
  )
  .option("--ssh-identity <path>", "SSH identity file (ssh -i).")
  .option("--ssh-extra-args <args>", "Extra args passed to ssh (quoted string).")
  .option("--background", "Run the host in the background and write pid/log files.", false)
  .option("--foreground", "Run the host in the foreground (default).", false)
  .addOption(new Option("--respawn").hideHelp())
  .option("--print", "Print the client connection string (includes token).", false)
  .option("--print-token", "Print only the token.", false)
  .action(async (_commandOptions, command: Command) => {
    const { runBridgeHost } = await import("../src/cli/bridge/host.js");
    await runBridgeHost(command.optsWithGlobals());
  });

bridgeCommand
  .command("client")
  .description("Configure this machine to use a remote oracle serve host.")
  .requiredOption("--connect <connection>", "Connection string or path to bridge-connection.json.")
  .option(
    "--config <path>",
    "Override the oracle config file location (default ~/.oracle/config.json).",
  )
  .option("--no-write-config", "Do not write ~/.oracle/config.json (just validate).")
  .option("--no-test", "Skip remote /health check.")
  .option("--print-env", "Print env var exports (includes token).", false)
  .action(async (commandOptions) => {
    const { runBridgeClient } = await import("../src/cli/bridge/client.js");
    await runBridgeClient(commandOptions);
  });

bridgeCommand
  .command("doctor")
  .description("Diagnose bridge connectivity and browser engine prerequisites.")
  .option("--verbose", "Show extra diagnostics.", false)
  .action(async (commandOptions) => {
    const { runBridgeDoctor } = await import("../src/cli/bridge/doctor.js");
    await runBridgeDoctor(commandOptions);
  });

bridgeCommand
  .command("codex-config")
  .description("Print a Codex CLI MCP server config snippet for oracle-mcp.")
  .option("--print-token", "Include ORACLE_REMOTE_TOKEN in the snippet.", false)
  .action(async (commandOptions) => {
    const { runBridgeCodexConfig } = await import("../src/cli/bridge/codexConfig.js");
    await runBridgeCodexConfig(commandOptions);
  });

bridgeCommand
  .command("claude-config")
  .description("Print a Claude Code MCP config snippet (.mcp.json) for oracle-mcp.")
  .option("--print-token", "Include ORACLE_REMOTE_TOKEN in the snippet.", false)
  .option(
    "--local-browser",
    "Use a local signed-in Chrome profile instead of a remote bridge.",
    false,
  )
  .option("--oracle-home-dir <path>", "Override ORACLE_HOME_DIR in the generated snippet.")
  .option(
    "--browser-profile-dir <path>",
    "Override ORACLE_BROWSER_PROFILE_DIR in the generated snippet.",
  )
  .action(async (commandOptions) => {
    const { runBridgeClaudeConfig } = await import("../src/cli/bridge/claudeConfig.js");
    await runBridgeClaudeConfig(commandOptions);
  });

program
  .command("tui")
  .description("Launch the interactive terminal UI for humans (no automation).")
  .action(async () => {
    const { launchTui } = await import("../src/cli/tui/index.js");
    await sessionStore.ensureStorage();
    await launchTui({ version: VERSION, printIntro: false });
  });

program
  .command("doctor")
  .description("Diagnose Oracle API provider readiness and routing.")
  .option("--providers", "Inspect API provider keys and route choices.", false)
  .option("--models <models>", "Comma-separated API model list to inspect.")
  .option("-m, --model <model>", "Single API model to inspect.")
  .addOption(
    new Option("--provider <provider>", "Choose API provider routing: auto, openai, or azure.")
      .choices(["auto", "openai", "azure"])
      .default("auto"),
  )
  .option("--no-azure", "Disable Azure OpenAI routing for this inspection.")
  .option("--azure-endpoint <url>", "Azure OpenAI Endpoint.")
  .option("--azure-deployment <name>", "Azure OpenAI Deployment Name.")
  .option("--azure-api-version <version>", "Azure OpenAI API Version.")
  .option("--base-url <url>", "Override OpenAI-compatible base URL.")
  .option("--json", "Print structured JSON.", false)
  .action(async function (this: Command) {
    const { runProviderDoctor } = await import("../src/cli/providerDoctor.js");
    await runProviderDoctor(this.optsWithGlobals());
  });

const docsCommand = program.command("docs").description("Documentation maintenance utilities.");

docsCommand
  .command("check")
  .description("Check documented CLI flags against Commander help metadata.")
  .option("--docs-path <file...>", "Markdown files to check (default core shipped docs).")
  .option("--json", "Print structured JSON.", false)
  .action(async (options: { docsPath?: string[]; json?: boolean }) => {
    const { checkDocsFlags, printDocsCheckResult } = await import("../src/cli/docsCheck.js");
    const result = await checkDocsFlags({ command: program, paths: options.docsPath });
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printDocsCheckResult(result);
    }
    process.exitCode = result.issues.length > 0 ? 1 : 0;
  });

program
  .command("session [id]")
  .description("Attach to a stored session or list recent sessions when no ID is provided.")
  .option(
    "--hours <hours>",
    "Look back this many hours when listing sessions (default 24).",
    parseFloatOption,
    24,
  )
  .option(
    "--limit <count>",
    "Maximum sessions to show when listing (max 1000).",
    parseIntOption,
    100,
  )
  .option("--all", "Include all stored sessions regardless of age.", false)
  .option("--clear", "Delete stored sessions older than the provided window (24h default).", false)
  .option("--hide-prompt", "Hide stored prompt when displaying a session.", false)
  .option("--render", "Render completed session output as markdown (rich TTY only).", false)
  .option("--render-markdown", "Alias for --render.", false)
  .option("--model <name>", "Filter sessions/output for a specific model.", "")
  .option("--path", "Print the stored session paths instead of attaching.", false)
  .option(
    "--harvest",
    "Re-read the bound browser tab and print/save the latest assistant output.",
    false,
  )
  .option(
    "--live",
    "Tail the live browser tab for this session until it completes, stalls, or detaches.",
    false,
  )
  .option(
    "--write-output <path>",
    "Write harvested browser output to this file (requires --harvest or --live).",
  )
  .option(
    "--browser-tab <ref>",
    "Override the browser tab ref used for harvesting/live tail (current, target id, URL, or title substring).",
  )
  .option(
    "--no-recover",
    "Do not relaunch Chrome to reopen the saved conversation URL when --harvest/--live finds no live tab.",
  )
  .addOption(new Option("--clean", "Deprecated alias for --clear.").default(false).hideHelp())
  .action(async (sessionId, _options: StatusOptions, cmd: Command) => {
    const { handleSessionCommand } = await import("../src/cli/sessionCommand.js");
    await handleSessionCommand(sessionId, cmd);
  });

program
  .command("status [id]")
  .description(
    "List recent sessions (24h window by default) or attach to a session when an ID is provided.",
  )
  .option("--hours <hours>", "Look back this many hours (default 24).", parseFloatOption, 24)
  .option("--limit <count>", "Maximum sessions to show (max 1000).", parseIntOption, 100)
  .option("--all", "Include all stored sessions regardless of age.", false)
  .option("--clear", "Delete stored sessions older than the provided window (24h default).", false)
  .option("--render", "Render completed session output as markdown (rich TTY only).", false)
  .option("--render-markdown", "Alias for --render.", false)
  .option("--model <name>", "Filter sessions/output for a specific model.", "")
  .option("--hide-prompt", "Hide stored prompt when displaying a session.", false)
  .option(
    "--browser-tabs",
    "List live ChatGPT browser tabs and known Oracle session linkage.",
    false,
  )
  .addOption(new Option("--clean", "Deprecated alias for --clear.").default(false).hideHelp())
  .action(async (sessionId: string | undefined, _options: StatusOptions, command: Command) => {
    const statusOptions = command.optsWithGlobals<StatusOptions>();
    if (statusOptions.verboseRender) {
      process.env.ORACLE_VERBOSE_RENDER = "1";
    }
    if (statusOptions.browserTabs) {
      if (sessionId) {
        console.error(
          "Cannot combine a session ID with --browser-tabs. Remove the ID to inspect live browser tabs.",
        );
        process.exitCode = 1;
        return;
      }
      const { showBrowserTabsStatus } = await import("../src/cli/browserTabs.js");
      await showBrowserTabsStatus();
      return;
    }
    const clearRequested = Boolean(statusOptions.clear || statusOptions.clean);
    if (clearRequested) {
      if (sessionId) {
        console.error(
          "Cannot combine a session ID with --clear. Remove the ID to delete cached sessions.",
        );
        process.exitCode = 1;
        return;
      }
      const hours = statusOptions.hours;
      const includeAll = statusOptions.all;
      const result = await sessionStore.deleteOlderThan({ hours, includeAll });
      const scope = includeAll ? "all stored sessions" : `sessions older than ${hours}h`;
      const { formatSessionCleanupMessage } = await import("../src/cli/sessionCommand.js");
      console.log(formatSessionCleanupMessage(result, scope));
      return;
    }
    if (sessionId === "clear" || sessionId === "clean") {
      console.error(
        'Session cleanup now uses --clear. Run "oracle status --clear --hours <n>" instead.',
      );
      process.exitCode = 1;
      return;
    }
    if (sessionId) {
      const renderRequested = Boolean(statusOptions.render || statusOptions.renderMarkdown);
      const autoRender = !renderRequested && process.stdout.isTTY;
      const renderMarkdown = Boolean(renderRequested || autoRender);
      const { listIgnoredFlags } = await import("../src/cli/sessionCommand.js");
      const ignoredFlags = listIgnoredFlags(command);
      if (ignoredFlags.length > 0) {
        console.log(`Ignoring flags on session attach: ${ignoredFlags.join(", ")}`);
      }
      const { attachSession } = await import("../src/cli/sessionDisplay.js");
      await attachSession(sessionId, {
        renderMarkdown,
        renderPrompt: !statusOptions.hidePrompt,
        model: statusOptions.model,
      });
      return;
    }
    const showExamples = usesDefaultStatusFilters(command);
    const { showStatus } = await import("../src/cli/sessionDisplay.js");
    await showStatus({
      hours: statusOptions.all ? Infinity : statusOptions.hours,
      includeAll: statusOptions.all,
      limit: statusOptions.limit,
      showExamples,
      modelFilter: statusOptions.model,
    });
  });

program
  .command("restart <id>")
  .description("Re-run a stored session as a new session (clones options).")
  .addOption(new Option("--wait").default(undefined))
  .addOption(new Option("--no-wait").default(undefined).hideHelp())
  .option("--remote-host <host:port>", "Delegate browser runs to a remote `oracle serve` instance.")
  .option("--remote-token <token>", "Access token for the remote `oracle serve` instance.")
  .action(async (sessionId: string, _options: RestartCommandOptions, cmd: Command) => {
    const restartOptions = cmd.optsWithGlobals<RestartCommandOptions>();
    await restartSession(sessionId, restartOptions);
  });

function buildRunOptions(
  options: ResolvedCliOptions,
  overrides: Partial<RunOracleOptions> = {},
): RunOracleOptions {
  if (!options.prompt) {
    throw new Error("Prompt is required.");
  }
  const normalizedBaseUrl = normalizeBaseUrl(overrides.baseUrl ?? options.baseUrl);
  const timeoutSeconds =
    overrides.timeoutSeconds ?? (options.timeout as number | "auto" | undefined);
  const resolvedTimeoutMs =
    typeof timeoutSeconds === "number" && Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
      ? timeoutSeconds * 1000
      : undefined;
  const httpTimeoutMs = overrides.httpTimeoutMs ?? options.httpTimeout ?? resolvedTimeoutMs;
  const zombieTimeoutMs = overrides.zombieTimeoutMs ?? options.zombieTimeout ?? resolvedTimeoutMs;
  const partialMode = options.allowPartial ? "ok" : options.partial;
  const azure =
    options.azureEndpoint || overrides.azure?.endpoint
      ? {
          endpoint: overrides.azure?.endpoint ?? options.azureEndpoint,
          deployment: overrides.azure?.deployment ?? options.azureDeployment,
          apiVersion: overrides.azure?.apiVersion ?? options.azureApiVersion,
        }
      : undefined;

  return {
    prompt: options.prompt,
    model: options.model,
    models: overrides.models ?? options.models,
    reasoningEffort: overrides.reasoningEffort ?? options.reasoningEffort,
    reasoningMode: overrides.reasoningMode ?? options.reasoningMode,
    previousResponseId: overrides.previousResponseId ?? options.previousResponseId,
    browserResumeConversationUrl:
      overrides.browserResumeConversationUrl ?? options.browserResumeConversationUrl,
    effectiveModelId: overrides.effectiveModelId ?? options.effectiveModelId ?? options.model,
    modelOverrides: overrides.modelOverrides ?? options.modelOverrides,
    file: overrides.file ?? options.file ?? [],
    maxFileSizeBytes: overrides.maxFileSizeBytes ?? options.maxFileSizeBytes,
    slug: overrides.slug ?? options.slug,
    filesReport: overrides.filesReport ?? options.filesReport,
    maxInput: overrides.maxInput ?? options.maxInput,
    maxOutput: overrides.maxOutput ?? options.maxOutput,
    system: overrides.system ?? options.system,
    timeoutSeconds,
    httpTimeoutMs,
    zombieTimeoutMs,
    zombieUseLastActivity: overrides.zombieUseLastActivity ?? options.zombieLastActivity,
    partialMode,
    silent: overrides.silent ?? options.silent,
    search: overrides.search ?? options.search,
    preview: overrides.preview ?? undefined,
    previewMode: overrides.previewMode ?? options.previewMode,
    apiKey: overrides.apiKey ?? options.apiKey,
    provider: overrides.provider ?? options.provider,
    baseUrl: normalizedBaseUrl,
    azure,
    sessionId: overrides.sessionId ?? options.sessionId,
    verbose: overrides.verbose ?? options.verbose,
    heartbeatIntervalMs:
      overrides.heartbeatIntervalMs ?? resolveHeartbeatIntervalMs(options.heartbeat),
    browserAttachments:
      overrides.browserAttachments ??
      (options.browserAttachments as "auto" | "never" | "always" | undefined) ??
      "auto",
    browserInlineFiles: overrides.browserInlineFiles ?? options.browserInlineFiles ?? false,
    browserBundleFiles: overrides.browserBundleFiles ?? options.browserBundleFiles ?? false,
    browserBundleFormat: overrides.browserBundleFormat ?? options.browserBundleFormat ?? "auto",
    generateImage: overrides.generateImage ?? options.generateImage,
    youtube: overrides.youtube ?? options.youtube,
    editImage: overrides.editImage ?? options.editImage,
    aspectRatio: overrides.aspectRatio ?? options.aspect,
    geminiShowThoughts: overrides.geminiShowThoughts ?? options.geminiShowThoughts,
    geminiAllowModelFallback: overrides.geminiAllowModelFallback ?? options.geminiFallback,
    geminiBrowserMode: overrides.geminiBrowserMode ?? options.geminiBrowserMode,
    outputPath: overrides.outputPath ?? options.output,
    browserFollowUps: overrides.browserFollowUps ?? options.browserFollowUp ?? [],
    background: overrides.background ?? undefined,
    renderPlain: overrides.renderPlain ?? options.renderPlain ?? false,
    writeOutputPath: overrides.writeOutputPath ?? options.writeOutputPath,
    writeArtifacts: overrides.writeArtifacts ?? options.writeArtifacts ?? false,
  };
}

function resolveApiProviderMode(options: Pick<CliOptions, "provider" | "azure">): ApiProviderMode {
  const provider = options.provider ?? "auto";
  if (provider === "azure" && options.azure === false) {
    throw new Error("--provider azure cannot be combined with --no-azure.");
  }
  if (options.azure === false) {
    return "openai";
  }
  return provider;
}

function hasExplicitAzureOption(optionUsesDefault: (name: string) => boolean): boolean {
  return (
    !optionUsesDefault("azureEndpoint") ||
    !optionUsesDefault("azureDeployment") ||
    !optionUsesDefault("azureApiVersion")
  );
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  return values.find((value) => value?.trim());
}

function formatRouteTargetForLog(raw: string | undefined): string {
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    const segments = parsed.pathname.split("/").filter(Boolean);
    let routePath = "";
    if (segments.length > 0) {
      routePath = `/${segments[0]}`;
      if (segments.length > 1) {
        routePath += "/...";
      }
    }
    return `${parsed.host}${routePath}`;
  } catch {
    return raw.replace(/^https?:\/\//u, "").replace(/\/+$/u, "");
  }
}

function validateApiProviderRoutingForCli(runOptions: RunOracleOptions): void {
  const models =
    Array.isArray(runOptions.models) && runOptions.models.length > 0
      ? runOptions.models
      : [runOptions.model];
  for (const model of models) {
    validateProviderRouting(
      {
        model,
        providerMode: runOptions.provider,
        azure: runOptions.azure,
      },
      {
        onAzureDeploymentMissing: (state) => {
          console.log(
            chalk.dim(
              `Provider: Azure OpenAI | endpoint: ${formatRouteTargetForLog(state.azureEndpoint)} | deployment: none | key: ${
                runOptions.apiKey ? "apiKey option" : "AZURE_OPENAI_API_KEY|OPENAI_API_KEY"
              }`,
            ),
          );
        },
      },
    );
  }
}

export function enforceBrowserSearchFlag(
  runOptions: RunOracleOptions,
  sessionMode: SessionMode,
  logFn: (message: string) => void = console.log,
): void {
  if (sessionMode === "browser" && runOptions.search === false) {
    logFn(chalk.dim("Note: search is not available in browser engine; ignoring search=false."));
    runOptions.search = undefined;
  }
}

function resolveHeartbeatIntervalMs(seconds: number | undefined): number | undefined {
  if (typeof seconds !== "number" || seconds <= 0) {
    return undefined;
  }
  return Math.round(seconds * 1000);
}

interface FollowupResolution {
  responseId: string;
  sessionId?: string;
}

function assertFollowupSupported({
  engine,
  model,
  baseUrl,
  azureEndpoint,
}: {
  engine: EngineMode;
  model: ModelName;
  baseUrl?: string;
  azureEndpoint?: string;
}): void {
  if (engine !== "api") {
    throw new Error("--followup requires --engine api.");
  }
  if (model.startsWith("gemini") || model.startsWith("claude")) {
    throw new Error(
      `--followup is only supported for OpenAI Responses API runs. Model ${model} uses a provider client without previous_response_id support.`,
    );
  }
  if (baseUrl && !azureEndpoint) {
    throw new Error(
      "--followup is only supported for the default OpenAI Responses API or Azure OpenAI Responses. Custom --base-url providers are not supported.",
    );
  }
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  const previous = Array.from<number>({ length: b.length + 1 });
  const current = Array.from<number>({ length: b.length + 1 });
  for (let j = 0; j <= b.length; j += 1) {
    previous[j] = j;
  }
  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const substitutionCost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + substitutionCost,
      );
    }
    for (let j = 0; j <= b.length; j += 1) {
      previous[j] = current[j];
    }
  }
  return previous[b.length];
}

function scoreSessionSimilarity(input: string, candidate: string): number {
  if (input === candidate) return 1;
  if (candidate.startsWith(input) || input.startsWith(candidate)) return 0.95;
  if (candidate.includes(input) || input.includes(candidate)) return 0.8;
  const distance = levenshteinDistance(input, candidate);
  const maxLength = Math.max(input.length, candidate.length);
  if (maxLength === 0) return 0;
  return Math.max(0, 1 - distance / maxLength);
}

async function suggestFollowupSessionIds(input: string, limit = 3): Promise<string[]> {
  const normalizedInput = input.trim().toLowerCase();
  if (!normalizedInput) return [];
  const sessions = await sessionStore.listSessions().catch(() => []);
  const seen = new Set<string>();
  const ranked = sessions
    .map((meta) => meta.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0)
    .filter((id) => {
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    })
    .map((id) => ({ id, score: scoreSessionSimilarity(normalizedInput, id.toLowerCase()) }))
    .filter((entry) => entry.score >= 0.45)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
  return ranked.map((entry) => entry.id);
}

async function resolveFollowupReference(
  value: string,
  followupModel?: string,
): Promise<FollowupResolution> {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error("--followup requires a session id or response id.");
  }
  if (trimmed.startsWith("resp_")) {
    return { responseId: trimmed };
  }

  // Treat as oracle session id (slug).
  const meta = await sessionStore.readSession(trimmed);
  if (!meta) {
    const suggestions = await suggestFollowupSessionIds(trimmed);
    const suggestionText =
      suggestions.length > 0
        ? ` Did you mean: ${suggestions.map((id) => `"${id}"`).join(", ")}?`
        : "";
    throw new Error(
      `No session found with ID ${trimmed}.${suggestionText} Run "oracle status --hours 72 --limit 20" to list recent sessions.`,
    );
  }
  const fromMetadata = extractResponseIdFromSession(meta, followupModel);
  if (fromMetadata) {
    return { responseId: fromMetadata, sessionId: meta.id };
  }

  // Fallback: scrape the log for a response id (covers older sessions / edge cases).
  const logText = await sessionStore.readLog(trimmed).catch(() => "");
  const matches = logText.match(/resp_[A-Za-z0-9]+/g) ?? [];
  const last = matches.length > 0 ? matches[matches.length - 1] : null;
  if (last) {
    return { responseId: last, sessionId: meta.id };
  }

  throw new Error(
    `Session ${trimmed} does not contain a stored response id. Ensure the original run produced a Responses API response id (background/store helps).`,
  );
}

function extractResponseIdFromSession(
  meta: SessionMetadata,
  followupModel?: string,
): string | null {
  // Single-model sessions store response metadata at the session root.
  const rootResponse =
    (meta as unknown as { response?: Record<string, unknown> | null }).response ?? null;
  const rootResponseId =
    (rootResponse?.responseId as string | undefined) ?? (rootResponse?.id as string | undefined);
  if (rootResponseId && rootResponseId.startsWith("resp_")) {
    return rootResponseId;
  }

  const runs = Array.isArray(meta.models) ? meta.models : [];
  if (runs.length === 0) {
    return null;
  }
  const pickRun = (): (typeof runs)[number] | null => {
    if (followupModel) {
      return runs.find((r) => r.model === followupModel) ?? null;
    }
    return runs.length === 1 ? runs[0] : null;
  };
  const chosen = pickRun();
  if (!chosen) {
    const models = runs.map((r) => r.model).join(", ");
    throw new Error(
      followupModel
        ? `Session ${meta.id} has no model named ${followupModel}. Available: ${models}`
        : `Session ${meta.id} has multiple model runs. Re-run with --followup-model. Available: ${models}`,
    );
  }
  const runResponse =
    (chosen as unknown as { response?: Record<string, unknown> | null }).response ?? null;
  const runResponseId =
    (runResponse?.responseId as string | undefined) ?? (runResponse?.id as string | undefined);
  return runResponseId && runResponseId.startsWith("resp_") ? runResponseId : null;
}

function buildRunOptionsFromMetadata(metadata: SessionMetadata): RunOracleOptions {
  const stored = metadata.options ?? {};
  return {
    prompt: stored.prompt ?? "",
    model: (stored.model as ModelName) ?? DEFAULT_MODEL,
    models: stored.models as ModelName[] | undefined,
    previousResponseId: stored.previousResponseId,
    browserResumeConversationUrl: stored.browserResumeConversationUrl,
    effectiveModelId: stored.effectiveModelId ?? stored.model,
    modelOverrides: stored.modelOverrides,
    reasoningEffort: stored.reasoningEffort,
    reasoningMode: stored.reasoningMode,
    file: stored.file ?? [],
    maxFileSizeBytes: stored.maxFileSizeBytes,
    slug: stored.slug,
    filesReport: stored.filesReport,
    maxInput: stored.maxInput,
    maxOutput: stored.maxOutput,
    system: stored.system,
    silent: stored.silent,
    search: stored.search,
    preview: false,
    previewMode: undefined,
    apiKey: undefined,
    provider: stored.provider,
    baseUrl: normalizeBaseUrl(stored.baseUrl),
    azure: stored.azure,
    timeoutSeconds: stored.timeoutSeconds,
    httpTimeoutMs: stored.httpTimeoutMs,
    zombieTimeoutMs: stored.zombieTimeoutMs,
    zombieUseLastActivity: stored.zombieUseLastActivity,
    partialMode: stored.partialMode,
    sessionId: metadata.id,
    verbose: stored.verbose,
    heartbeatIntervalMs: stored.heartbeatIntervalMs,
    browserAttachments: stored.browserAttachments,
    browserInlineFiles: stored.browserInlineFiles,
    browserBundleFiles: stored.browserBundleFiles,
    browserBundleFormat: stored.browserBundleFormat,
    generateImage: stored.generateImage,
    youtube: stored.youtube,
    editImage: stored.editImage,
    aspectRatio: stored.aspectRatio,
    geminiShowThoughts: stored.geminiShowThoughts,
    geminiAllowModelFallback: stored.geminiAllowModelFallback,
    geminiBrowserMode: stored.geminiBrowserMode,
    outputPath: stored.outputPath,
    browserFollowUps: stored.browserFollowUps,
    background: stored.background,
    renderPlain: stored.renderPlain,
    writeOutputPath: stored.writeOutputPath,
    writeArtifacts: stored.writeArtifacts,
  };
}

function getSessionMode(metadata: SessionMetadata): SessionMode {
  return metadata.mode ?? metadata.options?.mode ?? "api";
}

function getBrowserConfigFromMetadata(metadata: SessionMetadata): BrowserSessionConfig | undefined {
  return metadata.options?.browserConfig ?? metadata.browser?.config;
}

async function runRootCommand(options: CliOptions): Promise<void> {
  perfTrace.mark("root-command-start");
  if (process.env.ORACLE_FORCE_TUI === "1") {
    const { launchTui } = await import("../src/cli/tui/index.js");
    await sessionStore.ensureStorage();
    await launchTui({ version: VERSION, printIntro: false });
    return;
  }
  const userConfig = (await loadUserConfig()).config;
  const multiModelProvided = Array.isArray(options.models) && options.models.length > 0;
  const optionUsesDefault = (name: string): boolean => {
    // Commander reports undefined for untouched options, so treat undefined/default the same
    const source = program.getOptionValueSource?.(name);
    return source == null || source === "default";
  };
  if (multiModelProvided && !optionUsesDefault("model") && normalizeModelOption(options.model)) {
    throw new Error("--models cannot be combined with --model.");
  }
  const previewMode = resolvePreviewMode(options.dryRun || options.preview);
  const mergedFileInputs = mergePathLikeOptions(
    options.file,
    options.include,
    options.files,
    options.path,
    options.paths,
  );
  if (mergedFileInputs.length > 0) {
    const { deduped, duplicates } = dedupePathInputs(mergedFileInputs, { cwd: process.cwd() });
    if (duplicates.length > 0) {
      const preview = duplicates.slice(0, 8).join(", ");
      const suffix = duplicates.length > 8 ? ` (+${duplicates.length - 8} more)` : "";
      console.log(chalk.dim(`Ignoring duplicate --file inputs: ${preview}${suffix}`));
    }
    options.file = deduped;
  }
  const copyMarkdown = options.copyMarkdown || options.copy;
  const renderMarkdown = resolveRenderFlag(options.render, options.renderMarkdown);
  const renderPlain = resolveRenderPlain(
    options.renderPlain,
    options.render,
    options.renderMarkdown,
  );

  const applyRetentionOption = (): void => {
    if (optionUsesDefault("retainHours") && typeof userConfig.sessionRetentionHours === "number") {
      options.retainHours = userConfig.sessionRetentionHours;
    }
    const envRetention = process.env.ORACLE_RETAIN_HOURS;
    if (optionUsesDefault("retainHours") && envRetention) {
      const parsed = Number.parseFloat(envRetention);
      if (!Number.isNaN(parsed)) {
        options.retainHours = parsed;
      }
    }
  };
  applyRetentionOption();

  const remoteConfig = resolveRemoteServiceConfig({
    cliHost: options.remoteHost,
    cliToken: options.remoteToken,
    userConfig,
    env: process.env,
  });
  const remoteHost = remoteConfig.host;
  const remoteToken = remoteConfig.token;
  if (remoteHost) {
    console.log(chalk.dim(`Remote browser host detected: ${remoteHost}`));
  }

  if (routingCliArgs.length === 0) {
    console.log(
      chalk.yellow(
        "No prompt or subcommand supplied. Run `oracle --help` or `oracle tui` for the TUI.",
      ),
    );
    program.outputHelp();
    return;
  }
  if (options.debugHelp) {
    printDebugHelp(program.name());
    return;
  }
  if (options.dryRun && renderMarkdown) {
    throw new Error("--dry-run cannot be combined with --render-markdown.");
  }

  if (!multiModelProvided && optionUsesDefault("model") && userConfig.model) {
    options.model = userConfig.model;
  }
  if (optionUsesDefault("search") && userConfig.search) {
    options.search = userConfig.search === "on";
  }
  if (optionUsesDefault("filesReport") && userConfig.filesReport != null) {
    options.filesReport = Boolean(userConfig.filesReport);
  }
  if (optionUsesDefault("heartbeat") && typeof userConfig.heartbeatSeconds === "number") {
    options.heartbeat = userConfig.heartbeatSeconds;
  }
  if (optionUsesDefault("baseUrl") && userConfig.apiBaseUrl) {
    options.baseUrl = userConfig.apiBaseUrl;
  }

  const providerMode = resolveApiProviderMode(options);
  // Engine discovery must not apply API-only validation to browser aliases.
  const engineModelInputs = multiModelProvided
    ? options.models!
    : [normalizeModelOption(options.model) || DEFAULT_MODEL];
  const engineModels = Array.from(
    new Set(
      engineModelInputs.map((entry) =>
        options.route || options.preflight || multiModelProvided
          ? resolveApiModel(entry)
          : resolveModelForEngineDiscovery(entry),
      ),
    ),
  );
  if (options.route || options.preflight) {
    const routeAzureEndpoint = firstNonEmpty(
      options.azureEndpoint,
      process.env.AZURE_OPENAI_ENDPOINT,
      userConfig.azure?.endpoint,
    );
    const configuredAzureForRoute = routeAzureEndpoint
      ? {
          endpoint: routeAzureEndpoint,
          deployment: firstNonEmpty(
            options.azureDeployment,
            process.env.AZURE_OPENAI_DEPLOYMENT,
            userConfig.azure?.deployment,
          ),
          apiVersion: firstNonEmpty(
            options.azureApiVersion,
            process.env.AZURE_OPENAI_API_VERSION,
            userConfig.azure?.apiVersion,
          ),
        }
      : undefined;
    const { buildProviderRoutePlan } = await import("../src/oracle/providerRoutePlan.js");
    const plans = engineModels.map((model) =>
      buildProviderRoutePlan({
        model,
        providerMode,
        azure: configuredAzureForRoute,
        baseUrl: options.baseUrl,
        env: process.env,
      }),
    );
    const { printProviderPlans } = await import("../src/cli/providerDoctor.js");
    printProviderPlans(plans, { title: options.preflight ? "Provider preflight" : "Route plan" });
    process.exitCode = plans.some((plan) => !plan.ok) ? 1 : 0;
    return;
  }

  const retentionHours = typeof options.retainHours === "number" ? options.retainHours : undefined;
  if (!previewMode) {
    await sessionStore.ensureStorage();
    await pruneOldSessions(retentionHours, (message) => console.log(chalk.dim(message)));
  }
  if (providerMode === "openai") {
    if (hasExplicitAzureOption(optionUsesDefault)) {
      throw new Error("--provider openai/--no-azure cannot be combined with Azure options.");
    }
    options.azureEndpoint = undefined;
    options.azureDeployment = undefined;
    options.azureApiVersion = undefined;
  } else {
    if (optionUsesDefault("azureEndpoint")) {
      if (process.env.AZURE_OPENAI_ENDPOINT) {
        options.azureEndpoint = process.env.AZURE_OPENAI_ENDPOINT;
      } else if (userConfig.azure?.endpoint) {
        options.azureEndpoint = userConfig.azure.endpoint;
      }
    }
    if (optionUsesDefault("azureDeployment")) {
      if (process.env.AZURE_OPENAI_DEPLOYMENT) {
        options.azureDeployment = process.env.AZURE_OPENAI_DEPLOYMENT;
      } else if (userConfig.azure?.deployment) {
        options.azureDeployment = userConfig.azure.deployment;
      }
    }
    if (optionUsesDefault("azureApiVersion")) {
      if (process.env.AZURE_OPENAI_API_VERSION) {
        options.azureApiVersion = process.env.AZURE_OPENAI_API_VERSION;
      } else if (userConfig.azure?.apiVersion) {
        options.azureApiVersion = userConfig.azure.apiVersion;
      }
    }
    if (providerMode === "azure" && !options.azureEndpoint?.trim()) {
      throw new Error("--provider azure requires --azure-endpoint or AZURE_OPENAI_ENDPOINT.");
    }
  }

  const azureAutoApiRequested =
    providerMode !== "openai" &&
    Boolean(options.azureEndpoint?.trim()) &&
    engineModels.some((model) => isAzureOpenAICandidateModel(model));
  const explicitApiProviderRequested =
    providerMode !== "auto" || hasExplicitAzureOption(optionUsesDefault);
  const envEnginePreference = (process.env.ORACLE_ENGINE ?? "").trim().toLowerCase();
  const explicitApiEngineRequested =
    options.engine === "api" || (!options.engine && envEnginePreference === "api");
  const configBrowserEngineRequested =
    userConfig.engine === "browser" && !explicitApiEngineRequested && !explicitApiProviderRequested;
  let engine: EngineMode = resolveEngine({
    engine: options.engine,
    configEngine: userConfig.engine,
    browserFlag: options.browser,
    apiProviderRequested: explicitApiProviderRequested,
    env: process.env,
  });
  const browserEngineRequested =
    options.browser ||
    options.engine === "browser" ||
    Boolean(remoteHost) ||
    configBrowserEngineRequested ||
    (!options.engine && !explicitApiProviderRequested && envEnginePreference === "browser");
  if (azureAutoApiRequested && engine === "browser" && !browserEngineRequested) {
    engine = "api";
  }
  if (options.browser) {
    console.log(chalk.yellow("`--browser` is deprecated; use `--engine browser` instead."));
  }

  if (remoteHost && engine !== "browser") {
    throw new Error("--remote-host requires --engine browser.");
  }
  if (remoteHost && options.remoteChrome) {
    throw new Error("--remote-host cannot be combined with --remote-chrome.");
  }
  if (options.browserTab && engine !== "browser") {
    throw new Error("--browser-tab requires --engine browser.");
  }

  const normalizedMultiModels: ModelName[] = multiModelProvided
    ? Array.from(new Set(options.models!.map((entry) => resolveApiModel(entry))))
    : [];
  const cliModelArg =
    normalizeModelOption(options.model) ||
    (multiModelProvided ? "" : engine === "browser" ? DEFAULT_BROWSER_MODEL : DEFAULT_MODEL);
  const resolvedModelCandidate: ModelName = multiModelProvided
    ? normalizedMultiModels[0]
    : engine === "browser"
      ? inferModelFromLabel(cliModelArg || DEFAULT_MODEL)
      : resolveApiModel(cliModelArg || DEFAULT_MODEL);
  const primaryModelCandidate = normalizedMultiModels[0] ?? resolvedModelCandidate;
  const isGemini = primaryModelCandidate.startsWith("gemini");
  const isCodex = primaryModelCandidate.startsWith("gpt-5.1-codex");
  const isClaude = primaryModelCandidate.startsWith("claude");
  const userForcedBrowser = options.browser || options.engine === "browser";
  const browserExplicitlyRequested = browserEngineRequested;
  const isBrowserCompatible = (model: string) =>
    model.startsWith("gpt-") || model.startsWith("gemini");
  const hasNonBrowserCompatibleTarget =
    normalizedMultiModels.length > 0
      ? normalizedMultiModels.some((model) => !isBrowserCompatible(model))
      : !isBrowserCompatible(resolvedModelCandidate);
  if (browserExplicitlyRequested && hasNonBrowserCompatibleTarget) {
    throw new Error(
      "Browser engine only supports GPT and Gemini models. Re-run with --engine api for Grok, Claude, or other models.",
    );
  }
  if (engine === "browser" && hasNonBrowserCompatibleTarget) {
    engine = "api";
  }
  if (isClaude && engine === "browser") {
    console.log(chalk.dim("Browser engine is not supported for Claude models; switching to API."));
    engine = "api";
  }
  if (isCodex && engine === "browser") {
    console.log(chalk.dim("Browser engine is not supported for gpt-5.1-codex; switching to API."));
    engine = "api";
  }
  if (normalizedMultiModels.length > 0) {
    engine = "api";
  }
  if (remoteHost && normalizedMultiModels.length > 0) {
    throw new Error("--remote-host does not support --models yet. Use API engine locally instead.");
  }
  const resolvedModel: ModelName =
    normalizedMultiModels[0] ??
    (isGemini && engine === "browser" ? engineModels[0] : resolvedModelCandidate);
  if (options.geminiBrowserMode && (engine !== "browser" || !isGemini)) {
    throw new Error("--gemini-browser-mode requires --engine browser and a Gemini model.");
  }
  // A user-config apiModel override (known models only) wins over Gemini alias
  // remapping and the bundled apiModel, so it becomes the on-wire request id.
  const apiModelOverrides = engine === "api" ? userConfig.modelOverrides : undefined;
  const overriddenApiModel = resolveOverriddenApiModel(resolvedModel, apiModelOverrides);
  const effectiveModelId =
    overriddenApiModel ??
    (resolvedModel.startsWith("gemini")
      ? resolveGeminiModelId(resolvedModel)
      : isKnownModel(resolvedModel)
        ? (MODEL_CONFIGS[resolvedModel].apiModel ?? resolvedModel)
        : resolvedModel);
  const resolvedBaseUrl = normalizeBaseUrl(
    options.baseUrl ?? (isClaude ? process.env.ANTHROPIC_BASE_URL : process.env.OPENAI_BASE_URL),
  );
  const { models: _rawModels, ...optionsWithoutModels } = options;
  const resolvedOptions: ResolvedCliOptions = { ...optionsWithoutModels, model: resolvedModel };
  resolvedOptions.maxFileSizeBytes =
    options.maxFileSizeBytes ?? resolveConfiguredMaxFileSizeBytes(userConfig, process.env);
  if (normalizedMultiModels.length > 0) {
    resolvedOptions.models = normalizedMultiModels;
  }
  resolvedOptions.baseUrl = resolvedBaseUrl;
  resolvedOptions.effectiveModelId = effectiveModelId;
  resolvedOptions.modelOverrides = apiModelOverrides;
  resolvedOptions.provider = providerMode;
  resolvedOptions.writeOutputPath = resolveOutputPath(options.writeOutput, process.cwd());

  // Only a user-typed --model narrows these views; configured defaults must not
  // silently filter legacy session/status lookups.
  const explicitModelFilter =
    program.getOptionValueSource("model") === "cli" ? options.model : undefined;
  if (options.status) {
    if (options.verboseRender) {
      process.env.ORACLE_VERBOSE_RENDER = "1";
    }
    const { attachSession, showStatus } = await import("../src/cli/sessionDisplay.js");
    if (options.session) {
      await attachSession(options.session, { model: explicitModelFilter, renderMarkdown });
    } else {
      await showStatus({
        hours: 24,
        includeAll: false,
        limit: 100,
        showExamples: true,
        modelFilter: explicitModelFilter,
      });
    }
    return;
  }

  if (options.session) {
    if (options.verboseRender) {
      process.env.ORACLE_VERBOSE_RENDER = "1";
    }
    const { attachSession } = await import("../src/cli/sessionDisplay.js");
    await attachSession(options.session, { model: explicitModelFilter, renderMarkdown });
    return;
  }

  if (options.execSession) {
    await waitForDetachedStartGate();
    await executeSession(options.execSession);
    return;
  }

  if (renderMarkdown || copyMarkdown) {
    if (!options.prompt) {
      throw new Error("Prompt is required when using --render-markdown or --copy-markdown.");
    }
    const bundle = await buildMarkdownBundle(
      { prompt: options.prompt, file: options.file, system: options.system },
      { cwd: process.cwd() },
    );
    const modelConfig = isKnownModel(resolvedModel)
      ? MODEL_CONFIGS[resolvedModel]
      : MODEL_CONFIGS["gpt-5.1"];
    const { buildRequestBody } = await import("../src/oracle/request.js");
    const { estimateRequestTokens } = await import("../src/oracle/tokenEstimate.js");
    const requestBody = buildRequestBody({
      modelConfig,
      systemPrompt: bundle.systemPrompt,
      userPrompt: bundle.promptWithFiles,
      searchEnabled: options.search !== false,
      background: false,
      storeResponse: false,
    });
    const estimatedTokens = estimateRequestTokens(requestBody, modelConfig);
    const warnThreshold = Math.min(196_000, modelConfig.inputLimit ?? 196_000);
    warnIfOversizeBundle(estimatedTokens, warnThreshold, console.log);
    if (renderMarkdown) {
      const output = renderPlain
        ? bundle.markdown
        : await formatRenderedMarkdown(bundle.markdown, { richTty: isTty });
      // Trim trailing newlines from the rendered bundle so we print exactly one blank before the summary line.
      console.log(output.replace(/\n+$/u, ""));
    }
    if (copyMarkdown) {
      const result = await copyToClipboard(bundle.markdown);
      if (result.success) {
        const filesPart = bundle.files.length > 0 ? `; ${bundle.files.length} files` : "";
        const summary = `Copied markdown to clipboard (~${formatCompactNumber(estimatedTokens)} tokens${filesPart}).`;
        console.log(chalk.green(summary));
      } else {
        const reason =
          result.error instanceof Error
            ? result.error.message
            : String(result.error ?? "unknown error");
        console.log(
          chalk.dim(
            `Copy failed (${reason}); markdown not printed. Re-run with --render-markdown if you need the content.`,
          ),
        );
      }
    }
    return;
  }

  const getSource = (key: keyof CliOptions) =>
    program.getOptionValueSource?.(key as string) ?? undefined;
  const { applyBrowserDefaultsFromConfig } = await import("../src/cli/browserDefaults.js");
  applyBrowserDefaultsFromConfig(options, userConfig, getSource);
  const attachmentTimeoutEnv = process.env.ORACLE_BROWSER_ATTACHMENT_TIMEOUT?.trim();
  if (
    attachmentTimeoutEnv &&
    (getSource("browserAttachmentTimeout") === undefined ||
      getSource("browserAttachmentTimeout") === "default")
  ) {
    options.browserAttachmentTimeout = attachmentTimeoutEnv;
  }

  let browserFollowup: Awaited<ReturnType<typeof resolveBrowserFollowupReference>> = null;
  if (options.followup) {
    if (normalizedMultiModels.length > 0) {
      throw new Error("--followup cannot be combined with --models.");
    }
    browserFollowup = await resolveBrowserFollowupReference(options.followup, sessionStore);
    if (browserFollowup) {
      engine = "browser";
      resolvedOptions.model = browserFollowup.model;
      resolvedOptions.effectiveModelId = browserFollowup.model;
      resolvedOptions.followupSessionId = browserFollowup.sessionId;
      resolvedOptions.browserResumeConversationUrl = browserFollowup.resumeConversationUrl;
    } else {
      assertFollowupSupported({
        engine,
        model: resolvedModel,
        baseUrl: resolvedBaseUrl,
        azureEndpoint: resolvedOptions.azure?.endpoint,
      });
      const followup = await resolveFollowupReference(options.followup, options.followupModel);
      resolvedOptions.previousResponseId = followup.responseId;
      resolvedOptions.followupSessionId = followup.sessionId;
      resolvedOptions.followupModel = options.followupModel;
    }
  }
  const activeModel = resolvedOptions.model;
  if (options.writeArtifacts && engine !== "browser") {
    throw new Error("--write-artifacts requires --engine browser.");
  }
  if (options.writeArtifacts && !resolvedOptions.writeOutputPath) {
    throw new Error("--write-artifacts requires --write-output <path>.");
  }
  if (options.reasoningMode && engine !== "api") {
    throw new Error("--reasoning-mode requires --engine api.");
  }
  if (resolvedOptions.reasoningMode && engine === "api") {
    const { assertSupportedReasoningMode } = await import("../src/oracle/run.js");
    for (const model of normalizedMultiModels.length ? normalizedMultiModels : [activeModel]) {
      assertSupportedReasoningMode(model, resolvedOptions.reasoningMode);
    }
  }
  if (options.reasoningEffort && engine !== "api") {
    throw new Error("--reasoning-effort requires --engine api.");
  }

  const browserFollowUpCount =
    options.browserFollowUp?.filter((entry) => entry.trim().length > 0).length ?? 0;
  if (engine !== "browser" && browserFollowUpCount > 0) {
    throw new Error("--browser-follow-up requires --engine browser.");
  }

  const sessionMode: SessionMode = engine === "browser" ? "browser" : "api";
  const browserConfig = await (async (): Promise<BrowserSessionConfig | undefined> => {
    if (sessionMode !== "browser") return undefined;
    if (browserFollowup) {
      return browserFollowup.browserConfig;
    }
    const { buildBrowserConfig, resolveBrowserModelLabel } =
      await import("../src/cli/browserConfig.js");
    const config = await buildBrowserConfig({
      ...options,
      remoteHost: remoteHost ?? undefined,
      model: activeModel,
      browserRequestedModel: cliModelArg,
      browserModelLabel: resolveBrowserModelLabel(cliModelArg, activeModel),
    });
    config.modelIsImplicitDefault =
      optionUsesDefault("model") && !userConfig.model && !options.browserModelLabel;
    return resolvedOptions.browserResumeConversationUrl
      ? { ...config, resumeConversationUrl: resolvedOptions.browserResumeConversationUrl }
      : config;
  })();

  if (previewMode) {
    if (!options.prompt) {
      throw new Error("Prompt is required when using --dry-run/preview.");
    }
    if (userConfig.promptSuffix) {
      options.prompt = `${options.prompt.trim()}\n${userConfig.promptSuffix}`;
    }
    resolvedOptions.prompt = options.prompt;
    const runOptions = buildRunOptions(resolvedOptions, {
      preview: true,
      previewMode,
      baseUrl: resolvedBaseUrl,
    });
    if (engine === "browser") {
      const { runBrowserPreview } = await import("../src/cli/dryRun.js");
      await runBrowserPreview(
        {
          runOptions,
          cwd: process.cwd(),
          version: VERSION,
          previewMode,
          log: console.log,
          browserConfig,
        },
        {},
      );
      return;
    }
    // API dry-run/preview path
    validateApiProviderRoutingForCli(runOptions);
    const { runDryRunSummary } = await import("../src/cli/dryRun.js");
    if (previewMode === "summary") {
      await runDryRunSummary(
        {
          engine,
          runOptions,
          cwd: process.cwd(),
          version: VERSION,
          log: console.log,
        },
        {},
      );
      return;
    }
    await runDryRunSummary(
      {
        engine,
        runOptions,
        cwd: process.cwd(),
        version: VERSION,
        log: console.log,
      },
      {},
    );
    return;
  }

  if (!options.prompt) {
    throw new Error("Prompt is required when starting a new session.");
  }

  if (userConfig.promptSuffix) {
    options.prompt = `${options.prompt.trim()}\n${userConfig.promptSuffix}`;
  }
  resolvedOptions.prompt = options.prompt;
  const duplicateBlocked = await shouldBlockDuplicatePrompt({
    prompt: resolvedOptions.prompt,
    browserFollowUps: resolvedOptions.browserFollowUp,
    force: options.force,
    sessionStore,
    log: console.log,
  });
  if (duplicateBlocked) {
    process.exitCode = 1;
    return;
  }

  if (options.file && options.file.length > 0) {
    const isBrowserMode = engine === "browser" || userForcedBrowser;
    const filesToValidate = isBrowserMode
      ? options.file.filter((f: string) => !isMediaFile(f))
      : options.file;
    if (filesToValidate.length > 0) {
      const { readFiles } = await import("../src/oracle/files.js");
      await readFiles(filesToValidate, {
        cwd: process.cwd(),
        maxFileSizeBytes: resolvedOptions.maxFileSizeBytes,
      });
    }
  }

  const notifications = resolveNotificationSettings({
    cliNotify: options.notify,
    cliNotifySound: options.notifySound,
    env: process.env,
    config: userConfig.notify,
  });

  let browserDeps: BrowserSessionRunnerDeps | undefined;
  if (browserConfig && remoteHost) {
    const { resolveBrowserExecutor } = await import("../src/browser/executor.js");
    browserDeps = {
      executeBrowser: await resolveBrowserExecutor(
        { ...resolvedOptions, model: activeModel },
        { host: remoteHost, token: remoteToken },
      ),
    };
    console.log(chalk.dim(`Routing browser automation to remote host ${remoteHost}`));
  } else if (browserConfig && activeModel.startsWith("gemini")) {
    console.log(chalk.dim("Using Gemini web client for browser automation"));
    if (browserConfig.modelStrategy && browserConfig.modelStrategy !== "select") {
      console.log(chalk.dim("Browser model strategy is ignored for Gemini web runs."));
    }
  }

  if (options.dryRun) {
    const baseRunOptions = buildRunOptions(resolvedOptions, {
      preview: false,
      previewMode: undefined,
      baseUrl: resolvedBaseUrl,
    });
    const { runDryRunSummary } = await import("../src/cli/dryRun.js");
    await runDryRunSummary(
      {
        engine,
        runOptions: baseRunOptions,
        cwd: process.cwd(),
        version: VERSION,
        log: console.log,
        browserConfig,
      },
      {},
    );
    return;
  }

  // Decide whether the original CLI stays attached until completion:
  // - explicit --wait / --no-wait wins
  // - otherwise stay attached for fast models and browser runs
  // Local Pro browser work may still use a detached worker so CLI interruption
  // cannot terminate the browser controller.
  let waitPreference = resolveWaitFlag({
    waitFlag: options.wait,
    model: activeModel,
    engine,
    reasoningMode: resolvedOptions.reasoningMode,
  });
  if (remoteHost && waitPreference === false) {
    console.log(chalk.dim("Remote browser runs require --wait; ignoring --no-wait."));
    waitPreference = true;
  }

  await sessionStore.ensureStorage();
  const baseRunOptions = buildRunOptions(resolvedOptions, {
    preview: false,
    previewMode: undefined,
    background: resolvedOptions.background ?? userConfig.background,
    baseUrl: resolvedBaseUrl,
  });
  if (sessionMode === "api") {
    validateApiProviderRoutingForCli(baseRunOptions);
  }
  enforceBrowserSearchFlag(baseRunOptions, sessionMode, console.log);
  if (sessionMode === "browser" && baseRunOptions.search === false) {
    console.log(
      chalk.dim("Note: search is not available in browser engine; ignoring search=false."),
    );
    baseRunOptions.search = undefined;
  }
  const sessionMeta = await sessionStore.createSession(
    {
      ...baseRunOptions,
      mode: sessionMode,
      browserConfig,
      followupSessionId: resolvedOptions.followupSessionId,
      followupModel: resolvedOptions.followupModel,
      browserResumeConversationUrl: resolvedOptions.browserResumeConversationUrl,
      waitPreference,
    },
    process.cwd(),
    notifications,
  );
  const liveRunOptions: RunOracleOptions = {
    ...baseRunOptions,
    sessionId: sessionMeta.id,
    effectiveModelId: resolvedOptions.effectiveModelId ?? effectiveModelId,
  };
  const disableDetachEnv = process.env.ORACLE_NO_DETACH === "1";
  const detachAllowed =
    browserConfig && (remoteHost || activeModel.startsWith("gemini"))
      ? false
      : shouldDetachSession({
          engine,
          model: activeModel,
          reasoningMode: resolvedOptions.reasoningMode,
          waitPreference,
          disableDetachEnv,
        });
  let lifecycle = buildSessionLifecycle({
    engine,
    detached: false,
    workerPid: process.pid,
    reattachCommand: `oracle session ${sessionMeta.id}`,
  });
  const workerPid = !detachAllowed
    ? undefined
    : await launchDetachedSession({
        sessionId: sessionMeta.id,
        cliEntrypoint: CLI_ENTRYPOINT,
        env: buildDetachedPerfTraceEnv(process.env, perfTraceArgs.value, sessionMeta.id),
        prepare: async (pid) => {
          lifecycle = buildSessionLifecycle({
            engine,
            detached: true,
            workerPid: pid,
            reattachCommand: `oracle session ${sessionMeta.id}`,
          });
          await sessionStore.updateSession(sessionMeta.id, { lifecycle });
        },
      }).catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        console.log(
          chalk.yellow(`Unable to detach session runner (${message}). Running inline...`),
        );
        return undefined;
      });
  const detached = workerPid !== undefined;
  if (!detached) {
    await sessionStore.updateSession(sessionMeta.id, { lifecycle });
  }
  const sessionWithLifecycle: SessionMetadata = { ...sessionMeta, lifecycle };

  if (!waitPreference) {
    if (!detached) {
      console.log(chalk.red("Unable to start in background; use --wait to run inline."));
      process.exitCode = 1;
      return;
    }
    for (const line of formatSessionLifecycleBlock(sessionWithLifecycle)) {
      console.log(line);
    }
    console.log(
      chalk.dim("Pro runs can take up to 60 minutes (usually 10-15). Add --wait to stay attached."),
    );
    return;
  }

  if (detached === false) {
    await runInteractiveSession(
      sessionWithLifecycle,
      liveRunOptions,
      sessionMode,
      browserConfig,
      false,
      notifications,
      userConfig,
      true,
      browserDeps,
    );
    return;
  }
  if (detached) {
    console.log(chalk.blue(`Reattach via: oracle session ${sessionMeta.id}`));
    await attachToDetachedSession(sessionMeta.id, workerPid);
  }
}

async function runInteractiveSession(
  sessionMeta: SessionMetadata,
  runOptions: RunOracleOptions,
  mode: SessionMode,
  browserConfig?: BrowserSessionConfig,
  showReattachHint = true,
  notifications?: NotificationSettings,
  userConfig?: UserConfig,
  suppressSummary = false,
  browserDeps?: BrowserSessionRunnerDeps,
  cwd: string = process.cwd(),
): Promise<void> {
  const { logLine, writeChunk, stream } = sessionStore.createLogWriter(sessionMeta.id);
  let headerAugmented = false;
  const combinedLog = (message = ""): void => {
    if (!headerAugmented && message.startsWith("oracle (")) {
      headerAugmented = true;
      if (showReattachHint) {
        console.log(`${message}\n${chalk.blue(`Reattach via: oracle session ${sessionMeta.id}`)}`);
      } else {
        console.log(message);
      }
      logLine(message);
      return;
    }
    console.log(message);
    logLine(message);
  };
  const combinedWrite = (chunk: string): boolean => {
    // runOracle handles stdout; keep this write hook for session logs only to avoid double-printing
    writeChunk(chunk);
    return true;
  };
  for (const line of formatSessionLifecycleBlock(sessionMeta)) {
    console.log(line);
    logLine(line);
  }
  try {
    const { performSessionRun } = await import("../src/cli/sessionRunner.js");
    await performSessionRun({
      sessionMeta,
      runOptions,
      mode,
      browserConfig,
      cwd,
      log: combinedLog,
      write: combinedWrite,
      version: VERSION,
      notifications:
        notifications ??
        deriveNotificationSettingsFromMetadata(sessionMeta, process.env, userConfig?.notify),
      browserDeps,
    });
    const latest = await sessionStore.readSession(sessionMeta.id);
    if (!suppressSummary) {
      const { formatCompletionSummary } = await import("../src/cli/sessionDisplay.js");
      const summary = latest ? formatCompletionSummary(latest, { includeSlug: true }) : null;
      if (summary) {
        console.log("\n" + chalk.green.bold(summary));
        logLine(summary); // plain text in log, colored on stdout
      }
    }
  } finally {
    stream.end();
  }
}

async function waitForDetachedStartGate(): Promise<void> {
  if (process.env.ORACLE_DETACHED_START_GATE !== "1") {
    return;
  }
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    process.stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
    process.stdin.once("end", resolve);
    process.stdin.once("error", reject);
    process.stdin.resume();
  });
  if (Buffer.concat(chunks).toString("utf8") !== "ready\n") {
    throw new Error("Detached session worker start gate closed before lifecycle handoff.");
  }
}

async function attachToDetachedSession(sessionId: string, workerPid: number): Promise<void> {
  const cancellationMarker = sessionStore
    .getPaths(sessionId)
    .then((paths) => detachedSessionCancellationPath(paths.dir, workerPid));
  let cancelled = false;
  let cancellationRequest: Promise<void> | undefined;
  const cancelWorker = (): void => {
    cancelled = true;
    cancellationRequest ??= cancellationMarker
      .then((markerPath) => requestDetachedSessionCancellation(markerPath))
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error(
          chalk.red(`Unable to request cancellation from worker ${workerPid}: ${message}`),
        );
        try {
          stopDetachedWorker(workerPid);
        } catch (stopError) {
          const stopMessage = stopError instanceof Error ? stopError.message : String(stopError);
          console.error(chalk.red(`Unable to stop detached worker ${workerPid}: ${stopMessage}`));
        }
      });
  };
  process.on("SIGINT", cancelWorker);
  try {
    const { attachSession } = await import("../src/cli/sessionDisplay.js");
    await attachSession(sessionId, {
      suppressMetadata: true,
      renderPrompt: false,
      propagateFailure: true,
    });
  } finally {
    process.off("SIGINT", cancelWorker);
    await cancellationRequest;
    const finalStatus = (await sessionStore.readSession(sessionId).catch(() => null))?.status;
    if (
      cancellationRequest &&
      finalStatus &&
      ["completed", "partial", "cancelled", "error"].includes(finalStatus)
    ) {
      // The parent may publish its request after the worker's final cleanup.
      await clearDetachedSessionCancellation(await cancellationMarker);
    }
    process.exitCode = detachedCancellationExitCode(cancelled, finalStatus, process.exitCode);
  }
}

async function restartSession(sessionId: string, options: RestartCommandOptions): Promise<void> {
  const metadata = await sessionStore.readSession(sessionId);
  if (!metadata) {
    console.error(chalk.red(`No session found with ID ${sessionId}`));
    process.exitCode = 1;
    return;
  }

  const runOptions = buildRunOptionsFromMetadata(metadata);
  if (!runOptions.prompt) {
    console.error(chalk.red(`Session ${sessionId} has no stored prompt; cannot restart.`));
    process.exitCode = 1;
    return;
  }

  const sessionMode = getSessionMode(metadata);
  const engine: EngineMode = sessionMode === "browser" ? "browser" : "api";
  const browserConfig = getBrowserConfigFromMetadata(metadata);
  if (sessionMode === "browser" && !browserConfig) {
    console.error(chalk.red(`Session ${sessionId} is missing browser config; cannot restart.`));
    process.exitCode = 1;
    return;
  }

  const userConfig = (await loadUserConfig()).config;
  const cwd = metadata.cwd ?? process.cwd();
  const storedOptions = metadata.options ?? {};

  if (runOptions.file && runOptions.file.length > 0) {
    const isBrowserMode = engine === "browser";
    const filesToValidate = isBrowserMode
      ? runOptions.file.filter((f) => !isMediaFile(f))
      : runOptions.file;
    if (filesToValidate.length > 0) {
      const { readFiles } = await import("../src/oracle/files.js");
      await readFiles(filesToValidate, {
        cwd,
        maxFileSizeBytes: runOptions.maxFileSizeBytes,
      });
    }
  }

  enforceBrowserSearchFlag(runOptions, sessionMode, console.log);

  let waitPreference = resolveRestartWaitPreference({
    waitFlag: options.wait,
    storedPreference: storedOptions.waitPreference,
    model: runOptions.model,
    engine,
    reasoningMode: runOptions.reasoningMode,
  });

  const remoteConfig = resolveRemoteServiceConfig({
    cliHost: options.remoteHost,
    cliToken: options.remoteToken,
    userConfig,
    env: process.env,
  });
  const remoteHost = remoteConfig.host;
  const remoteToken = remoteConfig.token;
  if (remoteHost && engine !== "browser") {
    throw new Error("--remote-host requires a browser session.");
  }
  if (remoteHost) {
    console.log(chalk.dim(`Remote browser host detected: ${remoteHost}`));
  }
  if (remoteHost && waitPreference === false) {
    console.log(chalk.dim("Remote browser runs require --wait; ignoring --no-wait."));
    waitPreference = true;
  }

  let browserDeps: BrowserSessionRunnerDeps | undefined;
  if (browserConfig && remoteHost) {
    const { resolveBrowserExecutor } = await import("../src/browser/executor.js");
    browserDeps = {
      executeBrowser: await resolveBrowserExecutor(runOptions, {
        host: remoteHost,
        token: remoteToken,
      }),
    };
    console.log(chalk.dim(`Routing browser automation to remote host ${remoteHost}`));
  } else if (browserConfig && runOptions.model.startsWith("gemini")) {
    console.log(chalk.dim("Using Gemini web client for browser automation"));
    if (browserConfig.modelStrategy && browserConfig.modelStrategy !== "select") {
      console.log(chalk.dim("Browser model strategy is ignored for Gemini web runs."));
    }
  }

  if (sessionMode === "api") {
    validateApiProviderRoutingForCli(runOptions);
  }

  await sessionStore.ensureStorage();
  const notifications = deriveNotificationSettingsFromMetadata(
    metadata,
    process.env,
    userConfig.notify,
  );
  const sessionMeta = await sessionStore.createSession(
    {
      ...runOptions,
      mode: sessionMode,
      browserConfig,
      followupSessionId: storedOptions.followupSessionId,
      followupModel: storedOptions.followupModel,
      waitPreference,
    },
    cwd,
    notifications,
    sessionId,
  );

  const liveRunOptions: RunOracleOptions = {
    ...runOptions,
    sessionId: sessionMeta.id,
    effectiveModelId: resolveEffectiveModelIdForRun(runOptions.model, runOptions.effectiveModelId),
  };

  const disableDetachEnv = process.env.ORACLE_NO_DETACH === "1";
  const detachAllowed =
    browserConfig && (remoteHost || runOptions.model.startsWith("gemini"))
      ? false
      : shouldDetachSession({
          engine,
          model: runOptions.model,
          reasoningMode: runOptions.reasoningMode,
          waitPreference,
          disableDetachEnv,
        });
  let lifecycle = buildSessionLifecycle({
    engine,
    detached: false,
    workerPid: process.pid,
    reattachCommand: `oracle session ${sessionMeta.id}`,
  });
  const workerPid = !detachAllowed
    ? undefined
    : await launchDetachedSession({
        sessionId: sessionMeta.id,
        cliEntrypoint: CLI_ENTRYPOINT,
        env: buildDetachedPerfTraceEnv(process.env, perfTraceArgs.value, sessionMeta.id),
        prepare: async (pid) => {
          lifecycle = buildSessionLifecycle({
            engine,
            detached: true,
            workerPid: pid,
            reattachCommand: `oracle session ${sessionMeta.id}`,
          });
          await sessionStore.updateSession(sessionMeta.id, { lifecycle });
        },
      }).catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        console.log(
          chalk.yellow(`Unable to detach session runner (${message}). Running inline...`),
        );
        return undefined;
      });
  const detached = workerPid !== undefined;
  if (!detached) {
    await sessionStore.updateSession(sessionMeta.id, { lifecycle });
  }
  const sessionWithLifecycle: SessionMetadata = { ...sessionMeta, lifecycle };

  if (!waitPreference) {
    if (!detached) {
      console.log(chalk.red("Unable to start in background; use --wait to run inline."));
      process.exitCode = 1;
      return;
    }
    for (const line of formatSessionLifecycleBlock(sessionWithLifecycle)) {
      console.log(line);
    }
    console.log(
      chalk.dim("Pro runs can take up to 60 minutes (usually 10-15). Add --wait to stay attached."),
    );
    return;
  }

  if (detached === false) {
    await runInteractiveSession(
      sessionWithLifecycle,
      liveRunOptions,
      sessionMode,
      browserConfig,
      false,
      notifications,
      userConfig,
      true,
      browserDeps,
      cwd,
    );
    return;
  }
  if (detached) {
    console.log(chalk.blue(`Reattach via: oracle session ${sessionMeta.id}`));
    await attachToDetachedSession(sessionMeta.id, workerPid);
  }
}

async function executeSession(sessionId: string) {
  let metadata: SessionMetadata | null = null;
  let writer: ReturnType<typeof sessionStore.createLogWriter> | null = null;
  const cancellation = new AbortController();
  const stopCancellationMonitor = new AbortController();
  let cancellationMarker: string | undefined;
  let cancellationMonitor: Promise<void> | undefined;
  try {
    metadata = await sessionStore.readSession(sessionId);
    if (!metadata) {
      throw new Error(`No session found with ID ${sessionId}`);
    }
    if (
      process.env.ORACLE_DETACHED_START_GATE === "1" &&
      metadata.lifecycle?.workerPid !== process.pid
    ) {
      throw new Error("Detached session worker started without a matching lifecycle handoff.");
    }
    const runOptions = buildRunOptionsFromMetadata(metadata);
    const sessionMode = getSessionMode(metadata);
    const browserConfig = getBrowserConfigFromMetadata(metadata);
    writer = sessionStore.createLogWriter(sessionId);
    if (sessionMode === "browser") {
      const paths = await sessionStore.getPaths(sessionId);
      cancellationMarker = detachedSessionCancellationPath(paths.dir, process.pid);
      cancellationMonitor = waitForDetachedSessionCancellation({
        markerPath: cancellationMarker,
        signal: stopCancellationMonitor.signal,
      }).then((requested) => {
        if (requested) {
          cancellation.abort(new BrowserRunCancelledError("Browser run cancelled by the user."));
        }
      });
    }
    const userConfig = (await loadUserConfig()).config;
    const notifications = deriveNotificationSettingsFromMetadata(
      metadata,
      process.env,
      userConfig.notify,
    );
    const { performSessionRun } = await import("../src/cli/sessionRunner.js");
    await performSessionRun({
      sessionMeta: metadata,
      runOptions,
      mode: sessionMode,
      browserConfig,
      cwd: metadata.cwd ?? process.cwd(),
      log: writer.logLine,
      write: writer.writeChunk,
      version: VERSION,
      notifications,
      signal: sessionMode === "browser" ? cancellation.signal : undefined,
    });
  } catch (error) {
    const cancelled = error instanceof BrowserRunCancelledError;
    process.exitCode = cancelled ? 130 : 1;
    const message = error instanceof Error ? error.message : String(error);
    if (!metadata) {
      if (!cancelled) console.error(chalk.red(message));
      return;
    }
    if (!cancelled) writer?.logLine(`ERROR: Detached session worker failed: ${message}`);
    const latest = await sessionStore.readSession(sessionId).catch(() => null);
    if (latest && !["completed", "partial", "error", "cancelled"].includes(latest.status)) {
      await sessionStore.updateSession(sessionId, {
        status: "error",
        completedAt: new Date().toISOString(),
        errorMessage: message,
        response: { status: "error" },
        error: {
          category: "internal",
          message,
        },
      });
    }
  } finally {
    stopCancellationMonitor.abort();
    await cancellationMonitor?.catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      writer?.logLine(`ERROR: Detached cancellation monitor failed: ${message}`);
    });
    if (cancellationMarker) {
      await clearDetachedSessionCancellation(cancellationMarker).catch(() => undefined);
    }
    writer?.stream.end();
  }
}

function printDebugHelp(cliName: string): void {
  console.log(chalk.bold("Advanced Options"));
  printDebugOptionGroup([
    ["--search <on|off>", "Enable or disable the server-side search tool (default on)."],
    ["--max-input <tokens>", "Override the input token budget."],
    ["--max-output <tokens>", "Override the max output tokens (model default otherwise)."],
  ]);
  console.log("");
  console.log(chalk.bold("Browser Options"));
  printDebugOptionGroup([
    ["--chatgpt-url <url>", "Override the ChatGPT web URL (workspace/folder targets)."],
    ["--browser-chrome-profile <name>", "Reuse cookies from a specific Chrome profile."],
    ["--browser-chrome-path <path>", "Point to a custom Chrome/Chromium binary."],
    ["--browser-cookie-path <path>", "Use a specific Chrome/Chromium cookie store file."],
    [
      "--browser-attach-running",
      "Attach to your current Chrome session through its local remote debugging toggle.",
    ],
    ["--browser-url <url>", "Alias for --chatgpt-url."],
    [
      "--browser-thinking-time <level>",
      "Thinking time: light, standard, extended, extra-high, pro, or heavy.",
    ],
    ["--browser-timeout <ms|s|m>", "Cap total wait time for the assistant response."],
    ["--browser-input-timeout <ms|s|m>", "Cap how long we wait for the composer textarea."],
    [
      "--browser-attachment-timeout <ms|s|m>",
      "Cap how long we wait for attachments to be ready before sending.",
    ],
    [
      "--browser-recheck-delay <ms|s|m|h>",
      "After timeout, wait then revisit the conversation to retry capture.",
    ],
    ["--browser-recheck-timeout <ms|s|m|h>", "Time budget for the delayed recheck attempt."],
    [
      "--browser-reuse-wait <ms|s|m|h>",
      "Wait for a shared Chrome profile before launching (parallel runs).",
    ],
    [
      "--browser-profile-lock-timeout <ms|s|m|h>",
      "Wait for the manual-login profile lock before sending.",
    ],
    [
      "--browser-max-concurrent-tabs <n>",
      "Soft limit for parallel tabs sharing one manual-login profile (default 3).",
    ],
    [
      "--browser-auto-reattach-delay <ms|s|m|h>",
      "Delay before periodic auto-reattach attempts after a timeout.",
    ],
    [
      "--browser-auto-reattach-interval <ms|s|m|h>",
      "Interval between auto-reattach attempts (0 disables).",
    ],
    ["--browser-auto-reattach-timeout <ms|s|m|h>", "Time budget for each auto-reattach attempt."],
    [
      "--browser-cookie-wait <ms|s|m>",
      "Wait before retrying cookie sync when Chrome cookies are empty or locked.",
    ],
    ["--browser-cookie-names <names>", "Comma-separated cookie allowlist for sync."],
    [
      "--browser-inline-cookies <jsonOrBase64>",
      "Use an inline cookie payload (JSON array or base64 JSON).",
    ],
    ["--browser-inline-cookies-file <path>", "Load the inline cookie payload from a file."],
    [
      "--browser-cookie-sync",
      "Copy cookies from live Chrome (opt-in; token rotation may invalidate that session).",
    ],
    ["--browser-no-cookie-sync", "Skip copying cookies from your main profile."],
    ["--browser-allow-cookie-errors", "Continue even if Chrome cookies cannot be copied."],
    [
      "--browser-manual-login",
      "Skip cookie copy; reuse a persistent automation profile and log in manually.",
    ],
    [
      "--browser-manual-login-profile-dir <path>",
      "Persistent Chrome profile directory for manual-login runs.",
    ],
    ["--browser-headless", "Launch Chrome in headless mode."],
    ["--browser-hide-window", "Hide the Chrome window (macOS headful only)."],
    ["--browser-no-focus", "Keep Chrome in the background during launch, new tabs, and send."],
    ["--no-browser-no-focus", "Let Chrome come to the front during launch, new tabs, and send."],
    ["--browser-keep-browser", "Leave Chrome running after completion."],
  ]);
  console.log("");
  console.log(chalk.dim(`Tip: run \`${cliName} --help\` to see the primary option set.`));
}

function printDebugOptionGroup(entries: Array<[string, string]>): void {
  const flagWidth = Math.max(...entries.map(([flag]) => flag.length));
  entries.forEach(([flag, description]) => {
    const label = chalk.cyan(flag.padEnd(flagWidth + 2));
    console.log(`  ${label}${description}`);
  });
}

function resolveWaitFlag({
  waitFlag,
  model,
  engine,
  reasoningMode,
}: {
  waitFlag?: boolean;
  model: ModelName;
  engine: EngineMode;
  reasoningMode?: ReasoningMode;
}): boolean {
  if (waitFlag === true) return true;
  if (waitFlag === false) return false;
  return defaultWaitPreference(model, engine, reasoningMode);
}

function resolveRestartWaitPreference({
  waitFlag,
  storedPreference,
  model,
  engine,
  reasoningMode,
}: {
  waitFlag?: boolean;
  storedPreference?: boolean;
  model: ModelName;
  engine: EngineMode;
  reasoningMode?: ReasoningMode;
}): boolean {
  if (waitFlag === true) return true;
  if (waitFlag === false) return false;
  if (typeof storedPreference === "boolean") return storedPreference;
  return defaultWaitPreference(model, engine, reasoningMode);
}

function resolveEffectiveModelIdForRun(model: ModelName, stored?: string): string {
  if (stored) return stored;
  if (model.startsWith("gemini")) {
    return resolveGeminiModelId(model);
  }
  return isKnownModel(model) ? (MODEL_CONFIGS[model].apiModel ?? model) : model;
}

program.action(async function (this: Command) {
  const options = this.optsWithGlobals() as CliOptions;
  await runRootCommand(options);
});

async function main(): Promise<void> {
  // npx runs the default binary; let the MCP transport own the alias lifetime.
  if (process.argv[2] === "oracle-mcp") {
    const { startMcpServer } = await import("../src/mcp/server.js");
    await startMcpServer();
    return;
  }
  if (perfTraceArgs.error) {
    console.error(`error: ${perfTraceArgs.error}`);
    console.error("(use --help for usage)");
    process.exitCode = 1;
    return;
  }
  const handleSigint = (): void => {
    console.log(chalk.yellow("\nCancelled."));
    process.exitCode = 130;
    // Browser/serve modes install their own SIGINT cleanup after this top-level handler.
    if (shouldExitAfterTopLevelSigint(process.listenerCount("SIGINT"))) {
      process.exit(130);
    }
  };
  process.once("SIGINT", handleSigint);
  try {
    await program.parseAsync([
      ...normalizedArgv.slice(0, 2),
      ...scopeSessionPathOption(program, normalizedArgv.slice(2)),
    ]);
  } finally {
    process.off("SIGINT", handleSigint);
  }
}

void main().catch((error: unknown) => {
  if (!isErrorLogged(error)) console.error(chalk.red("✖"), formatCliError(error));
  process.exitCode = 1;
});
