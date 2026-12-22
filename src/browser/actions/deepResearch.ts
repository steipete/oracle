import type { ChromeClient, BrowserLogger, BrowserResearchPlanMetadata } from "../types.js";
import {
  DEEP_RESEARCH_PLUS_BUTTON,
  DEEP_RESEARCH_DROPDOWN_ITEM_TEXT,
  DEEP_RESEARCH_PILL_LABEL,
  DEEP_RESEARCH_POLL_INTERVAL_MS,
  DEEP_RESEARCH_SANDBOX_HOST,
  DEEP_RESEARCH_AUTO_CONFIRM_WAIT_MS,
  DEEP_RESEARCH_DEFAULT_TIMEOUT_MS,
  FINISHED_ACTIONS_SELECTOR,
  STOP_BUTTON_SELECTOR,
} from "../constants.js";
import { buildConversationTurnListExpression } from "../conversationTurns.js";
import { delay } from "../utils.js";
import { isDeepResearchIncompleteText } from "../deepResearchResult.js";
import type { AssistantAnswerSnapshot } from "../assistantResponseRuntime.js";
import { buildClickDispatcher, clickTrustedPoint } from "./domEvents.js";
import {
  captureAssistantMarkdown,
  readAssistantSnapshot,
  throwIfAssistantUiError,
} from "./assistantResponse.js";
import { BrowserAutomationError } from "../../oracle/errors.js";

type ActivateOutcome =
  | { status: "activated" }
  | { status: "already-active" }
  | { status: "plus-button-missing" }
  | { status: "dropdown-item-missing"; available?: string[] }
  | { status: "pill-not-confirmed"; clickPoint?: { x?: number; y?: number } };

