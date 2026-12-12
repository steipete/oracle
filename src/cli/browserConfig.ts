import fs from "node:fs/promises";
import path from "node:path";
import chalk from "chalk";
import type { BrowserSessionConfig } from "../sessionStore.js";
import type { ModelName, ThinkingTimeLevel } from "../oracle/types.js";
import {
  assertSupportedThinkingLevel,
  normalizeThinkingTimeLevel,
} from "../oracle/thinkingTime.js";
import { CHATGPT_URL, DEFAULT_MODEL_STRATEGY, DEFAULT_MODEL_TARGET } from "../browser/constants.js";
import { normalizeChatgptUrl } from "../browser/utils.js";
import { parseDuration } from "../duration.js";
import { resolveBrowserApprovalWait, resolveBrowserNoFocus } from "../browser/config.js";
import { normalizeBrowserModelStrategy } from "../browser/modelStrategy.js";
import type {
  BrowserArchiveMode,
  BrowserModelStrategy,
  BrowserResearchMode,
} from "../browser/types.js";
import type { CookieParam } from "../browser/types.js";
import { getOracleHomeDir } from "../oracleHome.js";
import { DEFAULT_MODEL, MODEL_CONFIGS } from "../oracle/config.js";

export const DEFAULT_BROWSER_MODEL: ModelName = "gpt-6-pro";

const DEFAULT_BROWSER_TIMEOUT_MS = 1_200_000;
const DEFAULT_BROWSER_INPUT_TIMEOUT_MS = 60_000;
const DEFAULT_BROWSER_ATTACHMENT_TIMEOUT_MS = 45_000;
const DEFAULT_BROWSER_RECHECK_TIMEOUT_MS = 120_000;
const DEFAULT_BROWSER_AUTO_REATTACH_TIMEOUT_MS = 120_000;
const DEFAULT_CHROME_PROFILE = "Default";
const CURRENT_CHATGPT_PRO_ALIASES = new Set([
  "gpt-5-pro",
  "gpt-5.1-pro",
  "gpt-5.2-pro",
  "gpt-5.4-pro",
]);

// Ordered array: most specific models first to ensure correct selection.
// The browser label is passed to the model picker which fuzzy-matches against ChatGPT's UI.
const BROWSER_MODEL_LABELS: [ModelName, string][] = [
  ["gpt-6.3-astra", "GPT-6.3 Astra"],
  ["gpt-6.2-astra", "GPT-6.2 Astra"],
  ["gpt-6.2-sol", "GPT-6.2 Sol"],
  ["gpt-6.1-sol", "GPT-6.1 Sol"],
  ["gpt-6.1-terra", "GPT-6.1 Terra"],
  ["gpt-6-luna", "GPT-6 Luna"],
  // Most specific first (e.g., "gpt-5.2-thinking" before "gpt-5.2")
  // GPT-6 (Astra) is a model radio; GPT-6 Pro selects that radio with Pro power.
  // The picker also recognizes the legacy Latest labels for older layouts.
  ["gpt-6-pro", "GPT-6"],
  ["gpt-6-astra", "GPT-6"],
  ["gpt-5.6-sol", "GPT-5.6 Sol"],
  ["gpt-5.6", "GPT-5.6 Sol"],
  ["gpt-5.5-pro", "GPT-5.5"],
  ["gpt-5.5-instant", "GPT-5.5 Instant"],
  ["gpt-5.5", "Thinking 5.5"],
  ["gpt-5.4-pro", "Pro"],
  ["gpt-5.2-thinking", "GPT-5.2 Thinking"],
  ["gpt-5.2-instant", "GPT-5.2 Instant"],
  ["gpt-5.2-pro", "Pro"],
  ["gpt-5.1-pro", "Pro"],
  ["gpt-5-pro", "Pro"],
  // Base models last (least specific)
  ["gpt-5.4", "Thinking 5.4"],
  ["gpt-5.2", "GPT-5.2"], // Selects "Auto" in ChatGPT UI
  ["gpt-5.1", "GPT-5.2"], // Legacy alias → Auto
  ["gemini-3.1-flash-lite", "Gemini 3.1 Flash-Lite"],
  ["gemini-3.5-flash", "Gemini 3.5 Flash"],
  ["gemini-3.1-pro", "Gemini 3.1 Pro"],
  ["gemini-3-pro", "Gemini 3.1 Pro"],
  ["gemini-3-pro-deep-think", "gemini-3-deep-think"],
];

