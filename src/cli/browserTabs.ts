import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import chalk from "chalk";
import { sessionStore } from "../sessionStore.js";
import type { SessionMetadata } from "../sessionStore.js";
import { resolveBrowserConfig } from "../browser/config.js";
import { formatWebSocketHost, readDevToolsActivePortInfo } from "../browser/detect.js";
import { browserPromptFingerprint } from "../browser/promptFingerprint.js";
import {
  collectChatGptTabs,
  DEFAULT_REMOTE_CHROME_HOST,
  DEFAULT_REMOTE_CHROME_PORT,
  formatBrowserTabState,
  harvestChatGptTab,
  resolveChatGptTab,
  sessionMatchesTab,
  type ChatGptTabSummary,
  type LiveChromeEndpoint,
} from "../browser/liveTabs.js";
import {
  isRecoveredConversationHarvestReady,
  recoverConversationTab,
} from "../browser/recoverConversation.js";
import { resolveOutputPath } from "./writeOutputPath.js";
import { persistBrowserHarvest } from "./harvestIntegrity.js";
import { completeOwnedBrowserHarvest } from "./recoveredBrowserHarvest.js";
import type { BrowserHarvestIntegrity } from "../sessionManager.js";
import { isStableConversationUrl, PENDING_CHAT_PATH } from "../browser/conversationUrl.js";

const LIVE_POLL_MS = 2000;
const DEFAULT_STALL_THRESHOLD_MS = 60_000;
const HARVEST_FRESHNESS_POLL_MS = 250;

function isRecoverableMissingTabError(message: string): boolean {
  return (
    message.includes("No ChatGPT tab matched") ||
    message.includes("No live ChatGPT tabs found") ||
    message.includes("ECONNREFUSED") ||
    message.includes("Could not connect")
  );
}

function showsSubmittedTurn(tab: ChatGptTabSummary, fingerprint: string | undefined): boolean {
  return (
    fingerprint === undefined ||
    (typeof tab.lastUserMessageId === "string" &&
      tab.lastUserMessageId.trim().length > 0 &&
      // ChatGPT can append transient status text outside the user's content after submission.
      // Keep legacy full-container hashes valid and require an exact match for either form.
      [tab.lastUserTextRaw ?? tab.lastUserText, tab.lastUserContentText].some(
        (text) =>
          typeof text === "string" &&
          browserPromptFingerprint(text, tab.lastUserMessageId!) === fingerprint,
      ))
  );
}

function harvestMatchesSessionPrompt(
  harvested: ChatGptTabSummary,
  fingerprint: string | undefined,
): boolean {
  const answer = harvested.lastAssistantMarkdown ?? harvested.lastAssistantText;
  if (harvested.assistantFollowsLatestUser !== true || !answer?.trim()) return false;
  return showsSubmittedTurn(harvested, fingerprint);
}

function requireSubmittedPromptHash(meta: SessionMetadata): string | undefined {
  const fingerprint = meta.browser?.runtime?.submittedPromptHash;
  if (fingerprint === null) {
    throw new Error(
      "This browser session has no confirmed submitted user turn; retry after submission or use --browser-tab to inspect a specific tab.",
    );
  }
  return fingerprint;
}

async function harvestSessionPrompt(
  meta: SessionMetadata,
  options: Parameters<typeof harvestChatGptTab>[0],
  requireSessionPrompt = true,
): Promise<ChatGptTabSummary> {
  const fingerprint = requireSessionPrompt ? requireSubmittedPromptHash(meta) : undefined;
  if (requireSessionPrompt && fingerprint === undefined) {
    console.warn(
      "Legacy browser session: submitted-turn identity is unavailable; verifying only latest user/assistant pairing.",
    );
  }
  const freshnessTimeoutMs = resolveBrowserConfig(meta.browser?.config).inputTimeoutMs;
  const deadline = Date.now() + freshnessTimeoutMs;
  let harvested = await harvestChatGptTab(options);
  while (!harvestMatchesSessionPrompt(harvested, fingerprint) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, HARVEST_FRESHNESS_POLL_MS));
    harvested = await harvestChatGptTab(options);
  }
  if (!harvestMatchesSessionPrompt(harvested, fingerprint)) {
    throw new Error(
      `Latest ChatGPT turn did not contain an assistant answer paired with this session prompt after ${Math.ceil(freshnessTimeoutMs / 1000)}s; refusing to harvest stale output.`,
    );
  }
  return harvested;
}

