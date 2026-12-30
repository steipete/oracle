import CDP from "chrome-remote-interface";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import type { BrowserRuntimeMetadata, BrowserSessionConfig } from "../sessionStore.js";
import {
  waitForAssistantResponse,
  captureAssistantMarkdown,
  navigateToChatGPT,
  ensureNotBlocked,
  ensureLoggedIn,
  ensurePromptReady,
  waitForResumedConversationHydration,
} from "./pageActions.js";
import type { BrowserLogger, ChromeClient } from "./types.js";
import {
  launchChrome,
  connectToChrome,
  connectToRemoteChrome,
  positionChromeWindowOffscreen,
  positionChromeWindowOnscreen,
  connectToRemoteChromeTarget,
  listRemoteChromeTargets,
} from "./chromeLifecycle.js";
import {
  resolveBrowserApprovalWait,
  resolveBrowserConfig,
  resolveBrowserNoFocus,
} from "./config.js";
import { clearStaleChatGptConversationCookies, syncCookies } from "./cookies.js";
import { CHATGPT_URL } from "./constants.js";
import { buildConversationTurnListExpression } from "./conversationTurns.js";
import { cleanupStaleProfileState } from "./profileState.js";
import { readDevToolsActivePortInfo } from "./detect.js";
import {
  pickTarget,
  extractConversationIdFromUrl,
  buildConversationUrl,
  withTimeout,
  openConversationFromSidebar,
  openConversationFromSidebarWithRetry,
  waitForLocationChange,
  readConversationTurnIndex,
  buildPromptEchoMatcher,
  recoverPromptEcho,
  alignPromptEchoMarkdown,
  type TargetInfoLite,
} from "./reattachHelpers.js";
import { waitForDeepResearchCompletion } from "./actions/deepResearch.js";
import { CHROME_COOKIE_SYNC_WARNING, shouldSyncBrowserCookies } from "./policies.js";
import type { BrowserRecoveryCapture } from "./recoveryTarget.js";
import { BrowserCancellation, withoutBrowserCancellation } from "./cancellation.js";
import { BrowserAutomationError, BrowserRunCancelledError } from "../oracle/errors.js";
import { isRecoverableChatGptConversationUrl } from "./reattachability.js";
import { pendingPromptFingerprint, readSubmittedPromptTurn } from "./promptFingerprint.js";
import { withRendererWatchdog, type StartRendererWait } from "./rendererWatchdog.js";

const PROMPT_NOT_FOUND =
  "The latest message in this conversation is not the submitted prompt. Find the conversation in Chrome before sending anything again.";

export interface ReattachDeps {
  listTargets?: () => Promise<TargetInfoLite[]>;
  connect?: (options?: unknown) => Promise<ChromeClient>;
  waitForAssistantResponse?: typeof waitForAssistantResponse;
  captureAssistantMarkdown?: typeof captureAssistantMarkdown;
  waitForDeepResearchCompletion?: typeof waitForDeepResearchCompletion;
  waitForConversationHydration?: typeof waitForResumedConversationHydration;
  launchChrome?: typeof launchChrome;
  connectToChrome?: typeof connectToChrome;
  syncCookies?: typeof syncCookies;
  recoverSession?: (
    runtime: BrowserRuntimeMetadata,
    config: BrowserSessionConfig | undefined,
  ) => Promise<ReattachResult>;
  promptPreview?: string;
  /** The whole saved prompt. It identifies the conversation when no link or submission record does. */
  prompt?: string;
  signal?: AbortSignal;
  createTemporaryProfile?: () => Promise<string>;
}

export interface ReattachResult {
  answerText: string;
  answerMarkdown: string;
  captureTarget?: BrowserRecoveryCapture;
}

export async function resumeBrowserSession(
  runtime: BrowserRuntimeMetadata,
  config: BrowserSessionConfig | undefined,
  logger: BrowserLogger,
  deps: ReattachDeps = {},
): Promise<ReattachResult> {
  const cancellation = new BrowserCancellation(deps.signal, logger);
  try {
    return await cancellation.run(() =>
      resumeBrowserSessionInternal(runtime, config, logger, deps, cancellation),
    );
  } finally {
    cancellation.dispose();
  }
}