export interface BrowserFlagOptions {
  browserChromeProfile?: string;
  browserChromePath?: string;
  browserCookiePath?: string;
  browserAttachRunning?: boolean;
  browserTab?: string;
  chatgptUrl?: string;
  browserUrl?: string;
  browserTimeout?: string;
  browserInputTimeout?: string;
  browserApprovalWait?: string;
  browserAttachmentTimeout?: string;
  browserRecheckDelay?: string;
  browserRecheckTimeout?: string;
  browserReuseWait?: string;
  browserProfileLockTimeout?: string;
  browserMaxConcurrentTabs?: string;
  browserAutoReattachDelay?: string;
  browserAutoReattachInterval?: string;
  browserAutoReattachTimeout?: string;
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
  browserManualLogin?: boolean;
  browserManualLoginProfileDir?: string | null;
  browserManualLoginCookieSync?: boolean;
  copyProfile?: string;
  remoteHost?: string;
  /** Thinking time intensity: 'light', 'standard', 'extended', 'extra-high', 'pro', 'heavy' */
  browserThinkingTime?: ThinkingTimeLevel;
  browserResearch?: BrowserResearchMode;
  browserArchive?: BrowserArchiveMode;
  browserCaptureProviderNative?: boolean;
  browserModelLabel?: string;
  /** Original model request before browser alias normalization. */
  browserRequestedModel?: ModelName;
  browserModelStrategy?: BrowserModelStrategy;
  browserAllowCookieErrors?: boolean;
  remoteChrome?: string;
  browserPort?: number;
  browserDebugPort?: number;
  model: ModelName;
  verbose?: boolean;
}

export function normalizeChatGptModelForBrowser(model: ModelName): ModelName {
  const normalized = model.toLowerCase() as ModelName;
  if (normalized === "latest") return DEFAULT_MODEL;
  // Browser-only alias: gpt-6-pro keeps its name so the Pro tier default survives (label "GPT-6").
  if (isGpt6ProAlias(normalized)) {
    return "gpt-6-pro" as ModelName;
  }
  if (isGpt6Alias(normalized)) {
    return "gpt-6-astra";
  }
  if (!normalized.startsWith("gpt-") || normalized.includes("codex")) {
    return model;
  }

  if (
    normalized === "gpt-5.6-sol" ||
    normalized === "gpt-5.6" ||
    normalized === "gpt-5.5-pro" ||
    normalized === "gpt-5.5-instant" ||
    normalized === "gpt-5.5" ||
    normalized === "gpt-5.4"
  ) {
    return normalized;
  }

  // Pro variants: resolve to the latest Pro model in ChatGPT.
  if (isCurrentChatGptProAlias(normalized)) {
    return "gpt-5.6-sol";
  }

  // Explicit model variants: keep as-is (they have their own browser labels)
  if (normalized === "gpt-5.2-thinking" || normalized === "gpt-5.2-instant") {
    return normalized;
  }

  // Legacy aliases: map to base GPT-5.2 (Auto)
  if (normalized === "gpt-5.1") {
    return "gpt-5.2";
  }

  return model;
}

