import {
  CHATGPT_URL,
  DEEP_RESEARCH_DEFAULT_TIMEOUT_MS,
  DEFAULT_MODEL_STRATEGY,
  DEFAULT_MODEL_TARGET,
} from "./constants.js";
import { normalizeBrowserModelStrategy } from "./modelStrategy.js";
import {
  DEFAULT_MAX_CONCURRENT_CHATGPT_TABS,
  normalizeMaxConcurrentTabs,
} from "./tabLeaseRegistry.js";
import type {
  BrowserAutomationConfig,
  BrowserCompletionMode,
  ResolvedBrowserConfig,
} from "./types.js";
import { normalizeChatgptUrl } from "./utils.js";
import { parseDuration } from "../duration.js";
import os from "node:os";
import path from "node:path";

export const DEFAULT_CHATGPT_COOKIE_NAMES = [
  "__Secure-next-auth.session-token",
  "__Secure-next-auth.session-token.0",
  "__Secure-next-auth.session-token.1",
  "_account",
  "cf_clearance",
  "__cf_bm",
  "_cfuvid",
  "CF_Authorization",
  "__cflb",
];

export const DEFAULT_BROWSER_CONFIG: ResolvedBrowserConfig = {
  chromeProfile: null,
  chromePath: null,
  chromeCookiePath: null,
  attachRunning: false,
  browserTabRef: null,
  url: CHATGPT_URL,
  chatgptUrl: CHATGPT_URL,
  timeoutMs: 1_200_000,
  debugPort: null,
  inputTimeoutMs: 60_000,
  approvalWaitMs: 20_000,
  attachmentTimeoutMs: 45_000,
  assistantRecheckDelayMs: 0,
  assistantRecheckTimeoutMs: 120_000,
  reuseChromeWaitMs: 10_000,
  profileLockTimeoutMs: 300_000,
  maxConcurrentTabs: DEFAULT_MAX_CONCURRENT_CHATGPT_TABS,
  autoReattachDelayMs: 0,
  autoReattachIntervalMs: 0,
  autoReattachTimeoutMs: 120_000,
  cookieSync: false,
  cookieNames: DEFAULT_CHATGPT_COOKIE_NAMES,
  cookieSyncWaitMs: 0,
  inlineCookies: null,
  inlineCookiesSource: null,
  headless: false,
  keepBrowser: false,
  hideWindow: false,
  noFocus: false,
  desiredModel: DEFAULT_MODEL_TARGET,
  modelStrategy: DEFAULT_MODEL_STRATEGY,
  debug: false,
  allowCookieErrors: false,
  remoteChrome: null,
  remoteChromeBrowserWSEndpoint: null,
  remoteChromeProfileRoot: null,
  manualLogin: false,
  manualLoginProfileDir: null,
  manualLoginCookieSync: false,
  researchMode: "off",
  archiveConversations: "auto",
  resumeConversationUrl: null,
  captureProviderNative: false,
  completionMode: "poll",
};