async function resumeBrowserSessionInternal(
  runtime: BrowserRuntimeMetadata,
  config: BrowserSessionConfig | undefined,
  logger: BrowserLogger,
  deps: ReattachDeps,
  cancellation: BrowserCancellation,
): Promise<ReattachResult> {
  // Decide this before any path opens a conversation from the sidebar.
  if (!hasSavedIdentity(runtime, config) && !deps.prompt?.trim()) {
    throw new BrowserAutomationError(
      "This session has no saved conversation link or prompt, so Oracle cannot tell which ChatGPT conversation it belongs to. Find it in Chrome before sending anything again. To read it with Oracle, pass its URL to --harvest --browser-tab.",
      { stage: "resume-conversation", code: "recovery-turn-mismatch" },
    );
  }
  const recoverSession = () => {
    const recover = deps.recoverSession;
    return recover
      ? cancellation.call(() => recover(runtime, config))
      : resumeBrowserSessionViaNewChrome(runtime, config, logger, deps, cancellation);
  };
  let closeAttachedConnection: (() => Promise<void>) | null = null;
  let reopenFrozenTab: (() => Promise<ReattachResult>) | undefined;
  const closeAttached = async (): Promise<void> => {
    const close = closeAttachedConnection;
    closeAttachedConnection = null;
    await close?.().catch(() => undefined);
  };

  if (!runtime.chromePort && !runtime.chromeBrowserWSEndpoint) {
    logger("No running Chrome detected; reopening browser to locate the session.");
    return recoverSession();
  }

  try {
    const liveRuntime = (await refreshAttachRuntime(runtime).catch(() => runtime)) ?? runtime;
    const host = liveRuntime.chromeHost ?? "127.0.0.1";
    const port =
      liveRuntime.chromePort ?? inferPortFromBrowserWSEndpoint(liveRuntime.chromeBrowserWSEndpoint);
    const browserWSEndpoint = liveRuntime.chromeBrowserWSEndpoint ?? undefined;
    const approvalWaitMs = resolveBrowserApprovalWait(config?.approvalWaitMs);
    const listTargets =
      deps.listTargets ??
      (async () =>
        (await listRemoteChromeTargets({
          host,
          port: port ?? 9222,
          browserWSEndpoint,
          approvalWaitMs,
          logger,
          signal: deps.signal,
        })) as TargetInfoLite[]);
    const targetList = await cancellation.call(listTargets);
    const target = pickTarget(targetList, liveRuntime);
    const connection = await cancellation.acquire(
      () =>
        browserWSEndpoint && !deps.connect
          ? connectToRemoteChromeTarget(host, port ?? 9222, logger, {
              browserWSEndpoint,
              targetId: target?.targetId ?? target?.id,
              closeTargetOnDispose: false,
              approvalWaitMs,
              ...(resolveBrowserNoFocus(config) ? { background: true } : {}),
            })
          : (async () => {
              const client = (await (
                deps.connect ?? ((options?: unknown) => CDP(options as CDP.Options))
              )(
                browserWSEndpoint
                  ? {
                      target: browserWSEndpoint,
                      local: true,
                      targetId: target?.targetId ?? target?.id,
                    }
                  : {
                      host,
                      port,
                      target: target?.targetId ?? target?.id,
                    },
              )) as unknown as ChromeClient;
              return { client, close: () => client.close() };
            })(),
      (lateConnection) => lateConnection.close(),
    );
    closeAttachedConnection = () => connection.close();

    const timeoutMs = config?.timeoutMs ?? 120_000;
    const expectedUrl = buildConversationUrl(runtime, resolveBrowserConfig(config ?? {}).url);
    // Target discovery can see the committed URL before the frozen page answers location.href.
    const discoveredUrl =
      !expectedUrl &&
      (runtime.pendingSubmission ||
        runtime.submittedPromptHash ||
        (runtime.promptSubmitted && deps.prompt?.trim())) &&
      runtime.chromeTargetId &&
      runtime.chromeTargetId === (target?.targetId ?? target?.id)
        ? target?.url
        : undefined;
    const recoveryUrl = expectedUrl ?? discoveredUrl;
    // A second Chrome cannot take ownership of a running manual-login profile.
    if (
      (port || browserWSEndpoint) &&
      recoveryUrl &&
      isRecoverableChatGptConversationUrl(recoveryUrl) &&
      isRecoverableChatGptConversationUrl(target?.url) &&
      extractConversationIdFromUrl(recoveryUrl) ===
        extractConversationIdFromUrl(target?.url ?? "") &&
      (!runtime.conversationId ||
        runtime.conversationId === extractConversationIdFromUrl(recoveryUrl))
    ) {
      reopenFrozenTab = async () => {
        logger("The saved tab stopped responding. Reading the same conversation in a fresh tab.");
        const fresh = await cancellation.acquire(
          () =>
            connectToRemoteChrome(host, port ?? 9222, logger, recoveryUrl, browserWSEndpoint, {
              approvalWaitMs,
              fallbackToDefault: false,
              background: resolveBrowserNoFocus(config),
            }),
          (late) => late.close(),
        );
        try {
          return await withRendererWatchdog(fresh.client, timeoutMs, (client, startWait) =>
            captureResumedAnswer({
              client,
              logger,
              deps,
              startWait,
              timeoutMs,
              expectedUrl: recoveryUrl,
              identified: hasSavedIdentity(runtime, config),
              requirePromptMatch:
                !runtime.submittedPromptHash &&
                !runtime.pendingSubmission &&
                Boolean(deps.promptPreview?.trim()),
              pendingSubmission: runtime.pendingSubmission,
              expectedPromptHash: runtime.submittedPromptHash,
              researchMode: config?.researchMode,
              hydrationTimeoutMs: timeoutMs,
            }),
          );
        } finally {
          await fresh.close().catch(() => undefined);
        }
      };
    }
    const result = await withRendererWatchdog(
      connection.client,
      45_000,
      async (client, startWait) => {
        const { Runtime, DOM, Page } = client;
        const captureIdentity = async (): Promise<BrowserRecoveryCapture | undefined> => {
          const targetId = target?.targetId ?? target?.id;
          if (!targetId || !port) return undefined;
          const { result } = await withTimeout(
            Runtime.evaluate({ expression: "location.href", returnByValue: true }),
            2_000,
            "Recovery target identity unavailable",
          );
          return {
            host,
            port,
            targetId,
            browserWSEndpoint,
            conversationId: extractConversationIdFromUrl(
              typeof result?.value === "string" ? result.value : "",
            ),
          };
        };
        const pingTimeoutMs = Math.min(5_000, Math.max(1_500, Math.floor(timeoutMs * 0.05)));
        // Ping first: on a frozen tab the enable calls below never settle.
        await withTimeout(
          Runtime.evaluate({ expression: "1+1", returnByValue: true }),
          pingTimeoutMs,
          "Reattach target did not respond",
        );
        if (Runtime?.enable) {
          await Runtime.enable();
        }
        if (DOM && typeof DOM.enable === "function") {
          await DOM.enable();
        }
        if (Page && typeof Page.enable === "function") {
          await Page.enable();
        }

        const { result } = await Runtime.evaluate({
          expression: "location.href",
          returnByValue: true,
        });
        const href = typeof result?.value === "string" ? result.value : "";
        if (
          !href.includes("/c/") ||
          (runtime.conversationId && extractConversationIdFromUrl(href) !== runtime.conversationId)
        ) {
          await reopenFromSidebar(Runtime, runtime, deps.promptPreview, true);
        }
        const response = await captureResumedAnswer({
          client,
          logger,
          deps,
          startWait,
          timeoutMs,
          expectedUrl,
          identified: hasSavedIdentity(runtime, config),
          pendingSubmission: runtime.pendingSubmission,
          expectedPromptHash: runtime.submittedPromptHash,
          researchMode: config?.researchMode,
          hydrationTimeoutMs: timeoutMs,
        });
        startWait(2_000);
        const captureTarget = await captureIdentity().catch(() => undefined);
        return { ...response, captureTarget };
      },
    );
    await closeAttached();
    return result;
  } catch (error) {
    await closeAttached();
    if (deps.signal?.aborted || error instanceof BrowserRunCancelledError) {
      throw new BrowserRunCancelledError();
    }
    if (
      error instanceof BrowserAutomationError &&
      error.details?.code === "recovery-turn-mismatch"
    ) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (
      reopenFrozenTab &&
      (message === "Reattach target did not respond" ||
        (error instanceof BrowserAutomationError && error.details?.rendererUnresponsive))
    ) {
      return reopenFrozenTab();
    }
    logger(
      `Existing Chrome reattach failed (${message}); reopening browser to locate the session.`,
    );
    return recoverSession();
  }
}