// Documented spellings only: gpt-6, gpt-6-astra, gpt-6-pro (plus their label forms such as
// "GPT-6 Pro") and "latest" map to ChatGPT's "GPT-6" model. Any other gpt-6-* id (gpt-6-codex,
// gpt-6-custom, ...) is not an alias and must pass through unchanged for custom/OpenRouter use.
const GPT6_ALIAS_PATTERN = /^gpt[-_ ]?6(?:[-_ ](?:astra|pro))?$/;
const GPT6_PRO_ALIAS_PATTERN = /^gpt[-_ ]?6[-_ ]pro$/;

export function isGpt6Alias(model: string | undefined): boolean {
  const normalized = model?.trim().toLowerCase() ?? "";
  return normalized === "latest" || GPT6_ALIAS_PATTERN.test(normalized);
}

export function isGpt6ProAlias(model: string | undefined): boolean {
  return GPT6_PRO_ALIAS_PATTERN.test(model?.trim().toLowerCase() ?? "");
}

export function isCurrentChatGptProAlias(model: string | undefined): boolean {
  return CURRENT_CHATGPT_PRO_ALIASES.has(model?.trim().toLowerCase() ?? "");
}

export function resolveDefaultBrowserThinkingTime({
  model,
  requestedModel,
  modelStrategy,
}: {
  model: string;
  requestedModel?: string;
  modelStrategy?: BrowserModelStrategy;
}): ThinkingTimeLevel | undefined {
  const strategy = normalizeBrowserModelStrategy(modelStrategy) ?? DEFAULT_MODEL_STRATEGY;
  if (strategy !== "select" && strategy !== "strict") return undefined;
  const normalizedModel = normalizeChatGptModelForBrowser(model as ModelName);
  return isCurrentChatGptProAlias(requestedModel ?? model) ||
    isGpt6ProAlias(requestedModel ?? model) ||
    normalizedModel === "gpt-6-pro" ||
    normalizedModel === "gpt-5.5-pro"
    ? "pro"
    : undefined;
}

export function assertBrowserThinkingTarget(
  model: ModelName,
  level?: ThinkingTimeLevel,
  strategy: BrowserModelStrategy = DEFAULT_MODEL_STRATEGY,
): void {
  if (strategy === "select" || strategy === "strict") {
    assertSupportedThinkingLevel(normalizeChatGptModelForBrowser(model), level);
  }
}