export interface BrowserHarvestOptions {
  writeOutputPath?: string;
  browserTabRef?: string;
  stallWindowMs?: number;
  quietOutput?: boolean;
  /**
   * When the live tab cannot be found, relaunch Chrome with the session's
   * persistent profile and navigate to the saved tab URL, then retry harvest.
   * Default: true.
   */
  recoverIfMissing?: boolean;
  /**
   * After a successful recovery harvest, close the relaunched Chrome.
   * Defaults to the saved keepBrowser setting; borrowed Chrome is never closed.
   */
  closeAfterRecover?: boolean;
}

export interface BrowserLiveTailOptions {
  writeOutputPath?: string;
  browserTabRef?: string;
  stallThresholdMs?: number;
  /**
   * When no live tab matches the session's stored target, relaunch Chrome with
   * the persistent profile and navigate to the saved tab URL before tailing.
   * Default: true.
   */
  recoverIfMissing?: boolean;
  /**
   * After completion, close the relaunched Chrome.
   * Defaults to the saved keepBrowser setting; borrowed Chrome is never closed.
   */
  closeAfterRecover?: boolean;
}

async function sessionBrowserEndpoint(
  meta: SessionMetadata | null | undefined,
): Promise<(LiveChromeEndpoint & { host: string; port: number }) | null> {
  const runtime = meta?.browser?.runtime ?? {};
  const remote: { host?: string; port?: number } = meta?.browser?.config?.remoteChrome ?? {};
  const host = runtime.chromeHost ?? remote.host;
  const port = runtime.chromePort ?? remote.port;
  if (!host || !port) {
    return null;
  }
  let browserWSEndpoint = runtime.chromeBrowserWSEndpoint;
  let livePort = port;
  if (browserWSEndpoint) {
    const active = runtime.chromeProfileRoot
      ? await readDevToolsActivePortInfo(runtime.chromeProfileRoot, { host }).catch(() => null)
      : null;
    if (active) {
      browserWSEndpoint = active.browserWSEndpoint;
      livePort = active.port;
    } else {
      // A restarted Chrome can keep its port while changing its browser socket ID.
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 1000);
      try {
        const response = await fetch(`http://${formatWebSocketHost(host)}:${port}/json/version`, {
          signal: controller.signal,
        });
        if (response.ok) {
          const version = (await response.json()) as { webSocketDebuggerUrl?: string };
          const advertised = new URL(version.webSocketDebuggerUrl ?? "");
          if (advertised.pathname.startsWith("/devtools/browser/")) {
            const refreshed = new URL(browserWSEndpoint);
            refreshed.pathname = advertised.pathname;
            browserWSEndpoint = refreshed.toString();
          }
        }
      } catch {
        // Attach-running Chrome may disable HTTP discovery; keep its saved socket.
      } finally {
        clearTimeout(timeout);
        controller.abort();
      }
    }
  }
  return {
    host,
    port: livePort,
    ...(browserWSEndpoint
      ? {
          browserWSEndpoint,
          approvalWaitMs: resolveBrowserConfig(meta?.browser?.config).approvalWaitMs,
        }
      : {}),
  };
}

async function collectUniqueEndpoints(
  metas: SessionMetadata[],
): Promise<Array<LiveChromeEndpoint & { host: string; port: number }>> {
  const entries = new Map<string, LiveChromeEndpoint & { host: string; port: number }>();
  entries.set(`${DEFAULT_REMOTE_CHROME_HOST}:${DEFAULT_REMOTE_CHROME_PORT}:http`, {
    host: DEFAULT_REMOTE_CHROME_HOST,
    port: DEFAULT_REMOTE_CHROME_PORT,
  });
  for (const endpoint of await Promise.all(metas.map(sessionBrowserEndpoint))) {
    if (!endpoint) {
      continue;
    }
    entries.set(
      `${endpoint.host}:${endpoint.port}:${endpoint.browserWSEndpoint ?? "http"}`,
      endpoint,
    );
  }
  return Array.from(entries.values());
}