export function resolveBrowserConfig(
  config: BrowserAutomationConfig | undefined,
): ResolvedBrowserConfig {
  const debugPortEnv = parseDebugPort(
    process.env.ORACLE_BROWSER_PORT ?? process.env.ORACLE_BROWSER_DEBUG_PORT,
  );
  const allowCookieErrors = process.env.ORACLE_BROWSER_ALLOW_COOKIE_ERRORS?.trim();
  const envMaxConcurrentTabs = parseMaxConcurrentTabs(
    process.env.ORACLE_BROWSER_MAX_CONCURRENT_TABS,
  );
  const rawUrl = config?.chatgptUrl ?? config?.url ?? DEFAULT_BROWSER_CONFIG.url;
  const normalizedUrl = normalizeChatgptUrl(rawUrl, DEFAULT_BROWSER_CONFIG.url);
  const desiredModel =
    config?.desiredModel ?? DEFAULT_BROWSER_CONFIG.desiredModel ?? DEFAULT_MODEL_TARGET;
  const modelStrategy =
    normalizeBrowserModelStrategy(config?.modelStrategy) ??
    DEFAULT_BROWSER_CONFIG.modelStrategy ??
    DEFAULT_MODEL_STRATEGY;
  const isWindows = process.platform === "win32";
  const manualLogin =
    config?.manualLogin ?? (isWindows ? true : DEFAULT_BROWSER_CONFIG.manualLogin);
  const resolvedProfileDir = resolveManualLoginProfileDir(
    config?.manualLoginProfileDir,
    process.env.ORACLE_BROWSER_PROFILE_DIR,
  );
  const researchMode = normalizeResearchMode(config?.researchMode);
  const archiveConversations = normalizeArchiveMode(config?.archiveConversations);
  const defaultTimeoutMs =
    researchMode === "deep" ? DEEP_RESEARCH_DEFAULT_TIMEOUT_MS : DEFAULT_BROWSER_CONFIG.timeoutMs;
  return {
    ...DEFAULT_BROWSER_CONFIG,
    ...config,
    url: normalizedUrl,
    chatgptUrl: normalizedUrl,
    timeoutMs: config?.timeoutMs ?? defaultTimeoutMs,
    debugPort: config?.debugPort ?? debugPortEnv ?? DEFAULT_BROWSER_CONFIG.debugPort,
    inputTimeoutMs: config?.inputTimeoutMs ?? DEFAULT_BROWSER_CONFIG.inputTimeoutMs,
    approvalWaitMs: resolveBrowserApprovalWait(config?.approvalWaitMs),
    attachmentTimeoutMs: config?.attachmentTimeoutMs ?? DEFAULT_BROWSER_CONFIG.attachmentTimeoutMs,
    assistantRecheckDelayMs:
      config?.assistantRecheckDelayMs ?? DEFAULT_BROWSER_CONFIG.assistantRecheckDelayMs,
    assistantRecheckTimeoutMs:
      config?.assistantRecheckTimeoutMs ?? DEFAULT_BROWSER_CONFIG.assistantRecheckTimeoutMs,
    reuseChromeWaitMs: config?.reuseChromeWaitMs ?? DEFAULT_BROWSER_CONFIG.reuseChromeWaitMs,
    profileLockTimeoutMs:
      config?.profileLockTimeoutMs ?? DEFAULT_BROWSER_CONFIG.profileLockTimeoutMs,
    maxConcurrentTabs: normalizeMaxConcurrentTabs(
      config?.maxConcurrentTabs ?? envMaxConcurrentTabs ?? DEFAULT_BROWSER_CONFIG.maxConcurrentTabs,
    ),
    autoReattachDelayMs: config?.autoReattachDelayMs ?? DEFAULT_BROWSER_CONFIG.autoReattachDelayMs,
    autoReattachIntervalMs:
      config?.autoReattachIntervalMs ?? DEFAULT_BROWSER_CONFIG.autoReattachIntervalMs,
    autoReattachTimeoutMs:
      config?.autoReattachTimeoutMs ?? DEFAULT_BROWSER_CONFIG.autoReattachTimeoutMs,
    cookieSync: config?.cookieSync ?? DEFAULT_BROWSER_CONFIG.cookieSync,
    cookieNames: config?.cookieNames ?? DEFAULT_BROWSER_CONFIG.cookieNames,
    cookieSyncWaitMs: config?.cookieSyncWaitMs ?? DEFAULT_BROWSER_CONFIG.cookieSyncWaitMs,
    inlineCookies: config?.inlineCookies ?? DEFAULT_BROWSER_CONFIG.inlineCookies,
    inlineCookiesSource: config?.inlineCookiesSource ?? DEFAULT_BROWSER_CONFIG.inlineCookiesSource,
    headless: config?.headless ?? DEFAULT_BROWSER_CONFIG.headless,
    keepBrowser: config?.keepBrowser ?? DEFAULT_BROWSER_CONFIG.keepBrowser,
    hideWindow: config?.hideWindow ?? DEFAULT_BROWSER_CONFIG.hideWindow,
    noFocus: resolveBrowserNoFocus(config),
    desiredModel,
    modelStrategy,
    chromeProfile: config?.chromeProfile ?? DEFAULT_BROWSER_CONFIG.chromeProfile,
    chromePath: config?.chromePath ?? DEFAULT_BROWSER_CONFIG.chromePath,
    chromeCookiePath: config?.chromeCookiePath ?? DEFAULT_BROWSER_CONFIG.chromeCookiePath,
    attachRunning: config?.attachRunning ?? DEFAULT_BROWSER_CONFIG.attachRunning,
    browserTabRef: config?.browserTabRef ?? DEFAULT_BROWSER_CONFIG.browserTabRef,
    debug: config?.debug ?? DEFAULT_BROWSER_CONFIG.debug,
    allowCookieErrors:
      config?.allowCookieErrors ??
      (allowCookieErrors?.toLowerCase() === "true" || allowCookieErrors === "1"),
    remoteChromeBrowserWSEndpoint:
      config?.remoteChromeBrowserWSEndpoint ?? DEFAULT_BROWSER_CONFIG.remoteChromeBrowserWSEndpoint,
    remoteChromeProfileRoot:
      config?.remoteChromeProfileRoot ?? DEFAULT_BROWSER_CONFIG.remoteChromeProfileRoot,
    thinkingTime: config?.thinkingTime,
    researchMode,
    archiveConversations,
    resumeConversationUrl:
      config?.resumeConversationUrl ?? DEFAULT_BROWSER_CONFIG.resumeConversationUrl,
    captureProviderNative:
      config?.captureProviderNative ?? DEFAULT_BROWSER_CONFIG.captureProviderNative,
    completionMode: normalizeBrowserCompletionMode(config?.completionMode),
    manualLogin,
    manualLoginProfileDir: manualLogin ? resolvedProfileDir : null,
    manualLoginCookieSync:
      config?.manualLoginCookieSync ?? DEFAULT_BROWSER_CONFIG.manualLoginCookieSync,
  };
}