export async function buildBrowserConfig(
  options: BrowserFlagOptions,
): Promise<BrowserSessionConfig> {
  if (options.copyProfile && options.browserKeepBrowser) {
    throw new Error(
      "--copy-profile cannot be combined with --browser-keep-browser: the copied profile is a throwaway that is deleted after the run, so it must not be retained.",
    );
  }
  if (options.copyProfile && options.browserManualLogin) {
    throw new Error(
      "--copy-profile cannot be combined with --browser-manual-login: choose either a throwaway copied profile or the persistent manual-login profile.",
    );
  }
  if (options.copyProfile && options.remoteChrome) {
    throw new Error(
      "--copy-profile cannot be combined with --remote-chrome: copied profiles require a locally launched Chrome instance.",
    );
  }
  if (options.copyProfile && options.remoteHost) {
    throw new Error(
      "--copy-profile cannot be combined with --remote-host: the local profile source is not available to the remote browser service.",
    );
  }
  const desiredModelOverride = options.browserModelLabel?.trim();
  const normalizedOverride = desiredModelOverride?.toLowerCase() ?? "";
  const baseModel = options.model.toLowerCase();
  const isChatGptModel = baseModel.startsWith("gpt-") && !baseModel.includes("codex");
  const shouldUseOverride =
    !isChatGptModel && normalizedOverride.length > 0 && normalizedOverride !== baseModel;
  const modelStrategy =
    normalizeBrowserModelStrategy(options.browserModelStrategy) ?? DEFAULT_MODEL_STRATEGY;
  const thinkingTime =
    normalizeThinkingTimeLevel(options.browserThinkingTime) ??
    resolveDefaultBrowserThinkingTime({
      model: options.model,
      requestedModel: options.browserRequestedModel,
      modelStrategy,
    });
  assertBrowserThinkingTarget(options.model, thinkingTime, modelStrategy);
  assertBrowserModelAvailable(options.model, modelStrategy);
  const cookieNames = parseCookieNames(
    options.browserCookieNames ?? process.env.ORACLE_BROWSER_COOKIE_NAMES,
  );
  let inline = await resolveInlineCookies({
    inlineArg: options.browserInlineCookies,
    inlineFileArg: options.browserInlineCookiesFile,
    envPayload: process.env.ORACLE_BROWSER_COOKIES_JSON,
    envFile: process.env.ORACLE_BROWSER_COOKIES_FILE,
    cwd: process.cwd(),
  });
  const chromeCookieSyncRequested =
    options.browserNoCookieSync !== true &&
    (options.browserCookieSync === true || options.browserManualLoginCookieSync === true);
  if (inline?.source?.startsWith("home:") && chromeCookieSyncRequested) {
    inline = undefined;
  }

  let remoteChrome: { host: string; port: number } | undefined;
  if (options.remoteChrome) {
    remoteChrome = parseRemoteChromeTarget(options.remoteChrome);
  }
  const attachRunning = options.browserAttachRunning === true;
  validateAttachRunningOptions(options, {
    attachRunning,
    hasInlineCookies: Boolean(inline?.cookies),
  });
  const rawUrl = options.chatgptUrl ?? options.browserUrl;
  const url = rawUrl ? normalizeChatgptUrl(rawUrl, CHATGPT_URL) : undefined;

  const desiredModel = isChatGptModel
    ? mapModelToBrowserLabel(options.model)
    : shouldUseOverride
      ? desiredModelOverride
      : mapModelToBrowserLabel(options.model);

  return {
    chromeProfile: options.copyProfile
      ? (options.browserChromeProfile ?? null)
      : (options.browserChromeProfile ?? DEFAULT_CHROME_PROFILE),
    chromePath: options.browserChromePath ?? null,
    chromeCookiePath: options.browserCookiePath ?? null,
    attachRunning,
    url,
    debugPort: selectBrowserPort(options),
    timeoutMs: options.browserTimeout
      ? parseBrowserDuration(
          options.browserTimeout,
          "--browser-timeout",
          DEFAULT_BROWSER_TIMEOUT_MS,
        )
      : undefined,
    inputTimeoutMs: options.browserInputTimeout
      ? parseBrowserDuration(
          options.browserInputTimeout,
          "--browser-input-timeout",
          DEFAULT_BROWSER_INPUT_TIMEOUT_MS,
        )
      : undefined,
    approvalWaitMs: resolveBrowserApprovalWait(options.browserApprovalWait),
    attachmentTimeoutMs: options.browserAttachmentTimeout
      ? parseBrowserDuration(
          options.browserAttachmentTimeout,
          "--browser-attachment-timeout",
          DEFAULT_BROWSER_ATTACHMENT_TIMEOUT_MS,
        )
      : undefined,
    assistantRecheckDelayMs: options.browserRecheckDelay
      ? parseBrowserDuration(options.browserRecheckDelay, "--browser-recheck-delay", 0)
      : undefined,
    assistantRecheckTimeoutMs: options.browserRecheckTimeout
      ? parseBrowserDuration(
          options.browserRecheckTimeout,
          "--browser-recheck-timeout",
          DEFAULT_BROWSER_RECHECK_TIMEOUT_MS,
        )
      : undefined,
    reuseChromeWaitMs: options.browserReuseWait
      ? parseBrowserDuration(options.browserReuseWait, "--browser-reuse-wait", 0)
      : undefined,
    profileLockTimeoutMs: options.browserProfileLockTimeout
      ? parseBrowserDuration(options.browserProfileLockTimeout, "--browser-profile-lock-timeout", 0)
      : undefined,
    maxConcurrentTabs: parseMaxConcurrentTabs(options.browserMaxConcurrentTabs),
    autoReattachDelayMs: options.browserAutoReattachDelay
      ? parseBrowserDuration(options.browserAutoReattachDelay, "--browser-auto-reattach-delay", 0)
      : undefined,
    autoReattachIntervalMs: options.browserAutoReattachInterval
      ? parseBrowserDuration(
          options.browserAutoReattachInterval,
          "--browser-auto-reattach-interval",
          0,
        )
      : undefined,
    autoReattachTimeoutMs: options.browserAutoReattachTimeout
      ? parseBrowserDuration(
          options.browserAutoReattachTimeout,
          "--browser-auto-reattach-timeout",
          DEFAULT_BROWSER_AUTO_REATTACH_TIMEOUT_MS,
        )
      : undefined,
    cookieSyncWaitMs: options.browserCookieWait
      ? parseBrowserDuration(options.browserCookieWait, "--browser-cookie-wait", 0)
      : undefined,
    cookieSync: inline?.cookies?.length
      ? true
      : options.browserNoCookieSync
        ? false
        : options.browserCookieSync === true || options.browserManualLoginCookieSync === true
          ? true
          : undefined,
    cookieNames,
    inlineCookies: inline?.cookies,
    inlineCookiesSource: inline?.source ?? null,
    headless: options.browserHeadless === true ? true : undefined,
    keepBrowser: options.browserKeepBrowser ? true : undefined,
    manualLogin: options.browserManualLogin === undefined ? undefined : options.browserManualLogin,
    manualLoginProfileDir: options.browserManualLoginProfileDir ?? undefined,
    manualLoginCookieSync: inline?.cookies?.length ? true : options.browserManualLoginCookieSync,
    copyProfileSource: options.copyProfile ?? undefined,
    hideWindow: options.browserHideWindow ? true : undefined,
    // Save what the run uses, so recovery and reattach later follow this run's setting rather
    // than whatever the default is by then. An explicit false still opts out.
    noFocus: resolveBrowserNoFocus({ noFocus: options.browserNoFocus }),
    desiredModel,
    modelStrategy,
    debug: options.verbose ? true : undefined,
    // Allow cookie failures by default so runs can continue without Chrome/Keychain secrets.
    allowCookieErrors: options.browserAllowCookieErrors ?? true,
    remoteChrome,
    browserTabRef: options.browserTab ?? undefined,
    thinkingTime,
    researchMode:
      options.browserResearch === "deep" || options.browserResearch === "search"
        ? options.browserResearch
        : "off",
    archiveConversations: options.browserArchive,
    captureProviderNative: options.browserCaptureProviderNative,
  };
}