export async function activateDeepResearch(
  Runtime: ChromeClient["Runtime"],
  Input: ChromeClient["Input"],
  logger: BrowserLogger,
): Promise<void> {
  const expression = buildActivateDeepResearchExpression();
  const outcome = await Runtime.evaluate({
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  const result = outcome.result?.value as ActivateOutcome | undefined;

  switch (result?.status) {
    case "activated":
      logger("Deep Research mode activated");
      return;
    case "already-active":
      logger("Deep Research mode already active");
      return;
    case "plus-button-missing":
      throw new BrowserAutomationError(
        "Could not find the composer plus button to activate Deep Research.",
        { stage: "deep-research-activate", code: "plus-button-missing" },
      );
    case "dropdown-item-missing": {
      const hint = result.available?.length
        ? ` Available options: ${result.available.join(", ")}`
        : "";
      throw new BrowserAutomationError(
        `"Deep research" option not found in composer dropdown.${hint} ` +
          "This feature may require a ChatGPT Plus or Pro subscription.",
        { stage: "deep-research-activate", code: "dropdown-item-missing" },
      );
    }
    case "pill-not-confirmed": {
      const point = result.clickPoint;
      if (typeof point?.x === "number" && typeof point.y === "number") {
        await clickTrustedPoint(Runtime, Input, point.x, point.y);
        if (await waitForDeepResearchPill(Runtime)) {
          logger("Deep Research mode activated");
          return;
        }
      }
      throw new BrowserAutomationError(
        "Deep Research pill did not appear after selection. The UI may have changed.",
        { stage: "deep-research-activate", code: "pill-not-confirmed" },
      );
    }
    default:
      throw new BrowserAutomationError("Unexpected result from Deep Research activation.", {
        stage: "deep-research-activate",
      });
  }
}

async function waitForDeepResearchPill(
  Runtime: ChromeClient["Runtime"],
  timeoutMs = 5000,
): Promise<boolean> {
  const { result } = await Runtime.evaluate({
    expression: buildWaitForDeepResearchPillExpression(timeoutMs),
    awaitPromise: true,
    returnByValue: true,
  });
  return Boolean(result?.value);
}

export async function waitForResearchPlanAutoConfirm(
  Runtime: ChromeClient["Runtime"],
  logger: BrowserLogger,
  autoConfirmWaitMs: number = DEEP_RESEARCH_AUTO_CONFIRM_WAIT_MS,
  options?: {
    Page?: ChromeClient["Page"];
    client?: ChromeClient;
    ignoredTargetKeys?: readonly string[];
    targetBaselineCaptured?: boolean;
    minTurnIndex?: number | null;
    onPlan?: (plan: BrowserResearchPlanMetadata) => void | Promise<void>;
  },
): Promise<BrowserResearchPlanMetadata | null> {
  const ignoredTargetKeys = new Set(options?.ignoredTargetKeys ?? []);
  const minTurnIndex =
    typeof options?.minTurnIndex === "number" && Number.isFinite(options.minTurnIndex)
      ? Math.floor(options.minTurnIndex)
      : -1;
  let capturedPlan: BrowserResearchPlanMetadata | null = null;
  let loggedPlan = false;
  const targetOwnerMinTurnIndex =
    minTurnIndex >= 0 && options?.targetBaselineCaptured !== true ? minTurnIndex : -1;

  const readPlanStatus = async (): Promise<DeepResearchFrameStatus | null> => {
    const targetRead = options?.client
      ? ((
          await readDeepResearchTargetResult(
            options.client,
            ignoredTargetKeys,
            targetOwnerMinTurnIndex,
          ).catch(() => null)
        )?.read ?? null)
      : null;
    if (targetRead?.planTitle || targetRead?.researchStarted) {
      return targetRead;
    }
    const inPageRead = options?.Page
      ? await readDeepResearchFrameResult(
          Runtime,
          options.Page,
          options.client,
          minTurnIndex,
        ).catch(() => null)
      : null;
    return inPageRead ?? targetRead;
  };

  const capturePlan = async (
    status: DeepResearchFrameStatus,
  ): Promise<BrowserResearchPlanMetadata | null> => {
    if (!status.planTitle || !status.planSteps || status.planSteps.length === 0) {
      return capturedPlan;
    }
    const next: BrowserResearchPlanMetadata = {
      title: status.planTitle,
      steps: status.planSteps,
      phase: status.researchStarted ? "researching" : "planning",
      ...(status.planActionText ? { actionText: status.planActionText } : {}),
      capturedAt: capturedPlan?.capturedAt ?? new Date().toISOString(),
    };
    const changed =
      !capturedPlan ||
      capturedPlan.phase !== next.phase ||
      capturedPlan.title !== next.title ||
      capturedPlan.steps.join("\n") !== next.steps.join("\n") ||
      capturedPlan.actionText !== next.actionText;
    capturedPlan = next;
    if (!loggedPlan) {
      logger(
        `[browser] Deep Research plan detected:\n${[next.title, ...next.steps.map((step, index) => `${index + 1}. ${step}`)].join("\n")}`,
      );
      loggedPlan = true;
    }
    if (changed) {
      await options?.onPlan?.(next);
    }
    return next;
  };

  const reportResearchStarted = async (): Promise<BrowserResearchPlanMetadata | null> => {
    if (capturedPlan?.phase === "planning") {
      capturedPlan = { ...capturedPlan, phase: "researching" };
      await options?.onPlan?.(capturedPlan);
    }
    logger("[browser] Deep Research execution started; plan countdown is complete.");
    return capturedPlan;
  };

  const planDeadline = Date.now() + 60_000;
  let planDetected = false;

  while (Date.now() < planDeadline) {
    const frameStatus = await readPlanStatus();
    if (frameStatus) {
      await capturePlan(frameStatus);
      if (frameStatus.researchStarted) {
        return reportResearchStarted();
      }
      if (capturedPlan) {
        planDetected = true;
        break;
      }
    }

    // Legacy/inline fallback. Do not treat an arbitrary large iframe as a plan:
    // ChatGPT projects, attachments, and other tools also render large iframes.
    const { result } = await Runtime.evaluate({
      expression: `(() => {
        const turns = Array.from(document.querySelectorAll(':is([data-message-author-role="assistant"], [data-content-search-unit-key$=":assistant"], [data-chatgpt-search-unit-key$=":assistant"])'));
        const assistantText = String(turns.at(-1)?.textContent || '').toLowerCase();
        const hasResearchText = assistantText.includes('researching') ||
          assistantText.includes('research plan') ||
          assistantText.includes('正在研究') ||
          assistantText.includes('研究计划');
        return { hasResearchText };
      })()`,
      returnByValue: true,
    });

    const val = result?.value as { hasResearchText?: boolean } | undefined;
    if (val?.hasResearchText) {
      planDetected = true;
      logger("[browser] Deep Research activity detected; waiting for plan auto-confirm...");
      break;
    }
    await delay(2_000);
  }

  if (!planDetected) {
    logger(
      "Warning: Research plan not detected within 60s; continuing (may have auto-confirmed already)",
    );
    return capturedPlan;
  }

  // Track execution inside the sandboxed frame instead of sleeping through the countdown.
  const confirmStart = Date.now();
  while (Date.now() - confirmStart < autoConfirmWaitMs) {
    const frameStatus = await readPlanStatus();
    if (frameStatus) {
      await capturePlan(frameStatus);
      if (frameStatus.researchStarted) {
        return reportResearchStarted();
      }
    }

    const { result } = await Runtime.evaluate({
      expression: `(() => {
        const text = (document.body?.innerText || '').toLowerCase();
        const isResearching = text.includes('researching...') ||
          text.includes('reading sources') ||
          text.includes('正在研究') ||
          text.includes('正在阅读来源');
        return { isResearching };
      })()`,
      returnByValue: true,
    });
    const val = result?.value as { isResearching?: boolean } | undefined;

    if (val?.isResearching) {
      return reportResearchStarted();
    }

    await delay(2_000);
  }

  logger("[browser] Deep Research plan wait elapsed; proceeding to monitor research progress.");
  return capturedPlan;
}

export async function waitForDeepResearchCompletion(
  Runtime: ChromeClient["Runtime"],
  logger: BrowserLogger,
  timeoutMs: number = DEEP_RESEARCH_DEFAULT_TIMEOUT_MS,
  minTurnIndex?: number | null,
  Page?: ChromeClient["Page"],
  client?: ChromeClient,
  options?: {
    ignoredTargetKeys?: readonly string[];
    requireScopedTargetOwner?: boolean;
    targetBaselineCaptured?: boolean;
  },
): Promise<AssistantAnswerSnapshot> {
  const start = Date.now();
  let lastLogTime = start;
  let lastTextLength = 0;
  const minTurnLiteral =
    typeof minTurnIndex === "number" && Number.isFinite(minTurnIndex) && minTurnIndex >= 0
      ? Math.floor(minTurnIndex)
      : -1;
  const scopedToNewTurns = minTurnLiteral >= 0;
  const ignoredTargetKeys = new Set(options?.ignoredTargetKeys ?? []);
  const requireScopedTargetOwner =
    options?.requireScopedTargetOwner === true ||
    (scopedToNewTurns && options?.targetBaselineCaptured !== true);
  let observedResearchEvidence = false;
  let loggedIncompleteResult = false;

  logger(`Monitoring Deep Research (timeout: ${Math.round(timeoutMs / 60_000)}min)...`);

  while (Date.now() - start < timeoutMs) {
    const { result } = await Runtime.evaluate({
      expression: buildDeepResearchCompletionPollExpression(minTurnLiteral),
      returnByValue: true,
    });

    const val = result?.value as
      | {
          finished?: boolean;
          stopVisible?: boolean;
          textLength?: number;
          hasIframe?: boolean;
          hasActiveScopedResearch?: boolean;
          incompleteResult?: boolean;
          researchActivity?: boolean;
          accountBlocked?: boolean;
        }
      | undefined;

    if (val?.accountBlocked) {
      throw new BrowserAutomationError(
        "ChatGPT account security block detected during Deep Research. Open chatgpt.com in Chrome, secure the account, then rerun Oracle.",
        { stage: "chatgpt-account-blocked", code: "chatgpt-account-blocked" },
      );
    }
    // Out-of-process reports are absent from the page frame tree.
    const rawTargetResult = client
      ? ((
          await readDeepResearchTargetResult(
            client,
            ignoredTargetKeys,
            requireScopedTargetOwner ? minTurnLiteral : -1,
            {
              // Reattach sets the owner flag even when the turn index could not
              // be read. -1 would skip the owner filter and accept any finished
              // iframe, including a report from another run.
              rejectCompletedWhenOwnerUnknown: requireScopedTargetOwner && minTurnLiteral < 0,
            },
          ).catch(() => null)
        )?.read ?? null)
      : null;
    const targetResult = filterIncompleteDeepResearchRead(rawTargetResult);
    // An unfinished target can coexist with a completed inline report.
    const rawInPageResult =
      !targetResult?.completed && Page
        ? await readDeepResearchFrameResult(
            Runtime,
            Page,
            client,
            scopedToNewTurns ? minTurnLiteral : -1,
          ).catch(() => null)
        : null;
    const inPageResult = filterIncompleteDeepResearchRead(rawInPageResult);
    const read = pickPreferredDeepResearchRead(targetResult, inPageResult);
    // Target keys captured before submission are ignored, so a target result is
    // tied to this run. Main-page iframes are not: old reports can remain in the
    // conversation and must never authorize a new normal-response fallback.
    observedResearchEvidence ||= Boolean(
      rawTargetResult ||
      (scopedToNewTurns && rawInPageResult) ||
      val?.researchActivity ||
      val?.hasActiveScopedResearch,
    );
    if (read?.completed && read.text) {
      logger(`Deep Research completed (${Math.round((Date.now() - start) / 1000)}s elapsed)`);
      return {
        text: read.text,
        html: read.html,
        meta: { turnId: null, messageId: null },
      };
    }

    if (val?.finished) {
      if (!observedResearchEvidence) {
        throw new BrowserAutomationError(
          "ChatGPT returned a completed response without starting Deep Research. The Deep Research selection may have silently fallen back to a normal response.",
          { stage: "deep-research-not-started", code: "deep-research-not-started" },
        );
      }
      logger(`Deep Research completed (${Math.round((Date.now() - start) / 1000)}s elapsed)`);
      return await extractDeepResearchResult(Runtime, logger, minTurnIndex ?? undefined);
    }

    const incompleteFrameResult = Boolean(
      (rawTargetResult?.completed && !targetResult?.completed) ||
      (rawInPageResult?.completed && !inPageResult?.completed),
    );
    if ((val?.incompleteResult || incompleteFrameResult) && !loggedIncompleteResult) {
      logger("Deep Research interim status detected; waiting for the final report");
      loggedIncompleteResult = true;
    }

    const now = Date.now();
    if (now - lastLogTime >= 60_000) {
      const elapsed = Math.round((now - start) / 1000);
      const chars = Math.max(val?.textLength ?? 0, read?.textLength ?? 0);
      const phase =
        read?.inProgress || val?.hasIframe
          ? "researching"
          : val?.stopVisible
            ? "generating"
            : "waiting";
      logger(`Deep Research ${phase}... ${elapsed}s elapsed, ~${chars} chars`);
      lastLogTime = now;
    }

    lastTextLength = Math.max(val?.textLength ?? 0, read?.textLength ?? 0, lastTextLength);
    await delay(DEEP_RESEARCH_POLL_INTERVAL_MS);
  }

  const elapsed = Math.round((Date.now() - start) / 1000);
  throw new BrowserAutomationError(
    `Deep Research did not complete within ${Math.round(timeoutMs / 60_000)} minutes (${elapsed}s elapsed). ` +
      "Use 'oracle session <id>' to reattach later, or increase --timeout.",
    {
      stage: "deep-research-timeout",
      code: "deep-research-timeout",
      elapsedMs: Date.now() - start,
      lastTextLength,
    },
  );
}

export async function extractDeepResearchResult(
  Runtime: ChromeClient["Runtime"],
  logger: BrowserLogger,
  minTurnIndex?: number,
): Promise<AssistantAnswerSnapshot> {
  const snapshot = await readAssistantSnapshot(Runtime, minTurnIndex);
  throwIfAssistantUiError(snapshot);
  const meta = {
    turnId: snapshot?.turnId ?? null,
    messageId: snapshot?.messageId ?? null,
  };

  const markdown = await captureAssistantMarkdown(Runtime, meta, logger);
  if (markdown && !isDeepResearchIncompleteText(markdown)) {
    return { text: markdown, html: snapshot?.html ?? undefined, meta };
  }

  if (snapshot?.text && !isDeepResearchIncompleteText(snapshot.text)) {
    return { text: snapshot.text, html: snapshot.html ?? undefined, meta };
  }

  throw new BrowserAutomationError(
    "Deep Research completed but failed to extract the response text.",
    { stage: "deep-research-extract", code: "extraction-failed" },
  );
}

interface DeepResearchFrameTree {
  frame?: { id?: string; url?: string; name?: string };
  childFrames?: DeepResearchFrameTree[];
}

interface DeepResearchFrameStatus {
  completed: boolean;
  inProgress: boolean;
  researchStarted?: boolean;
  planTitle?: string;
  planSteps?: string[];
  planActionText?: string;
  textLength: number;
  text?: string;
  html?: string;
}

interface DeepResearchTargetScanResult {
  read: DeepResearchFrameStatus | null;
  targetKeys: string[];
}

interface DeepResearchTargetSessionResult {
  confirmed: boolean;
  read: DeepResearchFrameStatus | null;
  frameId?: string;
}

interface ResearchClient {
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
  oraclePageSessionId?: string;
}

function filterIncompleteDeepResearchRead(
  result: DeepResearchFrameStatus | null,
): DeepResearchFrameStatus | null {
  if (!result?.completed || !result.text || !isDeepResearchIncompleteText(result.text)) {
    return result;
  }
  return { ...result, completed: false, inProgress: true };
}

function pickPreferredDeepResearchRead(
  targetResult: DeepResearchFrameStatus | null,
  inPageResult: DeepResearchFrameStatus | null,
): DeepResearchFrameStatus | null {
  if (targetResult?.completed) {
    return targetResult;
  }
  if (inPageResult?.completed) {
    return inPageResult;
  }
  return targetResult ?? inPageResult;
}

async function readDeepResearchFrameResult(
  Runtime: ChromeClient["Runtime"],
  Page: ChromeClient["Page"],
  client?: ChromeClient,
  minTurnIndex = -1,
): Promise<DeepResearchFrameStatus | null> {
  const pageWithFrames = Page as ChromeClient["Page"] & {
    getFrameTree?: () => Promise<{ frameTree?: DeepResearchFrameTree }>;
    createIsolatedWorld?: (params: {
      frameId: string;
      worldName?: string;
      grantUniveralAccess?: boolean;
    }) => Promise<{ executionContextId?: number }>;
  };
  if (
    typeof pageWithFrames.getFrameTree !== "function" ||
    typeof pageWithFrames.createIsolatedWorld !== "function"
  ) {
    return null;
  }
  const frameTree = (await pageWithFrames.getFrameTree())?.frameTree;
  const frameIds = collectPageDeepResearchFrameIds(frameTree);
  if (frameIds.length === 0) {
    return null;
  }
  const rawClient = client as ResearchClient | undefined;
  if (minTurnIndex >= 0 && typeof rawClient?.send !== "function") return null;
  let best: DeepResearchFrameStatus | null = null;
  for (const frameId of frameIds) {
    if (minTurnIndex >= 0 && rawClient) {
      const ownerTurnIndex = await readDeepResearchTargetOwnerTurnIndex(
        rawClient,
        frameId,
        rawClient.oraclePageSessionId,
      );
      if (ownerTurnIndex === null || ownerTurnIndex < minTurnIndex) {
        continue;
      }
    }
    const world = await pageWithFrames.createIsolatedWorld({
      frameId,
      worldName: "oracle-deep-research",
      grantUniveralAccess: true,
    });
    if (typeof world.executionContextId !== "number") {
      continue;
    }
    const { result } = await Runtime.evaluate({
      expression: buildDeepResearchFrameStatusExpression(),
      contextId: world.executionContextId,
      returnByValue: true,
    });
    const read = (result?.value as DeepResearchFrameStatus | undefined) ?? null;
    if (!read) {
      continue;
    }
    best = read;
    if (read.completed) {
      return best;
    }
  }
  return best;
}

async function readDeepResearchTargetResult(
  client: ChromeClient,
  ignoredTargetKeys: ReadonlySet<string> = new Set(),
  minTurnIndex = -1,
  options?: {
    rejectCompletedWhenOwnerUnknown?: boolean;
  },
): Promise<DeepResearchTargetScanResult | null> {
  const rawClient = client as ResearchClient;
  if (typeof rawClient.send !== "function") {
    return null;
  }
  if (typeof client.on !== "function") {
    return null;
  }

  // Browser-level CDP needs an explicit page session. A direct tab defaults to its own.
  const pageSessionId = rawClient.oraclePageSessionId;

  const sessions = new Map<string, { targetId?: string; url: string }>();
  const ownedSessionIds = new Set<string>();
  const onAttached = (params: unknown, parentSessionId?: string) => {
    // The shared event also receives attachments from other tabs.
    if (pageSessionId && parentSessionId !== pageSessionId) {
      return;
    }
    const targetInfo = (
      params as { targetInfo?: { targetId?: string; url?: string; type?: string } } | undefined
    )?.targetInfo;
    const eventSessionId =
      (params as { sessionId?: string } | undefined)?.sessionId ?? parentSessionId;
    const url = targetInfo?.url ?? "";
    const type = targetInfo?.type ?? "";
    if (eventSessionId && isDeepResearchTarget(url, type)) {
      sessions.set(eventSessionId, { targetId: targetInfo?.targetId, url });
      ownedSessionIds.add(eventSessionId);
    }
  };

  client.on("Target.attachedToTarget", onAttached as never);
  try {
    // Auto-attach only to the submitted page. Browser-wide discovery could
    // save another conversation's completed report into this session.
    const autoAttachEnabled = await rawClient
      .send(
        "Target.setAutoAttach",
        {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
        },
        pageSessionId,
      )
      .then(
        () => true,
        () => false,
      );
    if (!autoAttachEnabled) {
      return null;
    }
    await delay(100);

    if (minTurnIndex >= 0) {
      await rawClient.send("DOM.enable", {}, pageSessionId).catch(() => undefined);
      await rawClient.send("Runtime.enable", {}, pageSessionId).catch(() => undefined);
    }

    // Exclude pre-submission frames before comparing completed and partial reports.
    let completed: DeepResearchFrameStatus | null = null;
    let latestProgress: DeepResearchFrameStatus | null = null;
    const targetKeys: string[] = [];
    for (const [sessionId, target] of sessions) {
      const sessionResult = await readDeepResearchTargetSession(rawClient, sessionId, target.url);
      if (!sessionResult.confirmed) {
        continue;
      }
      if (target.targetId) {
        targetKeys.push(target.targetId);
      }
      if (target.targetId && ignoredTargetKeys.has(target.targetId)) {
        continue;
      }
      if (minTurnIndex >= 0) {
        const ownerTurnIndex = sessionResult.frameId
          ? await readDeepResearchTargetOwnerTurnIndex(
              rawClient,
              sessionResult.frameId,
              pageSessionId,
            )
          : null;
        if (ownerTurnIndex === null || ownerTurnIndex < minTurnIndex) {
          continue;
        }
      }
      const value = sessionResult.read;
      if (
        options?.rejectCompletedWhenOwnerUnknown === true &&
        minTurnIndex < 0 &&
        value?.completed
      ) {
        continue;
      }
      if (value?.completed) {
        completed = value;
      } else if (value && (value.inProgress || value.textLength > 0)) {
        latestProgress = value;
      }
    }
    return {
      read: completed ?? latestProgress,
      targetKeys,
    };
  } finally {
    await rawClient
      .send(
        "Target.setAutoAttach",
        {
          autoAttach: false,
          waitForDebuggerOnStart: false,
          flatten: true,
        },
        pageSessionId,
      )
      .catch(() => undefined);
    await Promise.all(
      Array.from(ownedSessionIds, (sessionId) =>
        rawClient.send("Target.detachFromTarget", { sessionId }).catch(() => undefined),
      ),
    );
    (
      client as ChromeClient & { removeListener?: (event: string, listener: unknown) => void }
    ).removeListener?.("Target.attachedToTarget", onAttached);
  }
}

export async function captureDeepResearchTargetKeys(client: ChromeClient): Promise<string[]> {
  const scan = await readDeepResearchTargetResult(client);
  if (!scan) {
    throw new Error("Deep Research target baseline capture unavailable");
  }
  return scan.targetKeys;
}

async function readDeepResearchTargetOwnerTurnIndex(
  rawClient: ResearchClient,
  frameId: string,
  pageSessionId?: string,
): Promise<number | null> {
  const owner = (await rawClient
    .send("DOM.getFrameOwner", { frameId }, pageSessionId)
    .catch(() => null)) as { backendNodeId?: number } | null;
  if (typeof owner?.backendNodeId !== "number") {
    return null;
  }
  const resolved = (await rawClient
    .send("DOM.resolveNode", { backendNodeId: owner.backendNodeId }, pageSessionId)
    .catch(() => null)) as { object?: { objectId?: string } } | null;
  const objectId = resolved?.object?.objectId;
  if (!objectId) {
    return null;
  }
  try {
    const response = (await rawClient
      .send(
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration: `function() {
            const turns = ${buildConversationTurnListExpression()};
            const index = turns.findIndex((turn) => turn === this || turn.contains?.(this));
            return index >= 0 ? index : null;
          }`,
          returnByValue: true,
        },
        pageSessionId,
      )
      .catch(() => null)) as { result?: { value?: unknown } } | null;
    const value = response?.result?.value;
    return typeof value === "number" && Number.isFinite(value) && value >= 0
      ? Math.floor(value)
      : null;
  } finally {
    await rawClient
      .send("Runtime.releaseObject", { objectId }, pageSessionId)
      .catch(() => undefined);
  }
}

async function readDeepResearchTargetSession(
  rawClient: ResearchClient,
  sessionId: string,
  targetUrl: string,
): Promise<DeepResearchTargetSessionResult> {
  await rawClient.send("Runtime.enable", {}, sessionId).catch(() => undefined);
  await rawClient.send("Page.enable", {}, sessionId).catch(() => undefined);

  const frameTree = (await rawClient
    .send("Page.getFrameTree", {}, sessionId)
    .catch(() => null)) as { frameTree?: DeepResearchFrameTree } | null;
  const ownerFrameId = frameTree?.frameTree?.frame?.id;
  if (!isConfirmedDeepResearchTarget(targetUrl, frameTree?.frameTree)) {
    return { confirmed: false, read: null };
  }
  const frameIds = collectDeepResearchFrameIds(frameTree?.frameTree);
  let best: DeepResearchFrameStatus | null = null;

  for (const frameId of frameIds) {
    const world = (await rawClient
      .send(
        "Page.createIsolatedWorld",
        {
          frameId,
          worldName: "oracle-deep-research",
          grantUniveralAccess: true,
        },
        sessionId,
      )
      .catch(() => null)) as { executionContextId?: number } | null;
    if (typeof world?.executionContextId !== "number") {
      continue;
    }
    const value = await evaluateDeepResearchFrameStatus(
      rawClient,
      sessionId,
      world.executionContextId,
    );
    if (value?.completed) {
      return { confirmed: true, read: value, frameId: ownerFrameId };
    }
    if ((value?.textLength ?? 0) > (best?.textLength ?? 0) || value?.inProgress) {
      best = value;
    }
  }

  const topFrameValue = await evaluateDeepResearchFrameStatus(rawClient, sessionId);
  if (topFrameValue?.completed) {
    return { confirmed: true, read: topFrameValue, frameId: ownerFrameId };
  }
  if ((topFrameValue?.textLength ?? 0) > (best?.textLength ?? 0) || topFrameValue?.inProgress) {
    best = topFrameValue;
  }

  return { confirmed: true, read: best, frameId: ownerFrameId };
}

async function evaluateDeepResearchFrameStatus(
  rawClient: ResearchClient,
  sessionId: string,
  contextId?: number,
): Promise<DeepResearchFrameStatus | null> {
  const response = (await rawClient
    .send(
      "Runtime.evaluate",
      {
        expression: buildDeepResearchFrameStatusExpression(),
        returnByValue: true,
        ...(typeof contextId === "number" ? { contextId } : {}),
      },
      sessionId,
    )
    .catch(() => null)) as { result?: { value?: DeepResearchFrameStatus } } | null;
  return response?.result?.value ?? null;
}

function isDeepResearchTarget(url: string, type: string): boolean {
  return type.toLowerCase() === "iframe" || isDeepResearchFrameDescriptor(url);
}

function isConfirmedDeepResearchTarget(
  targetUrl: string,
  tree: DeepResearchFrameTree | undefined,
): boolean {
  return isDeepResearchFrameDescriptor(targetUrl) || Boolean(findDeepResearchFrameId(tree));
}

function isDeepResearchFrameDescriptor(url: string, name = ""): boolean {
  const descriptor = `${url}\n${name}`.toLowerCase();
  return (
    descriptor.includes("connector_openai_deep_research") ||
    descriptor.includes("deep-research") ||
    descriptor.includes(DEEP_RESEARCH_SANDBOX_HOST)
  );
}

function findDeepResearchFrameId(tree: DeepResearchFrameTree | undefined): string | null {
  return collectPageDeepResearchFrameIds(tree)[0] ?? null;
}

function collectPageDeepResearchFrameIds(tree: DeepResearchFrameTree | undefined): string[] {
  if (!tree?.frame) {
    return [];
  }
  const ids: string[] = [];
  if (tree.frame.id && isDeepResearchFrameDescriptor(tree.frame.url ?? "", tree.frame.name ?? "")) {
    ids.push(tree.frame.id);
  }
  for (const child of tree.childFrames ?? []) {
    ids.push(...collectPageDeepResearchFrameIds(child));
  }
  return ids;
}

function collectDeepResearchFrameIds(tree: DeepResearchFrameTree | undefined): string[] {
  if (!tree?.frame) {
    return [];
  }
  const ids: string[] = [];
  const url = tree.frame.url ?? "";
  const name = tree.frame.name ?? "";
  if (
    url.includes("connector_openai_deep_research") ||
    url.includes("deep-research") ||
    url.includes(DEEP_RESEARCH_SANDBOX_HOST) ||
    name.includes("deep-research") ||
    name === "root"
  ) {
    if (tree.frame.id) {
      ids.push(tree.frame.id);
    }
  }
  for (const child of tree.childFrames ?? []) {
    ids.push(...collectDeepResearchFrameIds(child));
  }
  return ids;
}

function buildDeepResearchFrameStatusExpression(): string {
  return `(() => {
    const rawText = document.body?.innerText || '';
    const html = document.body?.innerHTML || '';
    const cleanText = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    const sections = typeof document.querySelectorAll === 'function'
      ? Array.from(document.querySelectorAll('section'))
      : [];
    const planSection = sections.find((section) => {
      if (typeof section.querySelector !== 'function' ||
          typeof section.querySelectorAll !== 'function' ||
          !cleanText(section.querySelector('h2')?.textContent) ||
          section.querySelectorAll('ul li').length === 0) {
        return false;
      }
      const buttons = Array.from(section.querySelectorAll('button'));
      const hasPlanAction = buttons.some((button) =>
        /^(edit|update|编辑|更新)$/i.test(cleanText(button.textContent))
      );
      const hasResearchStatus = Boolean(section.querySelector('p.loading-shimmer')) ||
        buttons.some((button) =>
          /stop research|停止研究/i.test(cleanText(button.getAttribute?.('aria-label')))
        );
      return hasPlanAction || hasResearchStatus;
    });
    const planTitle = cleanText(planSection?.querySelector?.('h2')?.textContent);
    const planSteps = planSection && typeof planSection.querySelectorAll === 'function'
      ? Array.from(planSection.querySelectorAll('ul li'))
          .map((item) => cleanText(item.textContent))
          .filter(Boolean)
      : [];
    const planActionText = planSection && typeof planSection.querySelectorAll === 'function'
      ? Array.from(planSection.querySelectorAll('button'))
          .map((button) => cleanText(button.textContent))
          .find((text) => /^(edit|update|编辑|更新)$/i.test(text)) || ''
      : '';
    const hasResearchShimmer = Boolean(planSection?.querySelector?.('p.loading-shimmer'));
    const hasStopResearchControl = typeof planSection?.querySelectorAll === 'function' &&
      Array.from(planSection.querySelectorAll('button')).some((button) =>
        /stop research|停止研究/i.test(cleanText(button.getAttribute?.('aria-label')))
      );
    const researchStarted = planSteps.length > 0 && (hasResearchShimmer || hasStopResearchControl);
    const isPlaceholder = (line) => /^(called tool|used tool|użyto narzędzia|narzędzie wywołane)$/i.test(line);
    const isCompletionLine = (line) =>
      /^(research completed|badanie ukończone)\\b/i.test(line);
    const isCounterLine = (line) =>
      /^(\\d+\\s+)?(citation|citations|source|sources|search|searches|cytat|cytaty|cytatów|źródło|źródła|wyszukiwanie|wyszukiwania|wyszukiwań)\\b/i.test(line);
    const normalizeReport = (text) => {
      const lines = String(text || '')
        .split(/\\n+/)
        .map((line) => line.trim())
        .filter(Boolean)
        .filter((line) => !/^\\d+$/.test(line));
      const reportIndex = lines.findIndex((line) => /deep research report/i.test(line));
      const candidates = reportIndex >= 0 ? lines.slice(reportIndex + 1) : lines;
      let started = false;
      const reportLines = candidates.filter((line) => {
        if (!started) {
          if (
            /deep research report/i.test(line) ||
            isCompletionLine(line) ||
            isCounterLine(line) ||
            isPlaceholder(line)
          ) {
            return false;
          }
          started = true;
        }
        return true;
      });
      if (reportLines.length > 1 && reportLines[0] === reportLines[1]) {
        reportLines.shift();
      }
      return reportLines.join('\\n').trim();
    };
    const reportText = normalizeReport(rawText);
    const completed = /research completed|badanie ukończone/i.test(rawText) &&
      reportText.length >= 40 &&
      !isPlaceholder(reportText);
    const inProgress = /researching|badanie|searching|searches|wyszukiwa|citation|cytat|source|źród|reading|completed|ukończone/i.test(rawText);
    return {
      completed,
      inProgress,
      researchStarted,
      planTitle: planTitle || undefined,
      planSteps: planSteps.length > 0 ? planSteps : undefined,
      planActionText: planActionText || undefined,
      textLength: reportText.length || rawText.trim().length,
      text: completed ? reportText : undefined,
      html: completed ? html : undefined,
    };
  })()`;
}

function buildDeepResearchCompletionPollExpression(minTurnIndex: number): string {
  const finishedSelector = JSON.stringify(FINISHED_ACTIONS_SELECTOR);
  const stopSelector = JSON.stringify(STOP_BUTTON_SELECTOR);
  return `(() => {
    const MIN_TURN_INDEX = ${minTurnIndex};
    const stopVisible = Boolean(document.querySelector(${stopSelector}));
    const scopedToNewTurns = MIN_TURN_INDEX >= 0;
    const pageText = String(document.body?.innerText || '').toLowerCase().replace(/\\s+/g, ' ');
    const accountBlocked = pageText.includes('suspicious activity detected') &&
      pageText.includes('secure your account') &&
      pageText.includes('regain access');
    const isAssistantTurn = (node) => {
      const attr = String(node.getAttribute('data-message-author-role') || (node.getAttribute?.('data-content-search-unit-key') || node.getAttribute?.('data-chatgpt-search-unit-key'))?.split(':').at(-1) || node.getAttribute('data-turn') || node.dataset?.turn || '').toLowerCase();
      return attr === 'assistant' ||
        Boolean(node.querySelector(':is([data-message-author-role="assistant"], [data-content-search-unit-key$=":assistant"], [data-chatgpt-search-unit-key$=":assistant"]), [data-turn="assistant"]')) ||
        String(node.getAttribute('data-testid') || '').toLowerCase().includes('conversation-turn') &&
          /chatgpt\\s+said/i.test(node.innerText || node.textContent || '');
    };
    const conversationTurns = ${buildConversationTurnListExpression()};
    const allAssistantTurns = Array.from(document.querySelectorAll(':is([data-message-author-role="assistant"], [data-content-search-unit-key$=":assistant"], [data-chatgpt-search-unit-key$=":assistant"]), [data-turn="assistant"]'));
    const scopedTurns = scopedToNewTurns
      ? conversationTurns.slice(MIN_TURN_INDEX).filter(isAssistantTurn)
      : allAssistantTurns;
    const lastTurn = scopedTurns[scopedTurns.length - 1] || (scopedToNewTurns ? null : allAssistantTurns[allAssistantTurns.length - 1]);
    const text = (lastTurn?.textContent || '').trim();
    const normalized = text.toLowerCase().replace(/\\s+/g, ' ').trim();
    const textLength = text.length;
    const lines = text.split(/\\n+/).map(line => line.trim()).filter(Boolean);
    const tailIsPlanningPanel = text.length <= 1500 &&
      lines.length >= 4 &&
      lines.length <= 20 &&
      /^update$/i.test(lines[1] || '') &&
      /^stop research$/i.test(lines[lines.length - 1] || '') &&
      /^determining steps for creating a report(?:\\.\\.\\.)?$/i.test(lines[lines.length - 2] || '');
    const isToolStub = normalized === 'called tool' ||
      normalized === 'used tool' ||
      normalized === 'użyto narzędzia' ||
      normalized === 'narzędzie wywołane';
    const incompleteResult = isToolStub ||
      normalized === 'planning' ||
      normalized === 'researching' ||
      normalized === 'searching the web' ||
      (text.trimStart().startsWith('<system-reminder>') &&
        /<system-reminder>[\\s\\S]*#\\s*plan mode\\b/i.test(text)) ||
      tailIsPlanningPanel;
    // Copy, rate, and share controls can render on the first tokens. Stop
    // still means this report is being written.
    const finished = Boolean(lastTurn?.querySelector(${finishedSelector})) &&
      textLength >= 40 &&
      !incompleteResult &&
      !stopVisible;
    const hasIframe = Array.from(document.querySelectorAll('iframe')).some(f => {
      const rect = f.getBoundingClientRect();
      return rect.width > 200 && rect.height > 200;
    });
    const hasScopedDeepResearchIframe = Array.from(lastTurn?.querySelectorAll?.('iframe') || []).some(f => {
      const rect = f.getBoundingClientRect();
      const descriptor = String(f.getAttribute('src') || '') + ' ' + String(f.getAttribute('name') || '');
      return rect.width > 200 && rect.height > 200 &&
        /connector_openai_deep_research|deep-research|${DEEP_RESEARCH_SANDBOX_HOST}/i.test(descriptor);
    });
    const hasActiveScopedResearch = scopedToNewTurns && Boolean(lastTurn) &&
      hasScopedDeepResearchIframe &&
      (textLength < 40 || isToolStub || tailIsPlanningPanel || /chatgpt\\s+said:?$/i.test(text));
    // The chat turn that hosts the Deep research app shows its action bar while research runs;
    // an iframe-hosted report finishes through the frame read instead.
    return { finished: finished && !hasScopedDeepResearchIframe, stopVisible, textLength, hasIframe, isToolStub, incompleteResult, researchActivity: tailIsPlanningPanel || (isToolStub && hasScopedDeepResearchIframe), hasActiveScopedResearch, accountBlocked };
  })()`;
}

export function buildDeepResearchCompletionPollExpressionForTest(minTurnIndex = -1): string {
  return buildDeepResearchCompletionPollExpression(minTurnIndex);
}

function buildFindDeepResearchPillExpression(functionName = "findDeepResearchPill"): string {
  const pillLabels = JSON.stringify([DEEP_RESEARCH_PILL_LABEL, "深度研究"]);
  return `const ${functionName} = () => {
      // Current ChatGPT inserts Deep research as an app mention chip in the composer editor.
      const mention = document.querySelector('[contenteditable="true"] [app-mention-name="deep-research"]');
      if (mention) return mention;
      const labels = ${pillLabels}.map(label => label.toLowerCase());
      const selectors = [
        '.__composer-pill-composite',
        '.__composer-pill',
        '[class*="composer-pill"]',
      ].join(',');
      const candidates = Array.from(document.querySelectorAll(selectors));
      const composerRoots = Array.from(document.querySelectorAll('[data-testid="composer"], form, [class*="composer"]'));
      for (const root of composerRoots) {
        candidates.push(...Array.from(root.querySelectorAll('button, [role="button"], [class*="pill"], [class*="composer-pill"]')));
      }
      const seen = new Set();
      for (const pill of candidates) {
        if (!(pill instanceof Element) || seen.has(pill)) continue;
        seen.add(pill);
        const rect = pill.getBoundingClientRect?.();
        if (!rect || rect.width <= 0 || rect.height <= 0) continue;
        const text = (pill.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
        const aria = (
          pill.getAttribute('aria-label') ||
          pill.querySelector('button')?.getAttribute('aria-label') ||
          ''
        ).toLowerCase();
        if (labels.some(label => text.includes(label) || aria.includes(label))) {
          return pill;
        }
      }
      return null;
    };`;
}

function buildWaitForDeepResearchPillExpression(timeoutMs: number): string {
  return `(async () => {
    ${buildFindDeepResearchPillExpression()}
    const deadline = Date.now() + ${JSON.stringify(Math.max(timeoutMs, 0))};
    while (Date.now() < deadline) {
      if (findDeepResearchPill()) return true;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return Boolean(findDeepResearchPill());
  })()`;
}

function buildActivateDeepResearchExpression(): string {
  const plusBtnSelector = JSON.stringify(DEEP_RESEARCH_PLUS_BUTTON);
  const targetText = JSON.stringify(DEEP_RESEARCH_DROPDOWN_ITEM_TEXT);
  const targetLabels = JSON.stringify([DEEP_RESEARCH_DROPDOWN_ITEM_TEXT, "深度研究"]);
  const descriptionLabels = JSON.stringify(["Get a detailed report", "获取详细报告"]);
  const addFilesLabels = JSON.stringify(["add files", "添加文件"]);
  const dropdownReadyLabels = JSON.stringify([
    "add photos",
    "create image",
    "web search",
    "deep research",
    "get a detailed report",
    "深度研究",
    "获取详细报告",
  ]);

  return `(async () => {
    ${buildClickDispatcher()}
    ${buildFindDeepResearchPillExpression()}

    const waitForPill = () => new Promise((resolve) => {
      let elapsed = 0;
      const tick = () => {
        if (findDeepResearchPill()) {
          resolve(true); return;
        }
        elapsed += 200;
        if (elapsed > 5000) { resolve(false); return; }
        setTimeout(tick, 200);
      };
      setTimeout(tick, 200);
    });

    const menuItemSelector = [
      '[data-radix-collection-item]',
      '[role="option"]',
      '[cmdk-item]',
      'button',
      '[role="menuitem"]',
      '[role="menuitemradio"]',
      '.__menu-item',
      '[class*="__menu-item"]',
      '[class*="menu-item"]',
    ].join(',');
    const popoverSelector = [
      '.popover',
      '[class*="popover"]',
      '[data-radix-popper-content-wrapper]',
      '[data-floating-ui-portal]',
      '[data-composer-overlay-floating-ui]',
    ].join(',');
    const normalizeText = (value) => String(value || '').replace(/\\s+/g, ' ').trim().toLowerCase();
    const compactText = (value) => normalizeText(value).replace(/\\s+/g, '');
    const targetLabels = ${targetLabels}.map(normalizeText);
    const descriptionLabels = ${descriptionLabels}.map(normalizeText);
    const addFilesLabels = ${addFilesLabels}.map(normalizeText);
    const dropdownReadyLabels = ${dropdownReadyLabels}.map(normalizeText);
    const getText = (item) => normalizeText(item.textContent || item.getAttribute?.('aria-label') || '');
    const isInPopover = (item) => Boolean(item.closest?.(popoverSelector));
    const isVisible = (item) => {
      const rect = item.getBoundingClientRect?.();
      if (!rect || rect.width <= 0 || rect.height <= 0) return false;
      const style = window.getComputedStyle?.(item);
      return !style || (style.visibility !== 'hidden' && style.display !== 'none');
    };
    const findPopoverSearchInput = () => Array.from(
      document.querySelectorAll('input, textarea, [contenteditable="true"]')
    ).find(item => {
      const type = (item.getAttribute?.('type') || '').toLowerCase();
      const testId = (item.getAttribute?.('data-testid') || '').toLowerCase();
      return isInPopover(item) &&
        isVisible(item) &&
        type !== 'file' &&
        testId !== 'upload-photos-input';
    }) || null;
    const setSearchText = (input, text) => {
      input.focus?.();
      if ('value' in input) input.value = text;
      else input.textContent = text;
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const isDeepResearchText = (text) => {
      const compact = compactText(text);
      const exactLabel = targetLabels.some(label => compact === compactText(label) || text.startsWith(label + ' '));
      const exactDescription = descriptionLabels.some(
        label => text === label || text.startsWith(label + ' ')
      );
      const combinedLabel = targetLabels.some(label => compact.startsWith(compactText(label))) &&
        descriptionLabels.some(label => compact.includes(compactText(label)));
      return exactLabel || exactDescription || combinedLabel;
    };
    const getClickableItem = (item) => item.closest?.(menuItemSelector) || item;
    const findDeepResearchItem = () => {
      const matches = Array.from(document.querySelectorAll(menuItemSelector))
        .filter(item => {
          const text = getText(item);
          return text &&
            text.length <= 180 &&
            isVisible(item) &&
            isInPopover(item) &&
            isDeepResearchText(text);
        })
        .map(item => {
          const text = getText(item);
          const clickable = getClickableItem(item);
          const exact = targetLabels.includes(text) ? 0 : 1;
          const menuRow = /(^|\\s)__menu-item(\\s|$)/.test(clickable.className || '') ? 0 : 1;
          return { item: clickable, score: exact + menuRow, textLength: text.length };
        })
        .sort((a, b) => a.score - b.score || a.textLength - b.textLength);
      return matches[0]?.item || null;
    };
    const collectAvailableItems = () => {
      const seen = new Set();
      return Array.from(document.querySelectorAll(menuItemSelector))
        .filter(item => isInPopover(item))
        .filter(item => isVisible(item))
        .map(item => (item.textContent || '').replace(/\\s+/g, ' ').trim())
        .filter(text => text && text.length <= 180)
        .filter(text => {
          const key = text.toLowerCase();
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
    };

    if (findDeepResearchPill()) {
      return { status: 'already-active' };
    }

    // Slash commands can mutate the prompt and submit it as ordinary text.
    const plusBtn = document.querySelector(${plusBtnSelector}) ||
      Array.from(document.querySelectorAll('button')).find(
        b => addFilesLabels.some(label =>
          normalizeText(b.getAttribute('aria-label') || '').includes(label)
        )
      );
    if (!plusBtn) return { status: 'plus-button-missing' };
    dispatchClickSequence(plusBtn);

    const waitForDropdown = () => new Promise((resolve) => {
      let elapsed = 0;
      const tick = () => {
        const items = collectAvailableItems();
        if (findDeepResearchItem() || items.some(text => {
          const normalized = normalizeText(text);
          return dropdownReadyLabels.some(label => normalized.includes(label));
        })) { resolve(items); return; }
        elapsed += 150;
        if (elapsed > 3000) { resolve(items.length ? items : null); return; }
        setTimeout(tick, 150);
      };
      setTimeout(tick, 150);
    });
    const items = await waitForDropdown();
    if (!items) return { status: 'dropdown-item-missing', available: [] };

    // Some layouts reveal Deep research only through the menu search field.
    let match = findDeepResearchItem();
    let available = items;
    if (!match) {
      const searchInput = findPopoverSearchInput();
      if (searchInput) {
        setSearchText(searchInput, ${targetText});
        await new Promise(resolve => setTimeout(resolve, 600));
        match = findDeepResearchItem();
        available = collectAvailableItems();
      }
    }
    if (!match) return { status: 'dropdown-item-missing', available };

    match.scrollIntoView?.({ block: 'center', inline: 'center' });
    await new Promise(resolve => setTimeout(resolve, 100));
    const rect = match.getBoundingClientRect();
    const clickPoint = rect && rect.width > 0 && rect.height > 0
      ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
      : undefined;
    dispatchClickSequence(match);

    const pillConfirmed = await waitForPill();
    return pillConfirmed ? { status: 'activated' } : { status: 'pill-not-confirmed', clickPoint };
  })()`;
}

export {
  isDeepResearchIncompleteText as isDeepResearchPlaceholderTextForTest,
  filterIncompleteDeepResearchRead as filterIncompleteDeepResearchReadForTest,
  pickPreferredDeepResearchRead as pickPreferredDeepResearchReadForTest,
  findDeepResearchFrameId as findDeepResearchFrameIdForTest,
  isConfirmedDeepResearchTarget as isConfirmedDeepResearchTargetForTest,
  buildDeepResearchFrameStatusExpression as buildDeepResearchFrameStatusExpressionForTest,
  buildActivateDeepResearchExpression as buildActivateDeepResearchExpressionForTest,
};