export function normalizeResearchMode(value: unknown): "off" | "search" | "deep" {
  return value === "deep" || value === "search" ? value : "off";
}

/** Anything but an explicit "observe" keeps the default poll strategy. */
export function normalizeBrowserCompletionMode(value: unknown): BrowserCompletionMode {
  return value === "observe" ? "observe" : "poll";
}

function normalizeArchiveMode(value: unknown): "auto" | "always" | "never" {
  return value === "always" || value === "never" ? value : "auto";
}

function parseDebugPort(raw?: string | null): number | null {
  if (!raw) return null;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0 || value > 65535) {
    return null;
  }
  return value;
}

function parseMaxConcurrentTabs(raw?: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value <= 0) {
    return null;
  }
  return value;
}

function resolveManualLoginProfileDir(...candidates: Array<string | null | undefined>): string {
  for (const candidate of candidates) {
    const profileDir = candidate?.trim();
    if (profileDir) return profileDir;
  }
  return path.join(os.homedir(), ".oracle", "browser-profile");
}

/**
 * Whether --browser-no-focus applies. Every reader goes through this, so DEFAULT_BROWSER_CONFIG.noFocus
 * is the one place the default lives; an explicit false (flag or config) always wins.
 */
export function resolveBrowserNoFocus(config?: { noFocus?: boolean } | null): boolean {
  return config?.noFocus ?? DEFAULT_BROWSER_CONFIG.noFocus;
}

export function resolveBrowserApprovalWait(value?: string | number): number {
  const raw = value ?? process.env.ORACLE_BROWSER_APPROVAL_WAIT?.trim();
  if (raw === undefined || raw === "") return DEFAULT_BROWSER_CONFIG.approvalWaitMs;
  const parsed = typeof raw === "number" ? raw : parseDuration(raw, Number.NaN);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > 2_147_483_647) {
    throw new Error(
      "Invalid browser approval wait: use a positive duration up to 2147483647ms (for example --browser-approval-wait 5m, browser.approvalWaitMs: 300000, or ORACLE_BROWSER_APPROVAL_WAIT=5m).",
    );
  }
  return parsed;
}