function assertBrowserModelAvailable(model: ModelName, modelStrategy: BrowserModelStrategy): void {
  if (modelStrategy !== "select" && modelStrategy !== "strict") return;
  const normalized = normalizeChatGptModelForBrowser(model);
  if (
    normalized !== "gpt-5.2" &&
    normalized !== "gpt-5.2-instant" &&
    normalized !== "gpt-5.2-thinking"
  ) {
    return;
  }
  throw new Error(
    `Browser model "${model}" is retired because ChatGPT no longer offers GPT-5.2 base, Instant, or Thinking. Choose a current GPT-5.5/GPT-5.6 browser model, use --browser-model-strategy current to keep ChatGPT's active model, or use --engine api to retain the GPT-5.2 API alias.`,
  );
}

function validateAttachRunningOptions(
  options: BrowserFlagOptions,
  {
    attachRunning,
    hasInlineCookies,
  }: {
    attachRunning: boolean;
    hasInlineCookies: boolean;
  },
): void {
  if (!attachRunning) {
    return;
  }
  const conflicts = [
    options.browserChromeProfile ? "--browser-chrome-profile" : null,
    options.browserCookiePath ? "--browser-cookie-path" : null,
    options.browserCookieSync ? "--browser-cookie-sync" : null,
    options.browserNoCookieSync ? "--browser-no-cookie-sync" : null,
    options.browserHeadless ? "--browser-headless" : null,
    options.browserHideWindow ? "--browser-hide-window" : null,
    options.browserKeepBrowser ? "--browser-keep-browser" : null,
    options.browserManualLogin ? "--browser-manual-login" : null,
    options.browserManualLoginProfileDir ? "--browser-manual-login-profile-dir" : null,
    options.copyProfile ? "--copy-profile" : null,
    hasInlineCookies ? "--browser-inline-cookies/--browser-inline-cookies-file" : null,
    options.browserPort != null || options.browserDebugPort != null
      ? "--browser-port/--browser-debug-port"
      : null,
  ].filter((value): value is string => Boolean(value));

  if (conflicts.length > 0) {
    throw new Error(
      `--browser-attach-running cannot be combined with ${conflicts.join(", ")} because attach mode reuses an already-running browser instead of launching and configuring its own Chrome instance.`,
    );
  }
}