function buildSessionIndex(metas: SessionMetadata[]): SessionMetadata[] {
  return metas
    .filter((meta) => meta?.mode === "browser")
    .sort((left, right) =>
      String(right.createdAt ?? "").localeCompare(String(left.createdAt ?? "")),
    );
}

function resolveLinkedSession(
  tab: ChatGptTabSummary,
  metas: SessionMetadata[],
): SessionMetadata | null {
  return buildSessionIndex(metas).find((meta) => sessionMatchesTab(meta, tab)) ?? null;
}

function snippet(text: string, max = 120): string {
  const normalized = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (normalized.length <= max) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function resolveSessionTabRef(meta: SessionMetadata): string {
  const runtime = meta?.browser?.runtime ?? {};
  const harvest = meta?.browser?.harvest ?? {};
  return (
    [harvest.url, runtime.tabUrl].find((url) => url && isStableConversationUrl(url)) ??
    harvest.conversationId ??
    runtime.conversationId ??
    harvest.url ??
    runtime.tabUrl ??
    harvest.targetId ??
    runtime.chromeTargetId ??
    "current"
  );
}

/**
 * A home or transient URL does not say which chat a tab shows. Sessions that saved nothing better
 * are matched by their submitted turn. Sessions without that evidence (before v0.20.1) keep the URL.
 */
function lacksConversationIdentity(meta: SessionMetadata): boolean {
  const { runtime, harvest } = meta?.browser ?? {};
  return (
    runtime?.submittedPromptHash !== undefined &&
    !harvest?.conversationId &&
    !runtime.conversationId &&
    ![harvest?.url, runtime.tabUrl].some((url) => url && isStableConversationUrl(url))
  );
}

async function resolveTabBySubmittedTurn(
  meta: SessionMetadata,
  endpoint: LiveChromeEndpoint,
): Promise<string> {
  const { runtime, harvest } = meta.browser ?? {};
  const fingerprint = requireSubmittedPromptHash(meta);
  const urls = [harvest?.url, runtime?.tabUrl];
  const refs = new Set([harvest?.targetId, runtime?.chromeTargetId, ...urls]);
  let fallback: string | undefined;
  let missing: unknown;
  for (const ref of refs) {
    if (!ref) continue;
    let tab: ChatGptTabSummary;
    try {
      tab = await resolveChatGptTab({ ...endpoint, ref });
    } catch (error) {
      if (!isRecoverableMissingTabError(error instanceof Error ? error.message : String(error))) {
        throw error;
      }
      missing ??= error;
      continue;
    }
    if (showsSubmittedTurn(tab, fingerprint)) return tab.targetId;
    // The page may still be loading. A home URL alone is no reason to wait for that tab.
    if (!urls.includes(ref) || PENDING_CHAT_PATH.test(ref)) fallback ??= tab.targetId;
  }
  if (fallback) return fallback;
  throw missing ?? new Error("No ChatGPT tab matched the submitted turn of this session.");
}

export function resolveSessionTabRefForTest(meta: SessionMetadata): string {
  return resolveSessionTabRef(meta);
}

function printHarvestSummary(
  sessionId: string,
  harvested: ChatGptTabSummary,
  integrity: BrowserHarvestIntegrity,
): void {
  console.log(chalk.bold(`Session: ${sessionId}`));
  console.log(`Target: ${harvested.targetId}`);
  console.log(`State: ${formatBrowserTabState(harvested)}`);
  console.log(`Model: ${harvested.currentModelLabel || "(unknown)"}`);
  console.log(`URL: ${harvested.url}`);
  console.log(`Assistant turns: ${harvested.assistantCount}`);
  console.log(
    `Capture identity: ${integrity.status}${integrity.explicitTarget ? " (explicit target)" : ""}`,
  );
  if (integrity.status === "mismatch") {
    console.log(
      chalk.yellow(
        "Explicit harvest target differs from the saved capture; original artifacts are unchanged.",
      ),
    );
  }
  console.log(
    `Signals: stop=${harvested.stopExists ? "yes" : "no"} send=${harvested.sendExists ? "yes" : "no"}`,
  );
  if (harvested.lastUserSnippet) {
    console.log(`Last user: ${harvested.lastUserSnippet}`);
  }
  console.log(chalk.dim("---"));
}

async function maybeWriteHarvestOutput(
  pathInput: string | undefined,
  cwd: string,
  content: string,
): Promise<void> {
  const resolved = resolveOutputPath(pathInput, cwd);
  if (!resolved) {
    return;
  }
  const payload = content ?? "";
  if (resolved === "-" || resolved === "/dev/stdout") {
    process.stdout.write(`${payload}${payload.endsWith("\n") ? "" : "\n"}`);
    return;
  }
  await fs.writeFile(resolved, payload, "utf8");
  console.log(chalk.dim(`Wrote harvested assistant output to ${resolved}`));
}

export async function showBrowserTabsStatus(): Promise<void> {
  const metas = await sessionStore.listSessions().catch(() => [] as SessionMetadata[]);
  const endpoints = await collectUniqueEndpoints(metas);
  let printedAny = false;
  for (const endpoint of endpoints) {
    let tabs: ChatGptTabSummary[];
    try {
      tabs = await collectChatGptTabs(endpoint);
    } catch {
      continue;
    }
    if (tabs.length === 0) {
      continue;
    }
    printedAny = true;
    console.log(chalk.bold(`Browser Tabs ${endpoint.host}:${endpoint.port}`));
    for (const tab of tabs) {
      const linkedSession = resolveLinkedSession(
        { ...tab, host: endpoint.host, port: endpoint.port },
        metas,
      );
      console.log(
        `- ${tab.targetId} ${formatBrowserTabState(tab)} model=${tab.currentModelLabel || "(unknown)"} turns=${tab.assistantCount} stop=${tab.stopExists ? "yes" : "no"} send=${tab.sendExists ? "yes" : "no"}`,
      );
      console.log(`  title=${tab.title || "(untitled)"}`);
      console.log(`  url=${tab.url}`);
      if (linkedSession) {
        console.log(`  session=${linkedSession.id}`);
      }
      if (tab.lastAssistantSnippet) {
        console.log(`  last=${snippet(tab.lastAssistantSnippet)}`);
      }
    }
  }
  if (!printedAny) {
    console.log("No live ChatGPT tabs found on known Chrome DevTools endpoints.");
  }
}

export async function harvestSessionBrowserOutput(
  sessionId: string,
  options: BrowserHarvestOptions = {},
): Promise<ChatGptTabSummary> {
  const meta = await sessionStore.readSession(sessionId);
  if (!meta) {
    throw new Error(`No session found with ID ${sessionId}.`);
  }
  const recordedEndpoint = await sessionBrowserEndpoint(meta);
  const initialEndpoint = recordedEndpoint ?? {
    host: DEFAULT_REMOTE_CHROME_HOST,
    port: DEFAULT_REMOTE_CHROME_PORT,
  };
  const matchSubmittedTurn = !options.browserTabRef && lacksConversationIdentity(meta);
  const recoverIfMissing = options.recoverIfMissing !== false && !options.browserTabRef;

  let releaseRecoveredChrome: ((close?: boolean) => Promise<void>) | null = null;
  try {
    let harvested: ChatGptTabSummary;
    try {
      harvested = await harvestSessionPrompt(
        meta,
        {
          ...initialEndpoint,
          ref: matchSubmittedTurn
            ? await resolveTabBySubmittedTurn(meta, initialEndpoint)
            : (options.browserTabRef ?? resolveSessionTabRef(meta)),
          stallWindowMs: options.stallWindowMs,
        },
        !options.browserTabRef,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isRecoverableMissingTabError(message) || !recoverIfMissing) {
        throw error;
      }
      console.log(
        chalk.yellow(
          `No live ChatGPT tab matched session "${sessionId}". Attempting recovery by reopening the saved conversation URL.`,
        ),
      );
      const recovered = await recoverConversationTab(meta, (line) => console.log(line), {
        existingEndpoint: recordedEndpoint ?? undefined,
      });
      releaseRecoveredChrome = recovered.release;
      harvested = await harvestSessionPrompt(meta, {
        host: recovered.host,
        port: recovered.port,
        browserWSEndpoint: recovered.browserWSEndpoint,
        approvalWaitMs: recovered.approvalWaitMs,
        ref: recovered.ref,
        stallWindowMs: options.stallWindowMs,
      });
    }

    const integrity = await persistBrowserHarvest(
      sessionId,
      harvested,
      Boolean(options.browserTabRef),
    );
    printHarvestSummary(sessionId, harvested, integrity);
    const output = harvested.lastAssistantMarkdown ?? harvested.lastAssistantText ?? "";
    if (options.writeOutputPath) {
      await maybeWriteHarvestOutput(options.writeOutputPath, meta.cwd ?? process.cwd(), output);
    }
    if (!options.quietOutput && output) {
      process.stdout.write(`${output}${output.endsWith("\n") ? "" : "\n"}`);
    }
    await completeOwnedBrowserHarvest(sessionId, harvested, integrity, (line) => console.log(line));
    return harvested;
  } finally {
    await releaseRecoveredChrome?.(options.closeAfterRecover).catch(() => undefined);
  }
}

export async function liveTailSessionBrowserOutput(
  sessionId: string,
  options: BrowserLiveTailOptions = {},
): Promise<ChatGptTabSummary> {
  const meta = await sessionStore.readSession(sessionId);
  if (!meta) {
    throw new Error(`No session found with ID ${sessionId}.`);
  }
  const recordedEndpoint = await sessionBrowserEndpoint(meta);
  let endpoint = recordedEndpoint ?? {
    host: DEFAULT_REMOTE_CHROME_HOST,
    port: DEFAULT_REMOTE_CHROME_PORT,
  };
  const matchSubmittedTurn = !options.browserTabRef && lacksConversationIdentity(meta);
  let browserTabRef = options.browserTabRef ?? resolveSessionTabRef(meta);
  const recoverIfMissing = options.recoverIfMissing !== false && !options.browserTabRef;
  let releaseRecoveredChrome: ((close?: boolean) => Promise<void>) | null = null;
  const stallThresholdMs = options.stallThresholdMs ?? DEFAULT_STALL_THRESHOLD_MS;
  let lastHash: string | null = null;
  let unchangedSince = Date.now();
  let requireRecoveredContent = false;
  let recoveredContentDeadlineMs = 0;
  const turnTimeoutMs = resolveBrowserConfig(meta.browser?.config).inputTimeoutMs;
  let turnDeadlineMs = Date.now() + turnTimeoutMs;

  try {
    // Probe once to see if the live tab is still alive; recover if not.
    try {
      if (matchSubmittedTurn) browserTabRef = await resolveTabBySubmittedTurn(meta, endpoint);
      await harvestChatGptTab({
        ...endpoint,
        ref: browserTabRef,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isRecoverableMissingTabError(message) || !recoverIfMissing) {
        throw error;
      }
      console.log(
        chalk.yellow(
          `No live ChatGPT tab matched session "${sessionId}". Attempting recovery by reopening the saved conversation URL.`,
        ),
      );
      const recovered = await recoverConversationTab(meta, (line) => console.log(line), {
        existingEndpoint: recordedEndpoint ?? undefined,
        waitForReady: false,
      });
      releaseRecoveredChrome = recovered.release;
      endpoint = {
        host: recovered.host,
        port: recovered.port,
        browserWSEndpoint: recovered.browserWSEndpoint,
        approvalWaitMs: recovered.approvalWaitMs,
      };
      browserTabRef = recovered.ref;
      requireRecoveredContent = true;
      recoveredContentDeadlineMs = Date.now() + stallThresholdMs;
    }

    while (true) {
      let harvested = await harvestChatGptTab({
        ...endpoint,
        ref: browserTabRef,
      });
      if (matchSubmittedTurn) {
        const fingerprint = requireSubmittedPromptHash(meta);
        if (harvestMatchesSessionPrompt(harvested, fingerprint)) {
          turnDeadlineMs = Date.now() + turnTimeoutMs;
        } else if (harvested.stopExists && showsSubmittedTurn(harvested, fingerprint)) {
          // Still generating: whatever answer the page shows belongs to an earlier turn.
          turnDeadlineMs = Date.now() + turnTimeoutMs;
          harvested = {
            ...harvested,
            lastAssistantText: "",
            lastAssistantSnippet: "",
            lastAssistantMarkdown: null,
          };
        } else if (Date.now() < turnDeadlineMs) {
          await new Promise((resolve) => setTimeout(resolve, LIVE_POLL_MS));
          continue;
        } else {
          throw new Error(
            `The recorded ChatGPT tab did not show this session's prompt with an answer for ${Math.ceil(turnTimeoutMs / 1000)}s; refusing to tail another conversation. Use --browser-tab to inspect a specific tab.`,
          );
        }
      }
      const fullText = harvested.lastAssistantMarkdown ?? harvested.lastAssistantText ?? "";
      if (requireRecoveredContent && !isRecoveredConversationHarvestReady(harvested)) {
        if (Date.now() < recoveredContentDeadlineMs) {
          await new Promise((resolve) => setTimeout(resolve, LIVE_POLL_MS));
          continue;
        }
        throw new Error("Recovered ChatGPT conversation did not become ready in time.");
      }
      requireRecoveredContent = false;
      const hash = createHash("sha1").update(fullText).digest("hex");
      if (hash !== lastHash) {
        lastHash = hash;
        unchangedSince = Date.now();
        const statusLine =
          `[${new Date().toISOString()}] state=${harvested.state} stop=${harvested.stopExists ? "yes" : "no"} ` +
          `send=${harvested.sendExists ? "yes" : "no"} model=${harvested.currentModelLabel || "(unknown)"} ` +
          `snippet=${snippet(harvested.lastAssistantSnippet || fullText, 160)}`;
        await persistBrowserHarvest(sessionId, harvested, Boolean(options.browserTabRef));
        console.log(statusLine);
      }

      const derivedState = harvested.stopExists
        ? Date.now() - unchangedSince >= stallThresholdMs
          ? "stalled"
          : "running"
        : harvested.authenticated
          ? "completed"
          : "detached";

      if (
        derivedState === "completed" ||
        derivedState === "stalled" ||
        derivedState === "detached"
      ) {
        const finalHarvest: ChatGptTabSummary = {
          ...harvested,
          state: derivedState,
        };
        const integrity = await persistBrowserHarvest(
          sessionId,
          finalHarvest,
          Boolean(options.browserTabRef),
        );
        printHarvestSummary(sessionId, finalHarvest, integrity);
        const output = finalHarvest.lastAssistantMarkdown ?? finalHarvest.lastAssistantText ?? "";
        if (options.writeOutputPath) {
          await maybeWriteHarvestOutput(options.writeOutputPath, meta.cwd ?? process.cwd(), output);
        }
        if (output) {
          process.stdout.write(`${output}${output.endsWith("\n") ? "" : "\n"}`);
        }
        await completeOwnedBrowserHarvest(sessionId, finalHarvest, integrity, (line) =>
          console.log(line),
        );
        return finalHarvest;
      }

      await new Promise((resolve) => setTimeout(resolve, LIVE_POLL_MS));
    }
  } finally {
    await releaseRecoveredChrome?.(options.closeAfterRecover).catch(() => undefined);
  }
}
