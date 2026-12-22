import type { AssistantAnswerSnapshot } from "../assistantResponseRuntime.js";
import type { ChromeClient, BrowserLogger } from "../types.js";
import {
  ACTION_BAR_COPY_BUTTON_SELECTOR,
  ASSISTANT_ROLE_SELECTOR,
  CONVERSATION_EXCHANGE_SELECTOR,
  CONVERSATION_TURN_SELECTOR,
  CONVERSATION_UNIT_SELECTOR,
  COPY_BUTTON_SELECTOR,
  FINISHED_ACTIONS_SELECTOR,
  RESPONSE_COMPLETE_ANNOUNCEMENTS,
  STOP_BUTTON_SELECTORS,
} from "../constants.js";
import {
  buildConversationTurnListExpression,
  buildLastAssistantMessageExpression,
} from "../conversationTurns.js";
import {
  ACTIVE_THINKING_LABELS,
  buildThinkingActivePredicateJs,
  buildThinkingActivityDetailsPredicateJs,
  readThinkingActivity,
} from "./thinkingStatus.js";
import { delay } from "../utils.js";
import {
  logDomFailure,
  logConversationSnapshot,
  buildConversationDebugExpression,
} from "../domDebug.js";
import { buildClickDispatcher } from "./domEvents.js";
import { buildReadCompletionAnnouncementExpression } from "./completionAnnouncement.js";
import { BrowserAutomationError } from "../../oracle/errors.js";
import { throwChatGptUiWarningIfPresent } from "../uiWarnings.js";

const ASSISTANT_POLL_TIMEOUT_ERROR = "assistant-response-watchdog-timeout";
const STOP_CONTROL_SELECTOR = STOP_BUTTON_SELECTORS.join(", ");
const MIN_CONFIDENT_ANSWER_LENGTH = 16;

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

// A preamble can outlast a quiet period. Require stable text and repeated
// evidence of completion for the same assistant turn.
export interface TerminalGateConfig {
  barConfirmCycles: number;
  minStableMs: number;
}

const TERMINAL_GATE_CONFIG: TerminalGateConfig = {
  barConfirmCycles: readPositiveIntEnv("ORACLE_BAR_CONFIRM_CYCLES", 3),
  minStableMs: readPositiveIntEnv("ORACLE_TERMINAL_MIN_STABLE_MS", 1_200),
};

export interface TerminalGateState {
  lastKey: string;
  lastChangeAt: number;
  barStableCycles: number;
  seen: boolean;
}

export interface CompletionAnnouncementGateState {
  turnKey: string | null;
  sawIncomplete: boolean;
}

export function advanceCompletionAnnouncementGate(
  state: CompletionAnnouncementGateState,
  turnKey: string | null,
  statusComplete: boolean,
): { state: CompletionAnnouncementGateState; accept: boolean } {
  if (!turnKey) return { state: { turnKey: null, sawIncomplete: false }, accept: false };
  const sameTurn = state.turnKey === turnKey;
  return {
    state: { turnKey, sawIncomplete: !statusComplete || (sameTurn && state.sawIncomplete) },
    // A page-wide announcement is useful only after it changed from incomplete
    // to complete while the sampled assistant turn was already present.
    accept: statusComplete && sameTurn && state.sawIncomplete,
  };
}

export interface TerminalSample {
  now: number;
  len: number;
  // Include identity and full text so even an equal-length rewrite resets the clock.
  contentKey: string;
  stopVisible: boolean;
  barVisible: boolean;
  // Strong signals prove live work (stop/shimmer/aria-busy/status/progress). Weak activity is
  // limited to a heuristic sidecar match that can linger after completion.
  strongThinkingActive: boolean;
  thinkingKnown: boolean;
}

export function createTerminalGateState(now: number): TerminalGateState {
  return {
    lastKey: "",
    lastChangeAt: now,
    barStableCycles: 0,
    seen: false,
  };
}

export function classifyTurnTerminal(
  state: TerminalGateState,
  sample: TerminalSample,
  config: TerminalGateConfig,
): { state: TerminalGateState; terminal: boolean } {
  const changed = !state.seen || sample.contentKey !== state.lastKey;
  const lastChangeAt = changed ? sample.now : state.lastChangeAt;
  // A stale sidecar can linger after completion. Only strong activity or a
  // failed read vetoes the finished bar.
  const ready =
    sample.barVisible &&
    !sample.stopVisible &&
    !sample.strongThinkingActive &&
    sample.thinkingKnown;
  const barStableCycles = ready && !changed ? state.barStableCycles + 1 : 0;
  const next: TerminalGateState = {
    lastKey: sample.contentKey,
    lastChangeAt,
    barStableCycles,
    seen: true,
  };

  const terminal =
    ready &&
    sample.len > 0 &&
    barStableCycles >= config.barConfirmCycles &&
    sample.now - lastChangeAt >= config.minStableMs;
  return { state: next, terminal };
}
function matchesThinkingStatusLabel(text: string, labels: readonly string[]): boolean {
  const trimmed = text.toLowerCase().replace(/\s+/g, " ").trim();
  // Completed summaries may have a heading prefix. Keep long answers out.
  return (
    labels.includes(trimmed) ||
    (trimmed.length <= 40 &&
      (trimmed.includes("thought for ") || trimmed.startsWith("pro thinking")))
  );
}

// Injected into the page, so keep this closure-free. A real answer can end
// with "Answer now". Only discard complete sequences of short UI labels.
export function isAnswerNowPlaceholderText(value: unknown): boolean {
  const candidate = value && typeof value === "object" && "text" in value ? value.text : value;
  const raw = typeof candidate === "string" ? candidate : "";
  const text = raw.toLowerCase().replace(/\s+/g, " ").trim();
  if (!text) return false;
  if (text === "chatgpt said:" || text === "chatgpt said") return true;
  if (text.length > 60) return false;
  // Match the longer "chatgpt said:" before its prefix.
  const chromeLabels = [
    "chatgpt said:",
    "chatgpt said",
    "file upload request",
    "pro thinking",
    "answer now",
  ];
  let rest = text;
  let sawOwner = false; // "pro thinking" / "chatgpt said"
  let sawGate = false; // "answer now" / "file upload request"
  while (rest.length > 0) {
    const matched = chromeLabels.find((label) => rest.startsWith(label));
    if (!matched) return false;
    if (matched === "answer now" || matched === "file upload request") sawGate = true;
    else sawOwner = true;
    rest = rest.slice(matched.length).replace(/^[\s:.,;|\u00b7\u2022-]+/, "");
  }
  return sawGate && sawOwner;
}

export function isAssistantTurnUiErrorText(value: unknown, retryVisible: boolean): boolean {
  if (typeof value !== "string") return false;
  const text = value.toLowerCase().replace(/\s+/g, " ").trim();
  // This terminal state can render without Retry. Restrict the rest to known UI chrome
  // so ordinary answers discussing the error are still valid responses.
  if (
    /^thinking failed[.!]?(?:\s+retry)?(?:\s+is this conversation helpful so far\??(?:\s+yes\s+no)?)?$/.test(
      text,
    )
  ) {
    return true;
  }
  if (!retryVisible) return false;
  return (
    /^no response from chatgpt[.!]?(?:\s+check your connection[.!]?)?(?:\s+retry)?$/.test(text) ||
    text.includes("something went wrong") ||
    text.includes("failed to generate") ||
    text.includes("try again later")
  );
}