function hasSavedIdentity(
  runtime: BrowserRuntimeMetadata,
  config: BrowserSessionConfig | undefined,
): boolean {
  return Boolean(
    buildConversationUrl(runtime, resolveBrowserConfig(config ?? {}).url) ||
    runtime.submittedPromptHash ||
    runtime.pendingSubmission,
  );
}

async function refreshAttachRuntime(
  runtime: BrowserRuntimeMetadata,
): Promise<BrowserRuntimeMetadata | null> {
  if (!runtime.chromeProfileRoot) {
    return runtime;
  }
  const host = runtime.chromeHost ?? "127.0.0.1";
  const activePort = await readDevToolsActivePortInfo(runtime.chromeProfileRoot, {
    host,
  });
  if (!activePort) {
    return runtime;
  }
  return {
    ...runtime,
    chromeHost: host,
    chromePort: activePort.port,
    chromeBrowserWSEndpoint: activePort.browserWSEndpoint,
  };
}

function inferPortFromBrowserWSEndpoint(browserWSEndpoint?: string): number | undefined {
  if (!browserWSEndpoint) {
    return undefined;
  }
  try {
    const parsed = new URL(browserWSEndpoint);
    const port = Number.parseInt(parsed.port, 10);
    if (Number.isFinite(port) && port > 0) {
      return port;
    }
  } catch {
    // ignore malformed ws endpoints and fall back to caller defaults
  }
  return undefined;
}
async function resumeBrowserSessionViaNewChrome(
  runtime: BrowserRuntimeMetadata,
  config: BrowserSessionConfig | undefined,
  logger: BrowserLogger,
  deps: ReattachDeps,
  cancellation: BrowserCancellation,
): Promise<ReattachResult> {
  const resolved = resolveBrowserConfig(config ?? {});
  const manualLogin = Boolean(resolved.manualLogin);
  const userDataDir = manualLogin
    ? (resolved.manualLoginProfileDir ?? path.join(os.homedir(), ".oracle", "browser-profile"))
    : await (
        deps.createTemporaryProfile ?? (() => mkdtemp(path.join(os.tmpdir(), "oracle-reattach-")))
      )();
  if (manualLogin) {
    await mkdir(userDataDir, { recursive: true });
  }
  const cleanupProfile = async () => {
    if (manualLogin) {
      await cleanupStaleProfileState(userDataDir, logger, { lockRemovalMode: "never" }).catch(
        () => undefined,
      );
    } else {
      await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  };
  if (deps.signal?.aborted) {
    if (!manualLogin) await cleanupProfile();
    cancellation.check();
  }
  const launch = deps.launchChrome ?? launchChrome;
  const connectToLaunchedChrome = deps.connectToChrome ?? connectToChrome;
  const chrome = await cancellation.acquire(
    // This path attaches to Chrome's default page, so it needs the startup window that
    // no-focus mode would otherwise skip.
    () => launch({ ...resolved, noFocus: false }, userDataDir, logger),
    async (lateChrome) => {
      if (!resolved.keepBrowser) {
        try {
          await lateChrome.kill();
        } catch {
          // best-effort cleanup for a browser that finished launching after cancellation
        }
        await cleanupProfile();
      }
    },
  );
  const chromeHost =
    chrome && typeof chrome === "object" && "host" in chrome && typeof chrome.host === "string"
      ? chrome.host
      : "127.0.0.1";
  let rawClient: Awaited<ReturnType<typeof connectToLaunchedChrome>>;
  try {
    rawClient = await cancellation.acquire(
      () => connectToLaunchedChrome(chrome.port, logger, chromeHost),
      (lateClient) => lateClient.close(),
    );
  } catch (error) {
    if (!resolved.keepBrowser) {
      try {
        await withoutBrowserCancellation(() => chrome.kill());
      } catch {
        // best-effort cleanup after a failed or cancelled CDP connection
      }
      await cleanupProfile();
    }
    throw error;
  }
  const cleanup = async () => {
    if (rawClient && typeof rawClient.close === "function") {
      try {
        await rawClient.close();
      } catch {
        // ignore
      }
    }
    if (!resolved.keepBrowser) {
      try {
        await chrome.kill();
      } catch {
        // ignore
      }
      await cleanupProfile();
    }
  };
  try {
    const setupMs = 120_000 + 2 * resolved.inputTimeoutMs + (resolved.cookieSyncWaitMs ?? 0);
    return await withRendererWatchdog(rawClient, setupMs, async (client, startWait) => {
      const { Network, Page, Runtime, DOM, Target } = client;
      if (Runtime?.enable) {
        await Runtime.enable();
      }
      if (DOM && typeof DOM.enable === "function") {
        await DOM.enable();
      }
      if (!resolved.headless && resolved.hideWindow) {
        await positionChromeWindowOffscreen(client, userDataDir, logger);
      } else if (!resolved.headless) {
        await positionChromeWindowOnscreen(client, userDataDir, logger);
      }
      let appliedCookies = 0;
      if (shouldSyncBrowserCookies(resolved, { manualLogin })) {
        if (!resolved.inlineCookies) {
          logger(CHROME_COOKIE_SYNC_WARNING);
        }
        const sync = deps.syncCookies ?? syncCookies;
        appliedCookies = await sync(Network, resolved.url, resolved.chromeProfile, logger, {
          allowErrors: resolved.allowCookieErrors,
          filterNames: resolved.cookieNames ?? undefined,
          inlineCookies: resolved.inlineCookies ?? undefined,
          cookiePath: resolved.chromeCookiePath ?? undefined,
          waitMs: resolved.cookieSyncWaitMs ?? 0,
        });
      }

      await clearStaleChatGptConversationCookies(Network, Target, logger, {
        preserveConversationIds: [
          runtime.conversationId,
          extractConversationIdFromUrl(runtime.tabUrl ?? ""),
          extractConversationIdFromUrl(resolved.url),
        ],
      });

      await navigateToChatGPT(Page, Runtime, CHATGPT_URL, logger);
      await ensureNotBlocked(Runtime, resolved.headless, logger);
      await ensureLoggedIn(Runtime, logger, { appliedCookies });
      if (resolved.url !== CHATGPT_URL) {
        await navigateToChatGPT(Page, Runtime, resolved.url, logger);
        await ensureNotBlocked(Runtime, resolved.headless, logger);
      }
      await ensurePromptReady(Runtime, resolved.inputTimeoutMs, logger);

      const conversationUrl = buildConversationUrl(runtime, resolved.url);
      if (conversationUrl) {
        logger(`Reopening conversation at ${conversationUrl}`);
        await navigateToChatGPT(Page, Runtime, conversationUrl, logger);
        await ensureNotBlocked(Runtime, resolved.headless, logger);
        await ensurePromptReady(Runtime, resolved.inputTimeoutMs, logger);
      } else {
        const preferProjects =
          resolved.url !== CHATGPT_URL ||
          Boolean(
            runtime.tabUrl &&
            (runtime.tabUrl.includes("/g/") || runtime.tabUrl.includes("/project")),
          );
        await reopenFromSidebar(Runtime, runtime, deps.promptPreview, preferProjects);
      }

      return await captureResumedAnswer({
        client,
        logger,
        deps,
        startWait,
        expectedUrl: conversationUrl,
        identified: hasSavedIdentity(runtime, config),
        pendingSubmission: runtime.pendingSubmission,
        expectedPromptHash: runtime.submittedPromptHash,
        researchMode: resolved.researchMode,
        timeoutMs: resolved.timeoutMs ?? 120_000,
        hydrationTimeoutMs: resolved.inputTimeoutMs,
      });
    });
  } finally {
    await withoutBrowserCancellation(cleanup);
  }
}

async function reopenFromSidebar(
  runtime: ChromeClient["Runtime"],
  metadata: BrowserRuntimeMetadata,
  promptPreview: string | undefined,
  preferProjects: boolean,
): Promise<void> {
  const opened = await openConversationFromSidebarWithRetry(
    runtime,
    {
      conversationId:
        metadata.conversationId ?? extractConversationIdFromUrl(metadata.tabUrl ?? ""),
      preferProjects,
      promptPreview,
    },
    15_000,
  );
  if (!opened) throw new Error("Unable to locate prior ChatGPT conversation in sidebar.");
  await waitForLocationChange(runtime, 15_000);
}

async function captureResumedAnswer({
  client,
  logger,
  deps,
  startWait,
  expectedUrl,
  researchMode,
  timeoutMs,
  hydrationTimeoutMs,
  identified,
  requirePromptMatch,
  expectedPromptHash,
  pendingSubmission,
}: {
  client: ChromeClient;
  logger: BrowserLogger;
  deps: ReattachDeps;
  startWait: StartRendererWait;
  expectedUrl: string | null;
  researchMode: BrowserSessionConfig["researchMode"];
  timeoutMs: number;
  hydrationTimeoutMs: number;
  /** False when only the saved prompt can tell whether this is the submitted conversation. */
  identified: boolean;
  requirePromptMatch?: boolean;
  expectedPromptHash?: string | null;
  pendingSubmission?: BrowserRuntimeMetadata["pendingSubmission"];
}): Promise<ReattachResult> {
  const { Runtime, Page } = client;
  const waitForHydration = deps.waitForConversationHydration ?? waitForResumedConversationHydration;
  startWait(hydrationTimeoutMs);
  await waitForHydration(Runtime, hydrationTimeoutMs, logger, {
    requirePriorTurns: true,
    requirePromptReady: false,
    expectedConversationUrl: expectedUrl ?? undefined,
  });
  startWait(timeoutMs);
  const verifyTurn = async () => {
    const turn = await readSubmittedPromptTurn(
      Runtime,
      [],
      Math.min(timeoutMs, 5_000),
      Boolean(pendingSubmission) || !identified,
    );
    if (turn?.index === undefined) {
      throw new Error("Could not read the latest ChatGPT turn during recovery.");
    }
    // Compare the whole prompt: another chat can contain it or share its beginning.
    if (!identified && turn.promptHash !== pendingPromptFingerprint(deps.prompt ?? "")) {
      throw new Error(PROMPT_NOT_FOUND);
    }
    if (
      (expectedPromptHash && turn.fingerprint !== expectedPromptHash) ||
      (pendingSubmission &&
        (turn.promptHash !== pendingSubmission.promptHash ||
          (pendingSubmission.previousUserId
            ? turn.previousUserId !== pendingSubmission.previousUserId
            : turn.index !== pendingSubmission.minTurnIndex)))
    ) {
      // The capture API reads the latest reply. A different browser cannot fix a turn mismatch.
      throw new BrowserAutomationError(
        "The latest user message does not match the submitted prompt. Check the saved conversation in Chrome before sending anything again.",
        { stage: "resume-conversation", code: "recovery-turn-mismatch" },
      );
    }
    return turn.index;
  };
  const verifyAfterCapture = async () => {
    if (identified && !expectedPromptHash && !pendingSubmission) return;
    startWait(15_000);
    await verifyTurn();
  };
  let minTurnIndex: number | null;
  if (!identified || expectedPromptHash || pendingSubmission) {
    minTurnIndex = await verifyTurn();
  } else {
    minTurnIndex = deps.promptPreview
      ? await readPromptPreviewTurnIndex(Runtime, deps.promptPreview, requirePromptMatch)
      : await readConversationTurnIndex(Runtime, logger);
  }
  if (requirePromptMatch && minTurnIndex === null) {
    throw new Error(PROMPT_NOT_FOUND);
  }

  startWait(timeoutMs);
  if (researchMode === "deep") {
    const waitForResearch = deps.waitForDeepResearchCompletion ?? waitForDeepResearchCompletion;
    const { text } = await waitForResearch(
      Runtime,
      logger,
      timeoutMs,
      minTurnIndex ?? undefined,
      Page,
      client,
      {
        requireScopedTargetOwner: true,
      },
    );
    await verifyAfterCapture();
    return { answerText: text, answerMarkdown: text };
  }

  const promptEcho = buildPromptEchoMatcher(deps.promptPreview);
  const waitForResponse = deps.waitForAssistantResponse ?? waitForAssistantResponse;
  const answer = await waitForResponse(Runtime, timeoutMs, logger, minTurnIndex ?? undefined);
  startWait(15_000);
  const recovered = await recoverPromptEcho(
    Runtime,
    answer,
    promptEcho,
    logger,
    minTurnIndex,
    timeoutMs,
  );
  const captureMarkdown = deps.captureAssistantMarkdown ?? captureAssistantMarkdown;
  startWait(15_000);
  const markdown = await captureMarkdown(Runtime, recovered.meta, logger);
  await verifyAfterCapture();
  return alignPromptEchoMarkdown(recovered.text, markdown ?? recovered.text, promptEcho, logger);
}

async function readPromptPreviewTurnIndex(
  Runtime: ChromeClient["Runtime"],
  promptPreview?: string | null,
  requireLatest = false,
): Promise<number | null> {
  const preview = promptPreview?.trim();
  if (!preview) {
    return null;
  }
  const { result } = await Runtime.evaluate({
    expression: `(() => {
      const needle = ${JSON.stringify(preview.toLowerCase().replace(/\s+/g, " ").slice(0, 120))};
      if (!needle) return null;
      const normalize = (value) => String(value || '').toLowerCase().replace(/\\s+/g, ' ').trim();
      const turns = ${buildConversationTurnListExpression()};
      let matched = null;
      for (const [index, node] of turns.entries()) {
        const attr = (node.getAttribute('data-message-author-role') || (node.getAttribute?.('data-content-search-unit-key') || node.getAttribute?.('data-chatgpt-search-unit-key'))?.split(':').at(-1) || node.getAttribute('data-turn') || node.dataset?.turn || '').toLowerCase();
        const isUser = attr === 'user' || Boolean(node.querySelector(':is([data-message-author-role="user"], [data-content-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":user"])'));
        if (!isUser) continue;
        if (${requireLatest}) matched = null;
        const text = normalize(node.innerText || node.textContent || '');
        if (text.length > 0 && (text.includes(needle) || (!${requireLatest} && needle.includes(text.slice(0, needle.length))))) {
          matched = index;
        }
      }
      return matched;
    })()`,
    returnByValue: true,
  });
  return typeof result?.value === "number" ? result.value : null;
}

export const __test__ = {
  pickTarget,
  extractConversationIdFromUrl,
  buildConversationUrl,
  openConversationFromSidebar,
  readPromptPreviewTurnIndex,
};