function selectBrowserPort(options: BrowserFlagOptions): number | null {
  const candidate = options.browserPort ?? options.browserDebugPort;
  if (candidate === undefined || candidate === null) return null;
  if (!Number.isFinite(candidate) || candidate <= 0 || candidate > 65_535) {
    throw new Error(`Invalid browser port: ${candidate}. Expected a number between 1 and 65535.`);
  }
  return candidate;
}

function parseMaxConcurrentTabs(raw?: string): number | undefined {
  if (!raw) return undefined;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid browser max concurrent tabs: ${raw}. Expected a positive integer.`);
  }
  return Math.trunc(value);
}

function parseBrowserDuration(raw: string, optionName: string, fallbackMs: number): number {
  const parsed = parseDuration(raw, Number.NaN);
  if (Number.isFinite(parsed)) return parsed;
  console.log(
    chalk.yellow(
      `Warning: invalid ${optionName} duration "${raw}"; using fallback ${fallbackMs}ms.`,
    ),
  );
  return fallbackMs;
}

export function mapModelToBrowserLabel(model: ModelName): string {
  const normalized = normalizeChatGptModelForBrowser(model);
  // Iterate ordered array to find first match (most specific first)
  for (const [key, label] of BROWSER_MODEL_LABELS) {
    if (key === normalized) {
      return label;
    }
  }
  if (normalized.startsWith("gpt-") && Object.hasOwn(MODEL_CONFIGS, normalized)) {
    throw new Error(`${normalized} has no verified ChatGPT browser label. Use --engine api.`);
  }
  return DEFAULT_MODEL_TARGET;
}

export function resolveBrowserModelLabel(input: string | undefined, model: ModelName): string {
  const trimmed = input?.trim?.() ?? "";
  if (!trimmed) {
    return mapModelToBrowserLabel(model);
  }
  const normalizedInput = trimmed.toLowerCase();
  if (
    normalizedInput === model.toLowerCase() ||
    (normalizedInput === "latest" && model === DEFAULT_MODEL) ||
    (isGpt6Alias(normalizedInput) && (model === "gpt-6-astra" || model === "gpt-6-pro")) ||
    (isGpt6ProAlias(normalizedInput) && model === "gpt-6-pro")
  ) {
    return mapModelToBrowserLabel(model);
  }
  return trimmed;
}

export function parseRemoteChromeTarget(raw: string): { host: string; port: number } {
  const target = raw.trim();
  if (!target) {
    throw new Error(
      "Invalid remote-chrome value: expected host:port but received an empty string.",
    );
  }

  const ipv6Match = target.match(/^\[(.+)]:(\d+)$/);
  let host: string | undefined;
  let portSegment: string | undefined;

  if (ipv6Match) {
    host = ipv6Match[1]?.trim();
    portSegment = ipv6Match[2]?.trim();
  } else {
    const lastColon = target.lastIndexOf(":");
    if (lastColon === -1) {
      throw new Error(
        `Invalid remote-chrome format: ${target}. Expected host:port (IPv6 must use [host]:port notation).`,
      );
    }
    host = target.slice(0, lastColon).trim();
    portSegment = target.slice(lastColon + 1).trim();
    if (host.includes(":")) {
      throw new Error(
        `Invalid remote-chrome format: ${target}. Wrap IPv6 addresses in brackets, e.g. --remote-chrome "[2001:db8::1]:9222".`,
      );
    }
  }

  if (!host) {
    throw new Error(
      `Invalid remote-chrome format: ${target}. Host portion is missing; expected host:port.`,
    );
  }
  const port = Number.parseInt(portSegment ?? "", 10);
  if (!Number.isFinite(port) || port <= 0 || port > 65_535) {
    throw new Error(
      `Invalid remote-chrome port: "${portSegment ?? ""}". Expected a number between 1 and 65535.`,
    );
  }
  return { host, port };
}

function parseCookieNames(raw?: string | null): string[] | undefined {
  if (!raw) return undefined;
  const names = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return names.length ? names : undefined;
}

async function resolveInlineCookies({
  inlineArg,
  inlineFileArg,
  envPayload,
  envFile,
  cwd,
}: {
  inlineArg?: string | null;
  inlineFileArg?: string | null;
  envPayload?: string | null;
  envFile?: string | null;
  cwd: string;
}): Promise<{ cookies: CookieParam[]; source: string } | undefined> {
  const tryLoad = async (source: string | undefined | null, allowPathResolution: boolean) => {
    if (!source) return undefined;
    const trimmed = source.trim();
    if (!trimmed) return undefined;
    if (allowPathResolution) {
      const resolved = path.isAbsolute(trimmed) ? trimmed : path.join(cwd, trimmed);
      try {
        const stat = await fs.stat(resolved);
        if (stat.isFile()) {
          const fileContent = await fs.readFile(resolved, "utf8");
          const parsed = parseInlineCookiesPayload(fileContent);
          if (parsed) return parsed;
        }
      } catch {
        // not a file; treat as payload below
      }
    }
    return parseInlineCookiesPayload(trimmed);
  };

  const sources = [
    { value: inlineFileArg, allowPath: true, source: "inline-file" },
    { value: inlineArg, allowPath: true, source: "inline-arg" },
    { value: envFile, allowPath: true, source: "env-file" },
    { value: envPayload, allowPath: false, source: "env-payload" },
  ];

  for (const { value, allowPath, source } of sources) {
    const parsed = await tryLoad(value, allowPath);
    if (parsed) return { cookies: parsed, source };
  }

  // fallback: ~/.oracle/cookies.{json,base64}
  const oracleHome = getOracleHomeDir();
  const candidates = ["cookies.json", "cookies.base64"];
  for (const file of candidates) {
    const fullPath = path.join(oracleHome, file);
    try {
      const stat = await fs.stat(fullPath);
      if (!stat.isFile()) continue;
      const content = await fs.readFile(fullPath, "utf8");
      const parsed = parseInlineCookiesPayload(content);
      if (parsed) return { cookies: parsed, source: `home:${file}` };
    } catch {
      // ignore missing/invalid
    }
  }
  return undefined;
}

function parseInlineCookiesPayload(raw?: string | null): CookieParam[] | undefined {
  if (!raw) return undefined;
  const text = raw.trim();
  if (!text) return undefined;
  let jsonPayload = text;
  // Attempt base64 decode first; fall back to raw text on failure.
  try {
    const decoded = Buffer.from(text, "base64").toString("utf8");
    if (decoded.trim().startsWith("[")) {
      jsonPayload = decoded;
    }
  } catch {
    // not base64; continue with raw text
  }
  try {
    const parsed = JSON.parse(jsonPayload) as unknown;
    if (Array.isArray(parsed)) {
      return parsed as CookieParam[];
    }
  } catch {
    // invalid json; skip silently to keep this hidden flag non-fatal
  }
  return undefined;
}