export function buildAnswerNowPlaceholderPredicateJs(fnName: string): string {
  return `const ${fnName} = ${isAnswerNowPlaceholderText.toString()};`;
}

function buildActiveThinkingStatusPredicateJs(fnName: string): string {
  return `${buildStopButtonVisibilityPredicateJs("isStopControlVisible")}
  const matchesThinkingLabel = ${matchesThinkingStatusLabel.toString()};
  const ${fnName} = (snapshot) =>
    matchesThinkingLabel(String(snapshot?.text ?? ''), ${JSON.stringify(ACTIVE_THINKING_LABELS)}) &&
    isStopControlVisible();`;
}

export function matchesThinkingStatusLabelForTest(text: string): boolean {
  return matchesThinkingStatusLabel(text, ACTIVE_THINKING_LABELS);
}

export { buildActiveThinkingStatusPredicateJs as buildActiveThinkingStatusPredicateJsForTest };

export async function waitForAssistantResponse(
  Runtime: ChromeClient["Runtime"],
  timeoutMs: number,
  logger: BrowserLogger,
  minTurnIndex?: number,
  expectedConversationId?: string,
): Promise<AssistantAnswerSnapshot> {
  const start = Date.now();
  logger("Waiting for ChatGPT response");
  // Snapshot polling backs up the page observer if mutations stop arriving.
  const expression = buildResponseObserverExpression(
    timeoutMs,
    minTurnIndex,
    expectedConversationId,
  );
  const evaluationPromise = Runtime.evaluate({
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  const observer = evaluationPromise.then(
    (value) => ({ kind: "evaluation" as const, value }),
    (error: unknown) => ({ kind: "observerError" as const, error }),
  );
  const pollerAbort = new AbortController();
  const pollerPromise = pollAssistantCompletion(
    Runtime,
    timeoutMs,
    minTurnIndex,
    expectedConversationId,
    pollerAbort.signal,
    logger,
  ).then(
    (value) => ({ kind: "poll" as const, value }),
    (error: unknown) => ({ kind: "pollError" as const, error }),
  );

  const winner = await Promise.race([observer, pollerPromise]);
  if (winner.kind === "pollError" || winner.kind === "poll") {
    if (winner.kind === "poll" && winner.value)
      logger("Captured assistant response via snapshot watchdog");
    await terminateRuntimeExecution(Runtime);
    if (winner.kind === "pollError") throw winner.error;
    if (!winner.value) throw new Error(ASSISTANT_POLL_TIMEOUT_ERROR);
    return winner.value;
  }
  // Recovery shares the original deadline with the observer.
  const timeLeft = () => Math.max(0, timeoutMs - (Date.now() - start));
  const recover = () =>
    recoverAssistantResponse(Runtime, timeLeft(), logger, minTurnIndex, expectedConversationId);
  if (winner.kind === "observerError") {
    const recovered = await recover();
    if (recovered) return recovered;
    await logDomFailure(Runtime, logger, "assistant-response");
    throw winner.error ?? new Error("Failed to capture assistant response");
  }

  pollerAbort.abort();
  const evaluation = winner.value;
  if (!evaluation) {
    await logDomFailure(Runtime, logger, "assistant-response");
    throw new Error("Failed to capture assistant response");
  }

  const parsed = parseAssistantEvaluationResult(evaluation);
  if (!parsed) {
    const recovered = await recover();
    if (recovered) return recovered;
    const remainingMs = timeLeft();
    if (remainingMs > 0) {
      const polled = await Promise.race([pollerPromise, delay(remainingMs).then(() => null)]);
      if (polled?.kind === "poll" && polled.value) return polled.value;
    }
    await logDomFailure(Runtime, logger, "assistant-response");
    throw new Error("Unable to capture assistant response");
  }

  const refreshed = await refreshAssistantSnapshot(
    Runtime,
    parsed,
    logger,
    minTurnIndex,
    expectedConversationId,
  );
  const candidate = refreshed ?? parsed;
  if (isGeneratedImageAssistantAnswer(candidate)) {
    logger("Captured assistant generated image response");
    return candidate;
  }
  // The final answer can be shorter than the observed preamble.
  const remainingMs = timeLeft();
  if (remainingMs > 0) {
    logger("Confirming the capture is terminal (not a mid-stream/preamble capture)");
    const completed = await pollAssistantCompletion(
      Runtime,
      remainingMs,
      minTurnIndex,
      expectedConversationId,
    );
    if (completed) {
      return completed;
    }
  }
  await logDomFailure(Runtime, logger, "assistant-response-unconfirmed");
  const limit = remainingMs > 0 ? "timeout" : "the deadline";
  throw new Error(
    `assistant-response could not be confirmed complete before ${limit}; refusing to finalize a possibly-incomplete capture`,
  );
}

export async function readAssistantSnapshot(
  Runtime: Pick<ChromeClient["Runtime"], "evaluate">,
  minTurnIndex?: number,
  expectedConversationId?: string,
): Promise<AssistantSnapshot | null> {
  const { result } = await Runtime.evaluate({
    expression: buildAssistantSnapshotExpression(minTurnIndex, expectedConversationId),
    returnByValue: true,
  });
  const value = result?.value;
  if (value && typeof value === "object") {
    const snapshot = value as AssistantSnapshot;
    if (typeof minTurnIndex === "number" && Number.isFinite(minTurnIndex)) {
      if (typeof snapshot.turnIndex === "number" && snapshot.turnIndex < minTurnIndex) return null;
    }
    return snapshot;
  }
  return null;
}

export async function captureAssistantMarkdown(
  Runtime: ChromeClient["Runtime"],
  meta: { messageId?: string | null; turnId?: string | null },
  logger: BrowserLogger,
): Promise<string | null> {
  const { result } = await Runtime.evaluate({
    expression: buildCopyExpression(meta),
    returnByValue: true,
    awaitPromise: true,
  });
  if (result?.value?.success && typeof result.value.markdown === "string") {
    return result.value.fileCard
      ? result.value.markdown.replace(/:chatgpt-content-reference\{index="\d+"\}/g, "")
      : result.value.markdown;
  }
  const status = result?.value?.status;
  if (status && status !== "missing-button") {
    logger(`Copy button fallback status: ${status}`);
    await logDomFailure(Runtime, logger, "copy-markdown");
  }
  if (!status) {
    await logDomFailure(Runtime, logger, "copy-markdown");
  }
  return null;
}

export {
  buildAssistantExtractor as buildAssistantExtractorForTest,
  buildAssistantSnapshotExpression as buildAssistantSnapshotExpressionForTest,
  buildResponseObserverExpression as buildResponseObserverExpressionForTest,
  buildConversationDebugExpression as buildConversationDebugExpressionForTest,
};

export function buildMarkdownFallbackExtractorForTest(minTurnLiteral = "0"): string {
  return buildMarkdownFallbackExtractor(minTurnLiteral);
}

export function buildCopyExpressionForTest(
  meta: { messageId?: string | null; turnId?: string | null } = {},
): string {
  return buildCopyExpression(meta);
}

async function recoverAssistantResponse(
  Runtime: ChromeClient["Runtime"],
  timeoutMs: number,
  logger: BrowserLogger,
  minTurnIndex?: number,
  expectedConversationId?: string,
): Promise<AssistantAnswerSnapshot | null> {
  if (timeoutMs <= 0) return null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snapshot = await readAssistantSnapshot(Runtime, minTurnIndex, expectedConversationId);
    if (!normalizeAssistantSnapshot(snapshot)) {
      await delay(400);
      continue;
    }
    logger("Recovered a candidate response; confirming it is terminal before finalizing");
    const remainingMs = deadline - Date.now();
    if (remainingMs > 0) {
      const confirmed = await pollAssistantCompletion(
        Runtime,
        remainingMs,
        minTurnIndex,
        expectedConversationId,
      );
      if (confirmed) {
        logger("Recovered and confirmed assistant response via polling fallback");
        return confirmed;
      }
    }
    break;
  }
  await logConversationSnapshot(Runtime, logger).catch(() => undefined);
  return null;
}

function parseAssistantEvaluationResult({
  result,
}: Awaited<ReturnType<ChromeClient["Runtime"]["evaluate"]>>): AssistantAnswerSnapshot | null {
  const value: unknown = result.value;
  if (result.type === "object" && value && typeof value === "object" && "text" in value) {
    const snapshot = value as AssistantSnapshot;
    throwIfAssistantUiError(snapshot);
    const text = cleanAssistantText(String(value.text ?? ""));
    if (isAnswerNowPlaceholderText(text)) return null;
    return {
      text,
      html: typeof snapshot.html === "string" ? snapshot.html : undefined,
      meta: {
        turnId: typeof snapshot.turnId === "string" ? snapshot.turnId : undefined,
        messageId: typeof snapshot.messageId === "string" ? snapshot.messageId : undefined,
      },
    };
  }
  const text = typeof value === "string" ? cleanAssistantText(value) : "";
  return text && !isAnswerNowPlaceholderText(text) ? { text, html: undefined, meta: {} } : null;
}

async function refreshAssistantSnapshot(
  Runtime: ChromeClient["Runtime"],
  current: AssistantAnswerSnapshot,
  logger: BrowserLogger,
  minTurnIndex?: number,
  expectedConversationId?: string,
): Promise<AssistantAnswerSnapshot | null> {
  const deadline = Date.now() + 5_000;
  let best: AssistantAnswerSnapshot | null = null;
  let stableCycles = 0;
  const stableTarget = 3;
  while (Date.now() < deadline) {
    // The message ID may arrive after the answer text.
    const latestSnapshot = await readAssistantSnapshot(
      Runtime,
      minTurnIndex,
      expectedConversationId,
    ).catch(() => null);
    const latest = normalizeAssistantSnapshot(latestSnapshot);
    if (latest) {
      if (
        !best ||
        latest.text.length > best.text.length ||
        (!best.meta.messageId && latest.meta.messageId)
      ) {
        best = latest;
        stableCycles = 0;
      } else if (latest.text.trim() === best.text.trim()) {
        stableCycles += 1;
      }
    }
    if (best && stableCycles >= stableTarget) {
      break;
    }
    await delay(300);
  }
  if (!best) {
    return null;
  }
  const currentLength = cleanAssistantText(current.text).trim().length;
  const latestLength = best.text.length;
  const hasBetterId = !current.meta?.messageId && Boolean(best.meta.messageId);
  const isLonger = latestLength > currentLength;
  const hasDifferentText = best.text.trim() !== current.text.trim();
  if (isLonger || hasBetterId || hasDifferentText) {
    logger("Refreshed assistant response via latest snapshot");
    return best;
  }
  return null;
}

async function terminateRuntimeExecution(Runtime: ChromeClient["Runtime"]): Promise<void> {
  if (typeof Runtime.terminateExecution !== "function") {
    return;
  }
  try {
    await Runtime.terminateExecution();
  } catch {
    // ignore termination failures
  }
}

async function pollAssistantCompletion(
  Runtime: ChromeClient["Runtime"],
  timeoutMs: number,
  minTurnIndex?: number,
  expectedConversationId?: string,
  abortSignal?: AbortSignal,
  logger: BrowserLogger = () => {},
): Promise<AssistantAnswerSnapshot | null> {
  const watchdogDeadline = Date.now() + timeoutMs;
  let gate = createTerminalGateState(Date.now());
  let announcementGate: CompletionAnnouncementGateState = {
    turnKey: null,
    sawIncomplete: false,
  };
  while (Date.now() < watchdogDeadline) {
    if (abortSignal?.aborted) {
      return null;
    }
    const snapshot = await readAssistantSnapshot(Runtime, minTurnIndex, expectedConversationId);
    const normalized = normalizeAssistantSnapshot(snapshot);
    if (normalized) {
      // Generated-image answers stream no text and mount no action bar; accept immediately.
      if (isGeneratedImageAssistantAnswer(normalized)) {
        return normalized;
      }
      const turnIndex = typeof snapshot?.turnIndex === "number" ? snapshot.turnIndex : null;
      const turnKey =
        typeof minTurnIndex === "number" && turnIndex !== null && turnIndex >= minTurnIndex
          ? `${turnIndex}:${normalized.meta.messageId ?? normalized.meta.turnId ?? ""}`
          : null;
      const statusComplete = await readPageResponseCompleteStatus(Runtime);
      const announcement = advanceCompletionAnnouncementGate(
        announcementGate,
        turnKey,
        statusComplete,
      );
      announcementGate = announcement.state;
      const trackedComplete =
        turnIndex !== null && (await readTrackedCompletionAnnouncement(Runtime, turnIndex));
      const [stopVisible, barVisible, thinkingActivity] = await Promise.all([
        isStopButtonVisible(Runtime),
        isCompletionVisible(
          Runtime,
          normalized.meta,
          minTurnIndex,
          trackedComplete || announcement.accept,
        ),
        readThinkingActivity(Runtime),
      ]);
      const decision = classifyTurnTerminal(
        gate,
        {
          now: Date.now(),
          len: normalized.text.length,
          contentKey: `${normalized.meta.messageId ?? normalized.meta.turnId ?? ""}::${normalized.text}`,
          stopVisible,
          barVisible,
          strongThinkingActive: thinkingActivity.strong,
          thinkingKnown: thinkingActivity.known,
        },
        TERMINAL_GATE_CONFIG,
      );
      gate = decision.state;
      if (decision.terminal) {
        return normalized;
      }
    } else {
      await throwChatGptUiWarningIfPresent({
        Runtime,
        logger,
        runtime: {},
        stage: "assistant-wait",
        waitTarget: "the assistant",
      });
      // A rerender must not carry an old bar into the new turn.
      gate = createTerminalGateState(Date.now());
    }
    await delay(400);
  }
  return null;
}

async function isStopButtonVisible(Runtime: ChromeClient["Runtime"]): Promise<boolean> {
  try {
    const { result } = await Runtime.evaluate({
      expression: buildStopButtonVisibilityExpression(),
      returnByValue: true,
    });
    return Boolean(result?.value);
  } catch {
    return false;
  }
}

function buildStopButtonVisibilityExpression(): string {
  return `(() => {
    ${buildStopButtonVisibilityPredicateJs("isStopControlVisible")}
    return isStopControlVisible();
  })()`;
}

function buildStopButtonVisibilityPredicateJs(fnName: string): string {
  const selectorLiteral = JSON.stringify(STOP_CONTROL_SELECTOR);
  return `const ${fnName} = () => {
    const isVisible = (node) => {
      if (!(node instanceof HTMLElement)) return false;
      const rect = node.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return false;
      const style = window.getComputedStyle(node);
      return !(
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        (style.opacity !== '' && Number(style.opacity) === 0)
      );
    };
    return Array.from(document.querySelectorAll(${selectorLiteral})).some((node) => isVisible(node));
  };`;
}

export const buildStopButtonVisibilityExpressionForTest = buildStopButtonVisibilityExpression;

const ASSISTANT_TURN_PREDICATE = `const ASSISTANT_SELECTOR = '${ASSISTANT_ROLE_SELECTOR}';
    const isAssistantTurn = (node) => {
      if (!(node instanceof HTMLElement)) return false;
      const searchKey = (node.getAttribute('data-content-search-unit-key') || node.getAttribute('data-chatgpt-search-unit-key') || '').toLowerCase();
      if (searchKey.endsWith(':user')) return false;
      if (searchKey.endsWith(':assistant')) return true;
      const turnAttr = (node.getAttribute('data-turn') || node.dataset?.turn || '').toLowerCase();
      if (turnAttr === 'assistant') return true;
      const role = (node.getAttribute('data-message-author-role') || (node.getAttribute?.('data-content-search-unit-key') || node.getAttribute?.('data-chatgpt-search-unit-key'))?.split(':').at(-1) || node.dataset?.messageAuthorRole || '').toLowerCase();
      if (role === 'assistant') return true;
      const testId = (node.getAttribute('data-testid') || '').toLowerCase();
      if (testId.includes('assistant')) return true;
      return Boolean(node.querySelector(ASSISTANT_SELECTOR) || node.querySelector('[data-testid*="assistant"]'));
    };`;

function minimumTurnIndex(index?: number): number {
  return typeof index === "number" && Number.isFinite(index) && index >= 0 ? Math.floor(index) : -1;
}

// Legacy controls live inside the assistant turn. Current search-unit markup
// puts the finished-turn bar after the assistant unit in the same exchange.
function buildTurnActionLocatorJs(fnName: string): string {
  const unitLiteral = JSON.stringify(CONVERSATION_UNIT_SELECTOR);
  const exchangeLiteral = JSON.stringify(CONVERSATION_EXCHANGE_SELECTOR);
  return `const ${fnName} = (turn, inTurnSelector, besideSelector) => {
    const assistant = ${buildLastAssistantMessageExpression("turn")};
    const safe = control => !control.closest('[data-user-message-bubble], [data-content-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":user"], [data-message-author-role="user"], pre, code');
    const inside = Array.from((assistant || turn).querySelectorAll(inTurnSelector)).find(safe);
    if (inside) return inside;
    const exchange = assistant?.closest?.(${exchangeLiteral}) || turn;
    if (!exchange) return null;
    return Array.from(exchange.querySelectorAll(besideSelector)).find(
      (control) =>
        safe(control) && (control.closest(${unitLiteral}) === assistant ||
          (!control.closest(${unitLiteral}) && assistant && Boolean(assistant.compareDocumentPosition(control) & 4))),
    ) ?? null;
  };`;
}

function buildCompletionVisibilityExpression(
  meta: { turnId?: string | null; messageId?: string | null },
  minTurnIndex?: number,
  allowPageStatus = false,
): string {
  const expectedMessageId = meta.messageId ? JSON.stringify(meta.messageId) : "null";
  const expectedTurnId = meta.turnId ? JSON.stringify(meta.turnId) : "null";
  return `(() => {
    const EXPECTED_MESSAGE_ID = ${expectedMessageId};
    const EXPECTED_TURN_ID = ${expectedTurnId};
    const MIN_TURN_INDEX = ${minimumTurnIndex(minTurnIndex)};
    ${ASSISTANT_TURN_PREDICATE}
    ${buildTurnActionLocatorJs("findTurnAction")}

    const turns = ${buildConversationTurnListExpression()};
    let lastAssistantTurn = null;
    let lastAssistantIndex = -1;
    for (let i = turns.length - 1; i >= 0; i--) {
      if (isAssistantTurn(turns[i])) {
        lastAssistantTurn = turns[i];
        lastAssistantIndex = i;
        break;
      }
    }
    if (!lastAssistantTurn) return false;

    const hasExpectedIdentity = Boolean(EXPECTED_MESSAGE_ID || EXPECTED_TURN_ID);
    if (hasExpectedIdentity) {
      const identityNodes = [
        lastAssistantTurn,
        ...Array.from(lastAssistantTurn.querySelectorAll('[data-message-id], [data-testid], [data-content-search-unit-key], [data-chatgpt-search-unit-key], [data-turn-key]')),
      ];
      const identityMatches = identityNodes.some((node) =>
        (EXPECTED_MESSAGE_ID && (node.getAttribute?.('data-message-id') || node.getAttribute?.('data-chatgpt-selection-message-id') || node.getAttribute?.('data-chatgpt-search-message-ids')?.split(' ')[0] || node.getAttribute?.('data-content-search-unit-key') || node.getAttribute?.('data-chatgpt-search-unit-key')) === EXPECTED_MESSAGE_ID) ||
        (EXPECTED_TURN_ID && (node.getAttribute?.('data-turn-key') || node.getAttribute?.('data-testid')) === EXPECTED_TURN_ID),
      );
      if (!identityMatches) return false;
    } else if (MIN_TURN_INDEX < 0 || lastAssistantIndex < MIN_TURN_INDEX) {
      // Fallback/project snapshots without an identity may use the new-turn baseline, but an
      // uncorrelated persistent action bar from an older turn must never prove completion.
      return false;
    }

    if (${allowPageStatus}) return true;
    const finished = ${JSON.stringify(FINISHED_ACTIONS_SELECTOR)};
    if (findTurnAction(lastAssistantTurn, finished, finished)) return true;
    const assistantRoot = ${buildLastAssistantMessageExpression("lastAssistantTurn")};
    if (assistantRoot?.querySelector('button[aria-label="Download file"]:not(:disabled):not([aria-disabled="true"])') &&
        assistantRoot.querySelector('button[aria-label^="Open preview of "][aria-busy="false"]')) return true;
    const markdowns = lastAssistantTurn.querySelectorAll('.markdown');
    return Array.from(markdowns).some((node) => (node.textContent || '').trim() === 'Done');
  })()`;
}

async function isCompletionVisible(
  Runtime: ChromeClient["Runtime"],
  meta: {
    turnId?: string | null;
    messageId?: string | null;
    completionVisible?: boolean;
  },
  minTurnIndex?: number,
  allowPageStatus = false,
): Promise<boolean> {
  if (meta.completionVisible === true) return true;
  try {
    const { result } = await Runtime.evaluate({
      expression: buildCompletionVisibilityExpression(meta, minTurnIndex, allowPageStatus),
      returnByValue: true,
    });
    return Boolean(result?.value);
  } catch {
    return false;
  }
}

async function readPageResponseCompleteStatus(Runtime: ChromeClient["Runtime"]): Promise<boolean> {
  try {
    const { result } = await Runtime.evaluate({
      expression: `Array.from(document.querySelectorAll('[role="status"][aria-live="polite"]')).some((status) => ${JSON.stringify(RESPONSE_COMPLETE_ANNOUNCEMENTS)}.includes((status.textContent || '').trim()))`,
      returnByValue: true,
    });
    return result?.value === true;
  } catch {
    return false;
  }
}

async function readTrackedCompletionAnnouncement(
  Runtime: ChromeClient["Runtime"],
  turnIndex: number,
): Promise<boolean> {
  try {
    const { result } = await Runtime.evaluate({
      expression: buildReadCompletionAnnouncementExpression(turnIndex),
      returnByValue: true,
    });
    return result?.value === true;
  } catch {
    return false;
  }
}

export const buildCompletionVisibilityExpressionForTest = buildCompletionVisibilityExpression;

function normalizeAssistantSnapshot(snapshot: AssistantSnapshot | null): {
  text: string;
  html?: string;
  meta: {
    turnId?: string | null;
    messageId?: string | null;
    completionVisible?: boolean;
  };
} | null {
  throwIfAssistantUiError(snapshot);
  const text = snapshot?.text ? cleanAssistantText(snapshot.text) : "";
  if (!text.trim()) {
    return null;
  }
  const normalized = text.toLowerCase();
  if (isAnswerNowPlaceholderText(normalized)) {
    return null;
  }
  // Ignore user echo turns that can show up in project view fallbacks.
  if (normalized.startsWith("you said")) {
    return null;
  }
  return {
    text,
    html: snapshot?.html ?? undefined,
    meta: {
      turnId: snapshot?.turnId ?? undefined,
      messageId: snapshot?.messageId ?? undefined,
      ...(snapshot?.completionVisible === true ? { completionVisible: true } : {}),
    },
  };
}

export function throwIfAssistantUiError(snapshot: AssistantSnapshot | null): void {
  if (snapshot?.uiError !== "temporary_unavailable") return;
  throw new BrowserAutomationError("ChatGPT could not generate the submitted assistant turn.", {
    stage: "assistant-ui-error",
    code: "chatgpt-ui-warning",
    uiWarning: {
      type: "temporary_unavailable",
      message: "ChatGPT reported a generation failure for the submitted assistant turn.",
      source: "assistant-turn",
    },
  });
}

export function isGeneratedImageAssistantAnswer(
  answer: { text?: string | null; html?: string | null } | null | undefined,
): boolean {
  // Only the extractor's synthesized label is an image-only answer. Other text
  // can quote this file URL while the turn is still streaming.
  const text = typeof answer?.text === "string" ? answer.text.trim() : "";
  if (text !== "Generated image." && !/^Generated \d+ images\.$/.test(text)) {
    return false;
  }
  const html = typeof answer?.html === "string" ? answer.html : "";
  return html.includes("/backend-api/estuary/content?id=file_");
}

function buildAssistantSnapshotExpression(
  minTurnIndex?: number,
  expectedConversationId?: string,
): string {
  const expectedConversationLiteral =
    typeof expectedConversationId === "string" && expectedConversationId.trim().length > 0
      ? JSON.stringify(expectedConversationId.trim())
      : "null";
  return `(() => {
    const MIN_TURN_INDEX = ${minimumTurnIndex(minTurnIndex)};
    const EXPECTED_CONVERSATION_ID = ${expectedConversationLiteral};
    const currentHref = typeof location === 'object' && location.href ? location.href : '';
    const currentConversationId = currentHref.match(/\\/c\\/([a-zA-Z0-9-]+)/)?.[1] ?? null;
    if (
      EXPECTED_CONVERSATION_ID &&
      currentConversationId &&
      currentConversationId !== EXPECTED_CONVERSATION_ID
    ) {
      return null;
    }
    ${buildAssistantExtractor("extractAssistantTurn")}
    const extracted = extractAssistantTurn();
    ${buildAnswerNowPlaceholderPredicateJs("isPlaceholder")}
    ${buildActiveThinkingStatusPredicateJs("isActiveThinkingStatus")}
    if (
      extracted &&
      extracted.text &&
      !isPlaceholder(extracted) &&
      !isActiveThinkingStatus(extracted)
    ) {
      return extracted;
    }
    // Fallback for ChatGPT project view: answers can live outside conversation turns.
    const extractFallback = ${buildMarkdownFallbackExtractor("MIN_TURN_INDEX")};
    const fallback = extractFallback();
    if (fallback && !isPlaceholder(fallback) && !isActiveThinkingStatus(fallback)) {
      return fallback;
    }
    return null;
  })()`;
}

function buildResponseObserverExpression(
  timeoutMs: number,
  minTurnIndex?: number,
  expectedConversationId?: string,
): string {
  const expectedConversationLiteral =
    typeof expectedConversationId === "string" && expectedConversationId.trim().length > 0
      ? JSON.stringify(expectedConversationId.trim())
      : "null";
  return `(() => {
    const STOP_SELECTOR = ${JSON.stringify(STOP_CONTROL_SELECTOR)};
    const FINISHED_SELECTOR = '${FINISHED_ACTIONS_SELECTOR}';
    ${buildTurnActionLocatorJs("findTurnAction")}
    const EXPECTED_CONVERSATION_ID = ${expectedConversationLiteral};
    const currentConversationId = () => {
      const href = typeof location === 'object' && location.href ? location.href : '';
      return href.match(/\\/c\\/([a-zA-Z0-9-]+)/)?.[1] ?? null;
    };
    const matchesExpectedConversation = () => {
      if (!EXPECTED_CONVERSATION_ID) return true;
      const currentId = currentConversationId();
      return !currentId || currentId === EXPECTED_CONVERSATION_ID;
    };
    ${buildAnswerNowPlaceholderPredicateJs("isAnswerNowPlaceholder")}
    ${buildActiveThinkingStatusPredicateJs("isActiveThinkingStatus")}
    ${buildThinkingActivePredicateJs("isThinkingActiveNow")}

    ${ASSISTANT_TURN_PREDICATE}

    const MIN_TURN_INDEX = ${minimumTurnIndex(minTurnIndex)};
    ${buildAssistantExtractor("extractFromTurns")}
    const extractFromMarkdownFallback = ${buildMarkdownFallbackExtractor("MIN_TURN_INDEX")};

    const acceptSnapshot = (snapshot) => {
      if (!snapshot || isAnswerNowPlaceholder(snapshot) || isActiveThinkingStatus(snapshot)) return null;
      if (!matchesExpectedConversation()) return null;
      const index = typeof snapshot.turnIndex === 'number' ? snapshot.turnIndex : -1;
      return MIN_TURN_INDEX >= 0 && index < MIN_TURN_INDEX ? null : snapshot;
    };
    // Project conversations can render an answer outside the turn wrappers.
    const readCandidate = () =>
      acceptSnapshot(extractFromTurns()) ?? acceptSnapshot(extractFromMarkdownFallback());

    const captureViaObserver = () =>
      new Promise((resolve, reject) => {
        const deadline = Date.now() + ${timeoutMs};
        let timeoutId = null;
        let cleanedUp = false;
        let observer = null;

        const cleanup = () => {
          if (cleanedUp) return;
          cleanedUp = true;
          if (timeoutId) {
            clearTimeout(timeoutId);
            timeoutId = null;
          }
          if (observer) {
            try {
              observer.disconnect();
            } catch {
              // ignore disconnect errors
            }
            observer = null;
          }
        };

        const observerCallback = () => {
          if (cleanedUp) return;
          try {
            const extracted = readCandidate();
            if (extracted) {
              cleanup();
              resolve(extracted);
            } else if (Date.now() > deadline) {
              cleanup();
              reject(new Error('Response timeout'));
            }
          } catch (error) {
            cleanup();
            reject(error);
          }
        };

        observer = new MutationObserver(observerCallback);
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });

        timeoutId = setTimeout(() => {
          cleanup();
          reject(new Error('Response timeout'));
        }, ${timeoutMs});
      });

    const isLastAssistantTurnFinished = () => {
      const turns = ${buildConversationTurnListExpression()};
      let lastAssistantTurn = null;
      for (let i = turns.length - 1; i >= 0; i--) {
        if (isAssistantTurn(turns[i])) {
          lastAssistantTurn = turns[i];
          break;
        }
      }
      if (!lastAssistantTurn) return false;
      if (findTurnAction(lastAssistantTurn, FINISHED_SELECTOR, FINISHED_SELECTOR)) return true;
      const markdowns = lastAssistantTurn.querySelectorAll('.markdown');
      return Array.from(markdowns).some((n) => (n.textContent || '').trim() === 'Done');
    };

    const waitForSettle = async (snapshot) => {
      const imageOnlyText = String(snapshot?.text ?? '').trim();
      const imageOnlyLabel =
        imageOnlyText === 'Generated image.' || /^Generated \\d+ images\\.$/.test(imageOnlyText);
      if (
        imageOnlyLabel &&
        String(snapshot?.html ?? '').includes('/backend-api/estuary/content?id=file_')
      ) {
        return snapshot;
      }
      // Short answers can still be first tokens, and long streams can pause (#71).
      const initialLength = snapshot?.text?.length ?? 0;
      const shortAnswer = initialLength > 0 && initialLength < ${MIN_CONFIDENT_ANSWER_LENGTH};
      const mediumAnswer = initialLength >= ${MIN_CONFIDENT_ANSWER_LENGTH} && initialLength < 40;
      const longAnswer = initialLength >= 40 && initialLength < 500;
      const settleWindowMs = shortAnswer ? 12_000 : mediumAnswer ? 5_000 : longAnswer ? 8_000 : 10_000;
      const settleIntervalMs = 400;
      const deadline = Date.now() + settleWindowMs;
      let latest = snapshot;
      let lastLength = snapshot?.text?.length ?? 0;
      let stableCycles = 0;
      const stableTarget = shortAnswer ? 6 : mediumAnswer ? 3 : longAnswer ? 5 : 6;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, settleIntervalMs));
        const refreshed = readCandidate();
        const nextLength = refreshed?.text?.length ?? lastLength;
        if (refreshed && nextLength >= lastLength) {
          latest = refreshed;
        }
        if (nextLength > lastLength) {
          lastLength = nextLength;
          stableCycles = 0;
        } else {
          stableCycles += 1;
        }
        const stopVisible = Boolean(document.querySelector(STOP_SELECTOR));
        const finishedVisible = isLastAssistantTurnFinished();
        // A quiet preamble can precede a thinking phase.
        const thinkingActiveNow = isThinkingActiveNow();

        if (
          finishedVisible ||
          (!stopVisible && !thinkingActiveNow && stableCycles >= stableTarget)
        ) {
          break;
        }
      }
      return latest ?? snapshot;
    };

    const extracted = readCandidate();
    if (extracted) {
      return waitForSettle(extracted);
    }
    return captureViaObserver().then((payload) => waitForSettle(payload));
  })()`;
}

function buildAssistantExtractor(functionName: string): string {
  return `const ${functionName} = () => {
    ${buildClickDispatcher()}
    ${buildThinkingActivityDetailsPredicateJs("readRetryThinkingActivity")}
    const isAssistantTurnUiError = ${isAssistantTurnUiErrorText.toString()};
    ${ASSISTANT_TURN_PREDICATE}

    const expandCollapsibles = (root) => {
      const buttons = Array.from(root.querySelectorAll('button'));
      for (const button of buttons) {
        const label = (button.textContent || '').toLowerCase();
        const testid = (button.getAttribute('data-testid') || '').toLowerCase();
        if (
          label.includes('more') ||
          label.includes('expand') ||
          label.includes('show') ||
          testid.includes('markdown') ||
          testid.includes('toggle')
        ) {
          dispatchClickSequence(button);
        }
      }
    };

    const turns = ${buildConversationTurnListExpression()};
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const turn = turns[index];
      if (!isAssistantTurn(turn)) {
        continue;
      }
      const messageRoot = ${buildLastAssistantMessageExpression("turn")} ?? turn;
      expandCollapsibles(messageRoot);
      const preferred =
        (messageRoot.matches?.('.markdown') || messageRoot.matches?.('[data-message-content]') ? messageRoot : null) ||
        Array.from(messageRoot.querySelectorAll('[data-markdown-text-style="assistant-message"]'))
          .filter(node => node.getAttribute('data-markdown-text-tone') !== 'tertiary').at(-1) ||
        messageRoot.querySelector('.markdown') ||
        messageRoot.querySelector('[data-message-content]') ||
        messageRoot.querySelector('[data-testid*="message"]') ||
        messageRoot.querySelector('[data-testid*="assistant"]') ||
        messageRoot.querySelector('.prose') ||
        messageRoot.querySelector('[class*="MarkdownRoot"]') ||
        messageRoot.querySelector('[class*="markdown"]');
      const contentRoot = preferred ?? messageRoot;
      if (!contentRoot) {
        continue;
      }
      const innerText = contentRoot?.innerText ?? '';
      const textContent = contentRoot?.textContent ?? '';
      const fileNames = Array.from(messageRoot.querySelectorAll('button[aria-label^="Open preview of "][aria-busy="false"]'))
        .map(node => node.getAttribute('aria-label').slice('Open preview of '.length));
      const text = innerText.trim().length > 0 ? innerText : textContent.trim().length > 0 ? textContent : fileNames.join('\\n');
      const html = fileNames.length > 0 ? messageRoot.innerHTML : contentRoot?.innerHTML ?? '';
      const messageId = messageRoot.getAttribute('data-message-id') || messageRoot.getAttribute?.('data-chatgpt-selection-message-id') || messageRoot.getAttribute('data-chatgpt-search-message-ids')?.split(' ')[0] || messageRoot.getAttribute('data-content-search-unit-key') || messageRoot.getAttribute('data-chatgpt-search-unit-key');
      const turnId = turn.getAttribute('data-turn-key') || messageRoot.getAttribute('data-testid');
      const generatedImages = Array.from(messageRoot.querySelectorAll('img')).filter((img) =>
        String(img?.src || '').includes('/backend-api/estuary/content?id=file_')
      );
      const normalizedText = String(text || '').toLowerCase().replace(/\\s+/g, ' ').trim();
      const retryVisible = Array.from(turn.querySelectorAll('button, [role="button"]')).some((button) => {
        const label = String(button.innerText || button.textContent || button.getAttribute?.('aria-label') || '')
          .toLowerCase()
          .replace(/\\s+/g, ' ')
          .trim();
        if (label !== 'retry' || !(button instanceof HTMLElement)) return false;
        const rect = button.getBoundingClientRect();
        const style = window.getComputedStyle(button);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' &&
          !(style.opacity !== '' && Number(style.opacity) === 0);
      });
      if (isAssistantTurnUiError(text, retryVisible) && !readRetryThinkingActivity().strong) {
        return { text, html, messageId, turnId, turnIndex: index, uiError: 'temporary_unavailable' };
      }
      const imageOnlyChrome =
        !normalizedText ||
        normalizedText === 'edit' ||
        normalizedText === 'stopped thinking' ||
        normalizedText === 'stopped thinking edit' ||
        /^(?:reasoning\\s+|pro thinking\\s+)?thought for \\d+(?:\\.\\d+)?\\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)\\s+edit$/.test(normalizedText);
      if (generatedImages.length > 0 && imageOnlyChrome) {
        const label = generatedImages.length === 1 ? 'Generated image.' : \`Generated \${generatedImages.length} images.\`;
        return { text: label, html: messageRoot?.innerHTML ?? html, messageId, turnId, turnIndex: index };
      }
      if (text.trim()) {
        return { text, html, messageId, turnId, turnIndex: index };
      }
    }
    return null;
  };`;
}

function buildMarkdownFallbackExtractor(minTurnLiteral?: string): string {
  const turnIndexValue = minTurnLiteral
    ? `(${minTurnLiteral} >= 0 ? ${minTurnLiteral} : null)`
    : "null";
  return `(() => {
    const __minTurn = ${turnIndexValue};
    const roots = [
      document.querySelector('section[data-testid="screen-threadFlyOut"]'),
      document.querySelector('[data-testid="chat-thread"]'),
      document.querySelector('main'),
      document.querySelector('[role="main"]'),
    ].filter(Boolean);
    if (roots.length === 0) return null;
    const markdownSelector = '.markdown,[data-message-content],[data-testid*="message"],.prose,[class*="MarkdownRoot"],[class*="markdown"]';
    const isExcluded = (node) =>
      Boolean(
        node?.closest?.(
          'nav, aside, [data-testid*="sidebar"], [data-testid*="chat-history"], [data-testid*="composer"], form',
        ),
      );
    const scoreRoot = (node) => {
      const actions = node.querySelectorAll('${FINISHED_ACTIONS_SELECTOR}').length;
      const assistants = node.querySelectorAll(':is([data-message-author-role="assistant"], [data-content-search-unit-key$=":assistant"], [data-chatgpt-search-unit-key$=":assistant"]), [data-turn="assistant"]').length;
      const markdowns = node.querySelectorAll(markdownSelector).length;
      return actions * 10 + assistants * 5 + markdowns;
    };
    let root = roots[0];
    let bestScore = scoreRoot(root);
    for (let i = 1; i < roots.length; i += 1) {
      const candidate = roots[i];
      const score = scoreRoot(candidate);
      if (score > bestScore) {
        bestScore = score;
        root = candidate;
      }
    }
    if (!root) return null;
    const turnNodes = ${buildConversationTurnListExpression()};
    const hasTurns = turnNodes.length > 0;
    const resolveTurnIndex = (node) => {
      // Current ChatGPT DOM can return nested outer/inner turn containers.
      // The last containing node is the specific turn; the first is a wrapper
      // that also contains the user and falsely predates the submit baseline.
      for (let idx = turnNodes.length - 1; idx >= 0; idx -= 1) {
        const turn = turnNodes[idx];
        if (turn === node || turn.contains?.(node)) return idx;
      }
      return null;
    };
    const normalize = (value) => String(value || '').toLowerCase().replace(/\\s+/g, ' ').trim();
    const collectLastUser = (scope) => {
      if (!scope?.querySelectorAll) return null;
      const userTurns = Array.from(scope.querySelectorAll(':is([data-message-author-role="user"], [data-content-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":user"]), [data-turn="user"]'));
      return userTurns[userTurns.length - 1] ?? null;
    };
    const lastUser = collectLastUser(root) || collectLastUser(document);
    const userText = lastUser ? normalize(lastUser.innerText || lastUser.textContent || '') : '';
    const isAfterCurrentUser = (node) => {
      if (!lastUser || typeof lastUser.compareDocumentPosition !== 'function') return false;
      // Node.DOCUMENT_POSITION_FOLLOWING = 4. Use the numeric bit so the injected expression
      // also works in stripped browser test contexts without a global Node constructor.
      return Boolean(lastUser.compareDocumentPosition(node) & 4);
    };
    const isAfterMinTurn = (node) => {
      if (__minTurn === null) return true;
      if (!hasTurns) return isAfterCurrentUser(node);
      const idx = resolveTurnIndex(node);
      return idx !== null && idx >= __minTurn;
    };
    const isUserEcho = (text) => {
      if (!userText) return false;
      const normalized = normalize(text);
      if (!normalized) return false;
      return normalized === userText || normalized.startsWith(userText);
    };
    const messageRole = (node) =>
      (node.getAttribute('data-message-author-role') ||
       (node.getAttribute?.('data-content-search-unit-key') || node.getAttribute?.('data-chatgpt-search-unit-key'))?.split(':').at(-1) ||
       node.getAttribute('data-turn') || '').toLowerCase();
    const collectMarkdowns = (scope) => Array.from(scope.querySelectorAll(markdownSelector))
      .filter((node) => !isExcluded(node))
      .filter((node) => {
        const container = node.closest(':is([data-message-author-role], [data-content-search-unit-key], [data-chatgpt-search-unit-key]), [data-turn]');
        return !container || messageRole(container) !== 'user';
      });
    const markdowns = collectMarkdowns(root);
    if (markdowns.length === 0) return null;
    const actionButtons = Array.from(root.querySelectorAll('${FINISHED_ACTIONS_SELECTOR}'));
    const actionMarkdowns = [];
    for (const button of actionButtons) {
      const container =
        button.closest('${CONVERSATION_TURN_SELECTOR}') ||
        button.closest(':is([data-message-author-role="assistant"], [data-content-search-unit-key$=":assistant"], [data-chatgpt-search-unit-key$=":assistant"]), [data-turn="assistant"]') ||
        button.closest(':is([data-message-author-role], [data-content-search-unit-key], [data-chatgpt-search-unit-key]), [data-turn]') ||
        button.closest('[data-testid*="assistant"]');
      if (!container || container === root || container === document.body) continue;
      for (const node of collectMarkdowns(container)) actionMarkdowns.push(node);
    }
    const assistantMarkdowns = markdowns.filter((node) => {
      const container = node.closest(':is([data-message-author-role], [data-content-search-unit-key], [data-chatgpt-search-unit-key]), [data-turn], [data-testid*="assistant"]');
      if (!container) return false;
      if (messageRole(container) === 'assistant') return true;
      const testId = (container.getAttribute('data-testid') || '').toLowerCase();
      return testId.includes('assistant');
    });
    const hasAssistantIndicators = Boolean(
      root.querySelector('${FINISHED_ACTIONS_SELECTOR}') ||
        root.querySelector(':is([data-message-author-role="assistant"], [data-content-search-unit-key$=":assistant"], [data-chatgpt-search-unit-key$=":assistant"]), [data-turn="assistant"], [data-testid*="assistant"]'),
    );
    const allowMarkdownFallback = hasAssistantIndicators || hasTurns || Boolean(userText);
    const rawCandidates =
      actionMarkdowns.length > 0
        ? actionMarkdowns
        : assistantMarkdowns.length > 0
          ? assistantMarkdowns
          : allowMarkdownFallback
            ? markdowns
            : [];
    // Inline citation/code spans also have "markdown" in their class name.
    // Prefer the complete message root, otherwise the last inline span can be
    // mistaken for the full assistant answer (including during artifact saves).
    const blockCandidates = rawCandidates.filter((node) =>
      node.matches?.('.markdown,.prose,[data-message-content],[class*="MarkdownRoot"]'),
    );
    const candidates = blockCandidates.length > 0 ? blockCandidates : rawCandidates;
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const node = candidates[i];
      if (!node) continue;
      if (!isAfterMinTurn(node)) continue;
      const text = (node.innerText || node.textContent || '').trim();
      if (!text) continue;
      if (isUserEcho(text)) continue;
      const html = node.innerHTML ?? '';
      const turnIndex = resolveTurnIndex(node);
      return {
        text,
        html,
        messageId: null,
        turnId: null,
        turnIndex,
        completionVisible: actionMarkdowns.includes(node),
      };
    }
    return null;
  })`;
}

function buildCopyExpression(meta: { messageId?: string | null; turnId?: string | null }): string {
  return `(() => {
    ${buildClickDispatcher()}
    const BUTTON_SELECTOR = '${COPY_BUTTON_SELECTOR}';
    const lastCopyButton = (node) => node ? Array.from(node.querySelectorAll(BUTTON_SELECTOR)).at(-1) : null;
    const TIMEOUT_MS = 10000;

    const locateButton = () => {
      const hint = ${JSON.stringify(meta ?? {})};
      if (hint?.messageId) {
        const node = Array.from(document.querySelectorAll('[data-message-id], [data-content-search-unit-key], [data-chatgpt-search-message-ids]')).find(node => (node.getAttribute('data-message-id') || node.getAttribute('data-chatgpt-search-message-ids')?.split(' ')[0] || node.getAttribute('data-content-search-unit-key')) === hint.messageId)?.closest('[data-turn-key]') || Array.from(document.querySelectorAll('[data-message-id]')).find(node => node.getAttribute('data-message-id') === hint.messageId);
        const button = lastCopyButton(node);
        if (button) {
          return button;
        }
      }
      if (hint?.turnId) {
        const node = Array.from(document.querySelectorAll('[data-turn-key], [data-testid]')).find(node => (node.getAttribute('data-turn-key') || node.getAttribute('data-testid')) === hint.turnId);
        const button = lastCopyButton(node);
        if (button) {
          return button;
        }
      }
      const CONVERSATION_SELECTOR = ${JSON.stringify(CONVERSATION_TURN_SELECTOR)};
      ${ASSISTANT_TURN_PREDICATE}
      ${buildTurnActionLocatorJs("findTurnAction")}
      const turns = ${buildConversationTurnListExpression()};
      const lastAssistantTurn = [...turns].reverse().find((turn) => isAssistantTurn(turn));
      const actionBarButton = lastAssistantTurn
        ? findTurnAction(lastAssistantTurn, BUTTON_SELECTOR, ${JSON.stringify(ACTION_BAR_COPY_BUTTON_SELECTOR)})
        : null;
      if (actionBarButton) return actionBarButton;
      // Never copy an earlier exchange while the current search unit is still streaming.
      if (lastAssistantTurn?.matches?.(${JSON.stringify(CONVERSATION_EXCHANGE_SELECTOR + ", " + CONVERSATION_UNIT_SELECTOR)})) return null;
      for (let i = turns.length - 1; i >= 0; i -= 1) {
        const turn = turns[i];
        if (!isAssistantTurn(turn)) continue;
        const button = turn.querySelector(BUTTON_SELECTOR);
        if (button) {
          return button;
        }
      }
      const all = Array.from(document.querySelectorAll(BUTTON_SELECTOR));
      for (let i = all.length - 1; i >= 0; i -= 1) {
        const button = all[i];
        const turn = button?.closest?.(CONVERSATION_SELECTOR);
        if (turn && isAssistantTurn(turn)) {
          return button;
        }
      }
      return null;
    };

    const interceptClipboard = () => {
      const clipboard = navigator.clipboard;
      const state = { text: '', updatedAt: 0 };
      if (!clipboard) {
        return { state, restore: () => {} };
      }
      const originalWriteText = clipboard.writeText;
      const originalWrite = clipboard.write;
      clipboard.writeText = (value) => {
        state.text = typeof value === 'string' ? value : '';
        state.updatedAt = Date.now();
        return Promise.resolve();
      };
      clipboard.write = async (items) => {
        try {
          const list = Array.isArray(items) ? items : items ? [items] : [];
          for (const item of list) {
            if (!item) continue;
            const types = Array.isArray(item.types) ? item.types : [];
            if (types.includes('text/plain') && typeof item.getType === 'function') {
              const blob = await item.getType('text/plain');
              const text = await blob.text();
              state.text = text ?? '';
              state.updatedAt = Date.now();
              break;
            }
          }
        } catch {
          state.text = '';
          state.updatedAt = Date.now();
        }
        return Promise.resolve();
      };
      return {
        state,
        restore: () => {
          clipboard.writeText = originalWriteText;
          clipboard.write = originalWrite;
        },
      };
    };

    return new Promise((resolve) => {
      const deadline = Date.now() + TIMEOUT_MS;
      const waitForButton = () => {
        const button = locateButton();
        if (button) {
          const interception = interceptClipboard();
          let settled = false;
          let pollId = null;
          let timeoutId = null;
          const finish = (payload) => {
            if (settled) {
              return;
            }
            settled = true;
            if (pollId) {
              clearInterval(pollId);
            }
            if (timeoutId) {
              clearTimeout(timeoutId);
            }
            button.removeEventListener('copy', maybeFinish, true);
            interception.restore?.();
            resolve(payload);
          };

          const readIntercepted = () => {
            const markdown = interception.state.text ?? '';
            const updatedAt = interception.state.updatedAt ?? 0;
            return { success: Boolean(markdown.trim()), markdown, updatedAt,
              fileCard: Boolean((${buildLastAssistantMessageExpression(`button.closest(${JSON.stringify(CONVERSATION_TURN_SELECTOR)})`)})?.querySelector('button[aria-label="Download file"]')) };
          };

          let lastText = '';
          let stableTicks = 0;
          const requiredStableTicks = 3;
          const requiredStableMs = 250;
          const maybeFinish = () => {
            const payload = readIntercepted();
            if (!payload.success) return;
            if (payload.markdown !== lastText) {
              lastText = payload.markdown;
              stableTicks = 0;
              return;
            }
            stableTicks += 1;
            const ageMs = Date.now() - (payload.updatedAt || 0);
            if (stableTicks >= requiredStableTicks && ageMs >= requiredStableMs) {
              finish(payload);
            }
          };

          button.addEventListener('copy', maybeFinish, true);
          button.scrollIntoView({ block: 'center', behavior: 'instant' });
          dispatchClickSequence(button);
          pollId = setInterval(maybeFinish, 120);
          timeoutId = setTimeout(() => {
            finish({ success: false, status: 'timeout' });
          }, TIMEOUT_MS);
          return;
        }
        if (Date.now() > deadline) {
          resolve({ success: false, status: 'missing-button' });
          return;
        }
        setTimeout(waitForButton, 120);
      };

      waitForButton();
    });
  })()`;
}

interface AssistantSnapshot {
  text?: string;
  html?: string;
  messageId?: string | null;
  turnId?: string | null;
  turnIndex?: number | null;
  completionVisible?: boolean;
  uiError?: "temporary_unavailable";
}

const LANGUAGE_TAGS = new Set([
  "copy code",
  "markdown",
  "bash",
  "sh",
  "shell",
  "javascript",
  "typescript",
  "ts",
  "js",
  "yaml",
  "json",
  "python",
  "py",
  "go",
  "java",
  "c",
  "c++",
  "cpp",
  "c#",
  "php",
  "ruby",
  "rust",
  "swift",
  "kotlin",
  "html",
  "css",
  "sql",
  "text",
]);

function cleanAssistantText(text: string): string {
  const normalized = text.replace(/\u00a0/g, " ");
  const lines = normalized.split(/\r?\n/);
  return lines
    .filter((line) => !LANGUAGE_TAGS.has(line.trim().toLowerCase()))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
