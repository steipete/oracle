import { CHATGPT_URL } from "../browser/constants.js";
import { normalizeChatgptUrl } from "../browser/utils.js";
import type { UserConfig } from "../config.js";
import { normalizeThinkingTimeLevel } from "../oracle/thinkingTime.js";
import type { ThinkingTimeLevel } from "../oracle/types.js";
import type {
  BrowserArchiveMode,
  BrowserCompletionMode,
  BrowserModelStrategy,
  BrowserResearchMode,
} from "../browser/types.js";
import { isGpt6ProAlias } from "./browserConfig.js";

export interface BrowserDefaultsOptions<NumericInput extends string | number = string | number> {
  model?: string;
  remoteChrome?: string;
  copyProfile?: string;
  chatgptUrl?: string;
  browserUrl?: string;
  browserChromeProfile?: string;
  browserChromePath?: string;
  browserCookiePath?: string;
  browserAttachRunning?: boolean;
  browserTimeout?: NumericInput;
  browserInputTimeout?: NumericInput;
  browserApprovalWait?: NumericInput;
  browserAttachmentTimeout?: NumericInput;
  browserRecheckDelay?: NumericInput;
  browserRecheckTimeout?: NumericInput;
  browserReuseWait?: NumericInput;
  browserProfileLockTimeout?: NumericInput;
  browserMaxConcurrentTabs?: NumericInput;
  browserAutoReattachDelay?: NumericInput;
  browserAutoReattachInterval?: NumericInput;
  browserAutoReattachTimeout?: NumericInput;
  browserCookieWait?: NumericInput;
  browserCookieSync?: boolean;
  browserPort?: number;
  browserHeadless?: boolean;
  browserHideWindow?: boolean;
  browserNoFocus?: boolean;
  browserKeepBrowser?: boolean;
  browserModelStrategy?: BrowserModelStrategy;
  browserThinkingTime?: ThinkingTimeLevel;
  browserResearch?: BrowserResearchMode;
  browserCaptureProviderNative?: boolean;
  /** Commander key for `--completion-mode` (no browser- prefix, so no browser- camelCase). */
  completionMode?: BrowserCompletionMode;
  browserArchive?: BrowserArchiveMode;
  browserManualLogin?: boolean;
  browserManualLoginProfileDir?: string | null;
  browserManualLoginCookieSync?: boolean;
}

type SourceGetter = (key: keyof BrowserDefaultsOptions) => string | undefined;

export function applyBrowserDefaultsFromConfig(
  options: BrowserDefaultsOptions,
  config: UserConfig,
  getSource: SourceGetter,
): void {
  const browser = config.browser;
  if (!browser) return;

  const isUnset = (key: keyof BrowserDefaultsOptions): boolean => {
    const source = getSource(key);
    return source === undefined || source === "default";
  };
  const attachRunningRequested =
    options.browserAttachRunning === true ||
    (isUnset("browserAttachRunning") && browser.attachRunning === true);
  const currentModelRequestedByCli =
    options.browserModelStrategy === "current" && getSource("browserModelStrategy") === "cli";
  const gpt6ProRequestedByCli = getSource("model") === "cli" && isGpt6ProAlias(options.model);

  if (
    !options.copyProfile &&
    isUnset("remoteChrome") &&
    options.remoteChrome === undefined &&
    browser.remoteChrome
  ) {
    const { host, port } = browser.remoteChrome;
    options.remoteChrome = `${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;
  }

  const configuredChatgptUrl = browser.chatgptUrl ?? browser.url;
  const cliChatgptSet = options.chatgptUrl !== undefined || options.browserUrl !== undefined;
  if (isUnset("chatgptUrl") && !cliChatgptSet && configuredChatgptUrl !== undefined) {
    options.chatgptUrl = normalizeChatgptUrl(configuredChatgptUrl ?? "", CHATGPT_URL);
  }

  if (
    !attachRunningRequested &&
    isUnset("browserChromeProfile") &&
    browser.chromeProfile !== undefined
  ) {
    options.browserChromeProfile = browser.chromeProfile ?? undefined;
  }
  if (isUnset("browserChromePath") && browser.chromePath !== undefined) {
    options.browserChromePath = browser.chromePath ?? undefined;
  }
  if (
    !attachRunningRequested &&
    isUnset("browserCookiePath") &&
    browser.chromeCookiePath !== undefined
  ) {
    options.browserCookiePath = browser.chromeCookiePath ?? undefined;
  }
  const apply = <K extends keyof BrowserDefaultsOptions>(
    key: K,
    value: BrowserDefaultsOptions[K],
  ) => {
    if (isUnset(key) && value !== undefined) options[key] = value;
  };
  const numeric = (value?: number) => (typeof value === "number" ? String(value) : undefined);

  apply("browserAttachRunning", browser.attachRunning);
  if (options.browserUrl === undefined) apply("browserUrl", browser.url);
  apply("browserTimeout", numeric(browser.timeoutMs));
  if (!attachRunningRequested && typeof browser.debugPort === "number") {
    apply("browserPort", browser.debugPort);
  }
  apply("browserInputTimeout", numeric(browser.inputTimeoutMs));
  apply("browserApprovalWait", numeric(browser.approvalWaitMs));
  apply("browserAttachmentTimeout", numeric(browser.attachmentTimeoutMs));
  apply("browserRecheckDelay", numeric(browser.assistantRecheckDelayMs));
  apply("browserRecheckTimeout", numeric(browser.assistantRecheckTimeoutMs));
  apply("browserReuseWait", numeric(browser.reuseChromeWaitMs));
  apply("browserProfileLockTimeout", numeric(browser.profileLockTimeoutMs));
  apply("browserMaxConcurrentTabs", numeric(browser.maxConcurrentTabs));
  apply("browserAutoReattachDelay", numeric(browser.autoReattachDelayMs));
  apply("browserAutoReattachInterval", numeric(browser.autoReattachIntervalMs));
  apply("browserAutoReattachTimeout", numeric(browser.autoReattachTimeoutMs));
  apply("browserCookieWait", numeric(browser.cookieSyncWaitMs));
  if (!attachRunningRequested) {
    apply("browserCookieSync", browser.cookieSync);
    apply("browserHeadless", browser.headless);
    apply("browserHideWindow", browser.hideWindow);
  }
  apply("browserNoFocus", browser.noFocus);
  if (!attachRunningRequested) apply("browserKeepBrowser", browser.keepBrowser);
  apply("browserModelStrategy", browser.modelStrategy);
  if (
    !currentModelRequestedByCli &&
    !gpt6ProRequestedByCli &&
    isUnset("browserThinkingTime") &&
    browser.thinkingTime !== undefined
  ) {
    options.browserThinkingTime = normalizeThinkingTimeLevel(browser.thinkingTime) ?? undefined;
  }
  if (typeof browser.captureProviderNative === "boolean") {
    apply("browserCaptureProviderNative", browser.captureProviderNative);
  }
  apply("completionMode", browser.completionMode);
  apply("browserResearch", browser.researchMode);
  apply("browserArchive", browser.archiveConversations);
  if (!attachRunningRequested) {
    apply("browserManualLogin", browser.manualLogin);
    apply("browserManualLoginProfileDir", browser.manualLoginProfileDir);
    apply("browserManualLoginCookieSync", browser.manualLoginCookieSync);
  }
}
