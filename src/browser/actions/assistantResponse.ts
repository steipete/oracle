import type { ChromeClient, BrowserLogger } from "../types.js";
import {
  ACTION_BAR_COPY_BUTTON_SELECTOR,
  ANSWER_SELECTORS,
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
// Still used by the in-page settle heuristic's length buckets (see buildResponseObserverExpression).
const MIN_CONFIDENT_ANSWER_LENGTH = 16;

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

// Terminal-completion gate. A turn is finalized only on POSITIVE proof it is done — never on
// the mere "stop control absent + text stable" inference, which a settled GPT-5.5 Pro preamble
// satisfies during the brief gap before it enters its thinking/tool phase.
// The finished-action bar must be present for barConfirmCycles consecutive stable cycles. This
// debounces the transient mid-thinking action-bar flash, binds completion to the sampled turn,
// and never treats elapsed quiet as proof: selector drift fails closed instead of finalizing a
// stable preamble. Tunable via env for live calibration without a rebuild.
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
  // A fingerprint of the current answer (its text, ideally plus turn/message identity). ANY
  // change (not just a length increase) is treated as the turn still moving: an equal-length
  // or shorter rewrite, or a preamble replaced by the answer, resets the stability clocks.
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

// Pure, unit-testable per-cycle classifier. Feed it one sample every poll; when it returns
// terminal:true the capture is proven complete and safe to finalize.
export function classifyTurnTerminal(
  state: TerminalGateState,
  sample: TerminalSample,
  config: TerminalGateConfig,
): { state: TerminalGateState; terminal: boolean } {
  const changed = !state.seen || sample.contentKey !== state.lastKey;
  const lastChangeAt = changed ? sample.now : state.lastChangeAt;
  // proofA debounce: weak/stale sidecar evidence may be overridden, but strong live activity
  // must reset the debounce. A failed thinking read is not idle, so it resets too. The
  // debounce also resets on ANY content change so a bar that appears while the answer is
  // still rendering (the transient-bar / first-tokens race) cannot finalize.
  const thinkingKnown = sample.thinkingKnown;
  const barStableCycles =
    sample.barVisible &&
    !sample.stopVisible &&
    !sample.strongThinkingActive &&
    thinkingKnown &&
    !changed
      ? state.barStableCycles + 1
      : 0;
  const next: TerminalGateState = {
    lastKey: sample.contentKey,
    lastChangeAt,
    barStableCycles,
    seen: true,
  };

  let terminal = false;
  if (!sample.stopVisible && sample.len > 0) {
    const stableMs = sample.now - lastChangeAt;
    // Debounced action bar AND content stable for a minimum time. The time-stability
    // requirement guards the documented race where finished-action controls surface while only
    // the first tokens have rendered. Weak sidecar evidence cannot hang a finished turn, but
    // strong live activity or a failed thinking read vetoes this proof and restarts its debounce.
    terminal =
      sample.barVisible &&
      !sample.strongThinkingActive &&
      thinkingKnown &&
      barStableCycles >= config.barConfirmCycles &&
      stableMs >= config.minStableMs;
  }
  return { state: next, terminal };
}
const THINKING_STATUS_LABELS = [
  "thinking",
  "pro thinking",
  "thinking longer for a better answer",
  "reasoning",
  "finalizing answer",
  "finalizing",
  "analyzing",
  "researching",
  "working on it",
  "working",
  "planning",
  "searching the web",
  "searching",
  "reading",
];

function matchesThinkingStatusLabel(trimmed: string): boolean {
  if (!trimmed) return false;
  if (THINKING_STATUS_LABELS.includes(trimmed)) return true;
  // includes, not startsWith: the completed summary can carry a heading prefix
  // ("Reasoning Thought for 12s"); the length cap keeps real answers out.
  if (trimmed.includes("thought for ") && trimmed.length <= 40) return true;
  return trimmed.startsWith("pro thinking") && trimmed.length <= 40;
}

// Single source of truth for the "Answer now" placeholder test.
//
// This function is ALSO injected verbatim into page expressions via
// buildAnswerNowPlaceholderPredicateJs (it is stringified with
// Function.prototype.toString), so it MUST stay closure-free: no imports, no module
// constants, no helpers. Anything it references must be declared inside its own body
// or it will throw a ReferenceError inside the renderer.
//
// Learned the hard way: ChatGPT's Pro UI keeps the "Answer now" skip-ahead control
// mounted for the whole reasoning phase, so a bare `text.includes('answer now')` test
// matched real answers that merely ended with that chrome and discarded them wholesale
// at every extraction layer. A placeholder is short UI furniture, so this matches the
// WHOLE trimmed string against known chrome labels behind a length cap, the way the
// sibling predicates in this file already do.
//
// The cap is 60, taken from isActiveLabel in ./thinkingStatus.ts rather than the 40 used
// by matchesThinkingStatusLabel above: 40 bounds a single status label, while the longest
// genuine placeholder here is the composite
// "chatgpt said: file upload request pro thinking answer now" (57 chars), which a 40 cap
// would wrongly let through.
export function isAnswerNowPlaceholderText(value: unknown): boolean {
  let raw = "";
  if (typeof value === "string") {
    raw = value;
  } else if (value && typeof value === "object" && "text" in value) {
    const candidate = (value as { text?: unknown }).text;
    if (typeof candidate === "string") raw = candidate;
  }
  const text = raw.toLowerCase().replace(/\s+/g, " ").trim();
  if (!text) return false;
  if (text === "chatgpt said:" || text === "chatgpt said") return true;
  if (text.length > 60) return false;
  // Whole-string match: consume the text left to right, longest chrome label first.
  // Any residue means real content is present, so this is an answer, not a placeholder.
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
    let matched = "";
    for (const label of chromeLabels) {
      if (label.length > matched.length && rest.startsWith(label)) matched = label;
    }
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

// Exported: the two page expressions below and the tests all consume this one builder,
// so the predicate cannot drift between the node side and the renderer.
export function buildAnswerNowPlaceholderPredicateJs(fnName: string): string {
  // Inject the node-side definition itself so a correction can never land in only one
  // copy. `const x = function name(){}` is a valid expression, so the exported
  // declaration stringifies straight into the page expression.
  return `const ${fnName} = ${isAnswerNowPlaceholderText.toString()};`;
}

function buildActiveThinkingStatusPredicateJs(fnName: string): string {
  const labelsLiteral = JSON.stringify(THINKING_STATUS_LABELS);
  return `${buildStopButtonVisibilityPredicateJs("isStopControlVisible")}
  const ${fnName} = (snapshot) => {
    const normalized = String(snapshot?.text ?? '').toLowerCase().replace(/\\s+/g, ' ').trim();
    if (!normalized) return false;
    const labels = ${labelsLiteral};
    const matches =
      labels.includes(normalized) ||
      (normalized.includes('thought for ') && normalized.length <= 40) ||
      (normalized.startsWith('pro thinking') && normalized.length <= 40);
    return matches && isStopControlVisible();
  };`;
}

export function matchesThinkingStatusLabelForTest(text: string): boolean {
  return matchesThinkingStatusLabel(text.toLowerCase().replace(/\s+/g, " ").trim());
}

export function buildActiveThinkingStatusPredicateJsForTest(fnName: string): string {
  return buildActiveThinkingStatusPredicateJs(fnName);
}

export async function waitForAssistantResponse(
  Runtime: ChromeClient["Runtime"],
  timeoutMs: number,
  logger: BrowserLogger,
  minTurnIndex?: number,
  expectedConversationId?: string,
): Promise<{
  text: string;
  html?: string;
  meta: { turnId?: string | null; messageId?: string | null };
}> {
  const start = Date.now();
  logger("Waiting for ChatGPT response");
  // Learned: two paths are needed:
  // 1) DOM observer (fast when mutations fire),
  // 2) snapshot poller (fallback when observers miss or JS stalls).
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
  const raceReadyEvaluation = evaluationPromise.then(
    (value) => ({ kind: "evaluation" as const, value }),
    (error) => {
      throw { source: "evaluation" as const, error };
    },
  );
  // Use AbortController to stop the poller when the evaluation wins the race,
  // preventing abandoned polling loops from consuming resources.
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
    (error) => {
      throw { source: "poll" as const, error };
    },
  );

  let evaluation: Awaited<ReturnType<ChromeClient["Runtime"]["evaluate"]>> | null = null;
  try {
    const winner = await Promise.race([raceReadyEvaluation, pollerPromise]);
    if (winner.kind === "poll") {
      if (!winner.value) {
        throw { source: "poll" as const, error: new Error(ASSISTANT_POLL_TIMEOUT_ERROR) };
      }
      logger("Captured assistant response via snapshot watchdog");
      evaluationPromise.catch(() => undefined);
      await terminateRuntimeExecution(Runtime);
      return winner.value;
    }
    // Evaluation won - abort the poller to prevent it from running until timeout
    pollerAbort.abort();
    evaluation = winner.value;
  } catch (wrappedError) {
    if (
      wrappedError &&
      typeof wrappedError === "object" &&
      "source" in wrappedError &&
      "error" in wrappedError
    ) {
      const { source, error } = wrappedError as { source: string; error: unknown };
      if (
        source === "poll" &&
        error instanceof Error &&
        error.message === ASSISTANT_POLL_TIMEOUT_ERROR
      ) {
        evaluationPromise.catch(() => undefined);
        await terminateRuntimeExecution(Runtime);
        throw error;
      } else if (source === "poll") {
        evaluationPromise.catch(() => undefined);
        await terminateRuntimeExecution(Runtime);
        throw error;
      } else if (source === "evaluation") {
        // The in-page observer already spent part of timeoutMs. Passing it
        // again starts a second full wait.
        const remainingMs = Math.max(0, timeoutMs - (Date.now() - start));
        const recovered = await recoverAssistantResponse(
          Runtime,
          remainingMs,
          logger,
          minTurnIndex,
          expectedConversationId,
        );
        if (recovered) {
          return recovered;
        }
        await logDomFailure(Runtime, logger, "assistant-response");
        throw error ?? new Error("Failed to capture assistant response");
      }
    } else {
      throw wrappedError;
    }
  }

  if (!evaluation) {
    await logDomFailure(Runtime, logger, "assistant-response");
    throw new Error("Failed to capture assistant response");
  }

  const parsed = await parseAssistantEvaluationResult(Runtime, evaluation, logger);
  if (!parsed) {
    let remainingMs = Math.max(0, timeoutMs - (Date.now() - start));
    if (remainingMs > 0) {
      const recovered = await recoverAssistantResponse(
        Runtime,
        remainingMs,
        logger,
        minTurnIndex,
        expectedConversationId,
      );
      if (recovered) {
        return recovered;
      }
      remainingMs = Math.max(0, timeoutMs - (Date.now() - start));
      if (remainingMs > 0) {
        const polled = await Promise.race([
          pollerPromise.catch(() => null),
          delay(remainingMs).then(() => null),
        ]);
        if (polled && polled.kind === "poll" && polled.value) {
          return polled.value;
        }
      }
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
  // The observer/refresh path can race ahead of true completion: a settled GPT-5.5 Pro
  // preamble (or any mid-stream capture) looks done for a moment before the reasoning/tool
  // phase begins. Re-confirm EVERY captured text through the terminal-only poller, which
  // finalizes only on positive proof (a debounced action bar, or a quiet window with no
  // active thinking). We deliberately drop the old ">= candidate length" acceptance: the
  // poller is turn-scoped (minTurnIndex), so whatever it proves terminal is the right turn,
  // even when the real answer is shorter than a verbose preamble.
  const elapsedMs = Date.now() - start;
  const remainingMs = Math.max(0, timeoutMs - elapsedMs);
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
    // Could not prove completion within the budget: refuse rather than finalize a possibly
    // incomplete capture. A clean, fast failure is recoverable (retry/salvage) and never
    // ships a preamble as if it were the answer.
    await logDomFailure(Runtime, logger, "assistant-response-unconfirmed");
    throw new Error(
      "assistant-response could not be confirmed complete before timeout; refusing to finalize a possibly-incomplete capture",
    );
  }

  // Budget already exhausted before we could confirm: refuse rather than fall through and ship
  // an unconfirmed capture. A settled preamble that arrived near the deadline must not be
  // finalized just because there was no time left to prove it terminal.
  await logDomFailure(Runtime, logger, "assistant-response-unconfirmed");
  throw new Error(
    "assistant-response could not be confirmed complete before the deadline; refusing to finalize a possibly-incomplete capture",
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
      const turnIndex = typeof snapshot.turnIndex === "number" ? snapshot.turnIndex : null;
      if (turnIndex === null) {
        return snapshot;
      }
      if (turnIndex < minTurnIndex) {
        return null;
      }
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

export function buildAssistantExtractorForTest(name: string): string {
  return buildAssistantExtractor(name);
}

export function buildAssistantSnapshotExpressionForTest(
  minTurnIndex?: number,
  expectedConversationId?: string,
): string {
  return buildAssistantSnapshotExpression(minTurnIndex, expectedConversationId);
}
export function buildResponseObserverExpressionForTest(
  timeoutMs: number,
  minTurnIndex?: number,
  expectedConversationId?: string,
): string {
  return buildResponseObserverExpression(timeoutMs, minTurnIndex, expectedConversationId);
}

export function buildConversationDebugExpressionForTest(): string {
  return buildConversationDebugExpression();
}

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
): Promise<{
  text: string;
  html?: string;
  meta: { turnId?: string | null; messageId?: string | null };
} | null> {
  const recoveryTimeoutMs = Math.max(0, timeoutMs);
  if (recoveryTimeoutMs === 0) {
    return null;
  }
  const recoveryStartedAt = Date.now();
  const recovered = await waitForCondition(
    async () => {
      const snapshot = await readAssistantSnapshot(Runtime, minTurnIndex, expectedConversationId);
      return normalizeAssistantSnapshot(snapshot);
    },
    recoveryTimeoutMs,
    400,
  );
  if (recovered) {
    // Route EVERY recovered snapshot through the terminal-only poller (not just short ones):
    // a recovered long preamble is exactly the raw-return bug this gate exists to prevent.
    logger("Recovered a candidate response; confirming it is terminal before finalizing");
    const remainingMs = Math.max(0, recoveryTimeoutMs - (Date.now() - recoveryStartedAt));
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
      // Unconfirmable within budget: refuse (return null) so the caller fails fast instead
      // of finalizing a possibly-incomplete recovered capture.
      await logConversationSnapshot(Runtime, logger).catch(() => undefined);
      return null;
    }
    // No confirmation time left: refuse rather than return the unconfirmed recovered snapshot
    // (returning it raw would reopen the recovered-long-preamble leak this gate closes).
    await logConversationSnapshot(Runtime, logger).catch(() => undefined);
    return null;
  }
  await logConversationSnapshot(Runtime, logger).catch(() => undefined);
  return null;
}

async function parseAssistantEvaluationResult(
  _Runtime: ChromeClient["Runtime"],
  evaluation: Awaited<ReturnType<ChromeClient["Runtime"]["evaluate"]>>,
  _logger: BrowserLogger,
): Promise<{
  text: string;
  html?: string;
  meta: { turnId?: string | null; messageId?: string | null };
} | null> {
  const { result } = evaluation;
  if (
    result.type === "object" &&
    result.value &&
    typeof result.value === "object" &&
    "text" in result.value
  ) {
    throwIfAssistantUiError(result.value as AssistantSnapshot);
    const html =
      typeof (result.value as { html?: unknown }).html === "string"
        ? ((result.value as { html?: string }).html ?? undefined)
        : undefined;
    const turnId =
      typeof (result.value as { turnId?: unknown }).turnId === "string"
        ? ((result.value as { turnId?: string }).turnId ?? undefined)
        : undefined;
    const messageId =
      typeof (result.value as { messageId?: unknown }).messageId === "string"
        ? ((result.value as { messageId?: string }).messageId ?? undefined)
        : undefined;
    const text = cleanAssistantText(String((result.value as { text: unknown }).text ?? ""));
    const normalized = text.toLowerCase();
    if (isAnswerNowPlaceholderText(normalized)) {
      return null;
    }
    return { text, html, meta: { turnId, messageId } };
  }
  const fallbackText =
    typeof result.value === "string" ? cleanAssistantText(result.value as string) : "";
  if (!fallbackText) {
    return null;
  }
  if (isAnswerNowPlaceholderText(fallbackText.toLowerCase())) {
    return null;
  }
  return { text: fallbackText, html: undefined, meta: {} };
}

async function refreshAssistantSnapshot(
  Runtime: ChromeClient["Runtime"],
  current: {
    text: string;
    html?: string;
    meta: { turnId?: string | null; messageId?: string | null };
  },
  logger: BrowserLogger,
  minTurnIndex?: number,
  expectedConversationId?: string,
): Promise<{
  text: string;
  html?: string;
  meta: { turnId?: string | null; messageId?: string | null };
} | null> {
  const deadline = Date.now() + 5_000;
  let best: {
    text: string;
    html?: string;
    meta: { turnId?: string | null; messageId?: string | null };
  } | null = null;
  let stableCycles = 0;
  const stableTarget = 3;
  while (Date.now() < deadline) {
    // Learned: short/fast answers can race; poll a few extra cycles to pick up messageId + full text.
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
): Promise<{
  text: string;
  html?: string;
  meta: { turnId?: string | null; messageId?: string | null };
} | null> {
  const watchdogDeadline = Date.now() + timeoutMs;
  let gate = createTerminalGateState(Date.now());
  let announcementGate: CompletionAnnouncementGateState = {
    turnKey: null,
    sawIncomplete: false,
  };
  while (Date.now() < watchdogDeadline) {
    // Check abort signal to stop polling when another path won the race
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
          // Fingerprint = turn/message identity + the full text, so a same-length rewrite, a
          // shorter final answer replacing a longer preamble, or a new turn all count as change.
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
      // The turn disappeared/reset (navigation, re-render): restart the gate so a stale
      // action-bar debounce cannot carry over onto a fresh turn.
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

// Legacy controls live inside the assistant turn. Current search-unit markup
// puts the finished-turn bar after the assistant unit in the same exchange.
function buildTurnActionLocatorJs(fnName: string): string {
  const unitLiteral = JSON.stringify(CONVERSATION_UNIT_SELECTOR);
  const exchangeLiteral = JSON.stringify(CONVERSATION_EXCHANGE_SELECTOR);
  return `const ${fnName} = (turn, inTurnSelector, besideSelector) => {
    const assistant = ${buildLastAssistantMessageExpression("turn")};
    const safe = control => !control.closest('[data-user-message-bubble], [data-content-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":user"], [data-message-author-role="user"], pre, code');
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
  const minTurnLiteral =
    typeof minTurnIndex === "number" && Number.isFinite(minTurnIndex) && minTurnIndex >= 0
      ? Math.floor(minTurnIndex)
      : -1;
  return `(() => {
    const EXPECTED_MESSAGE_ID = ${expectedMessageId};
    const EXPECTED_TURN_ID = ${expectedTurnId};
    const MIN_TURN_INDEX = ${minTurnLiteral};
    // Find the LAST assistant turn to check completion status. Must match the same logic as
    // buildAssistantExtractor, then correlate the controls to the sampled response.
    const ASSISTANT_SELECTOR = '${ASSISTANT_ROLE_SELECTOR}';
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
    };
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
  if (hasScopedCompletionProof(meta)) return true;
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

export function hasScopedCompletionProof(meta: { completionVisible?: boolean }): boolean {
  return meta.completionVisible === true;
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
  // "Pro thinking" often renders a placeholder turn containing an "Answer now" gate.
  // Treat it as incomplete so browser mode keeps waiting for the real assistant text.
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

async function waitForCondition<T>(
  getter: () => Promise<T | null>,
  timeoutMs: number,
  pollIntervalMs = 400,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await getter();
    if (value) {
      return value;
    }
    await delay(pollIntervalMs);
  }
  return null;
}

function buildAssistantSnapshotExpression(
  minTurnIndex?: number,
  expectedConversationId?: string,
): string {
  const minTurnLiteral =
    typeof minTurnIndex === "number" && Number.isFinite(minTurnIndex) && minTurnIndex >= 0
      ? Math.floor(minTurnIndex)
      : -1;
  const expectedConversationLiteral =
    typeof expectedConversationId === "string" && expectedConversationId.trim().length > 0
      ? JSON.stringify(expectedConversationId.trim())
      : "null";
  return `(() => {
    const MIN_TURN_INDEX = ${minTurnLiteral};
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
    // Learned: the default turn DOM misses project view; keep a fallback extractor.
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
  const selectorsLiteral = JSON.stringify(ANSWER_SELECTORS);
  const assistantLiteral = JSON.stringify(ASSISTANT_ROLE_SELECTOR);
  const minTurnLiteral =
    typeof minTurnIndex === "number" && Number.isFinite(minTurnIndex) && minTurnIndex >= 0
      ? Math.floor(minTurnIndex)
      : -1;
  const expectedConversationLiteral =
    typeof expectedConversationId === "string" && expectedConversationId.trim().length > 0
      ? JSON.stringify(expectedConversationId.trim())
      : "null";
  return `(() => {
    ${buildClickDispatcher()}
    const SELECTORS = ${selectorsLiteral};
    const STOP_SELECTOR = ${JSON.stringify(STOP_CONTROL_SELECTOR)};
    const FINISHED_SELECTOR = '${FINISHED_ACTIONS_SELECTOR}';
    ${buildTurnActionLocatorJs("findTurnAction")}
    const ASSISTANT_SELECTOR = ${assistantLiteral};
    const EXPECTED_CONVERSATION_ID = ${expectedConversationLiteral};
    // Learned: settling avoids capturing mid-stream HTML; keep short.
    const settleDelayMs = 800;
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

    // Helper to detect assistant turns - must match buildAssistantExtractor logic for consistency.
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
    };

    const MIN_TURN_INDEX = ${minTurnLiteral};
    ${buildAssistantExtractor("extractFromTurns")}
    // Learned: some layouts (project view) render markdown without assistant turn wrappers.
    const extractFromMarkdownFallback = ${buildMarkdownFallbackExtractor("MIN_TURN_INDEX")};

    const acceptSnapshot = (snapshot) => {
      if (!snapshot) return null;
      if (!matchesExpectedConversation()) return null;
      const index = typeof snapshot.turnIndex === 'number' ? snapshot.turnIndex : -1;
      if (MIN_TURN_INDEX >= 0) {
        if (index < 0 || index < MIN_TURN_INDEX) {
          return null;
        }
      }
      return snapshot;
    };

    const captureViaObserver = () =>
      new Promise((resolve, reject) => {
        const deadline = Date.now() + ${timeoutMs};
        let timeoutId = null;
        let cleanedUp = false;
        let observer = null;

        // Centralized cleanup to prevent resource leaks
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
            const extractedRaw = extractFromTurns();
            const extractedCandidate =
              extractedRaw &&
              !isAnswerNowPlaceholder(extractedRaw) &&
              !isActiveThinkingStatus(extractedRaw)
                ? extractedRaw
                : null;
            let extracted = acceptSnapshot(extractedCandidate);
            if (!extracted) {
              const fallbackRaw = extractFromMarkdownFallback();
              const fallbackCandidate =
                fallbackRaw &&
                !isAnswerNowPlaceholder(fallbackRaw) &&
                !isActiveThinkingStatus(fallbackRaw)
                  ? fallbackRaw
                  : null;
              extracted = acceptSnapshot(fallbackCandidate);
            }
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

    // Check if the last assistant turn has finished (scoped to avoid detecting old turns).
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
      // Check for action buttons in this specific turn
      if (findTurnAction(lastAssistantTurn, FINISHED_SELECTOR, FINISHED_SELECTOR)) return true;
      // Check for "Done" text in this turn's markdown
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
      // Learned: short answers can be 1-2 tokens; enforce longer settle windows to avoid truncation.
      // Learned: long streaming responses (esp. thinking models) can pause mid-stream;
      // use progressively longer windows to avoid truncation (#71).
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
        const refreshedRaw = extractFromTurns();
        const refreshedCandidate =
          refreshedRaw &&
          !isAnswerNowPlaceholder(refreshedRaw) &&
          !isActiveThinkingStatus(refreshedRaw)
            ? refreshedRaw
            : null;
        let refreshed = acceptSnapshot(refreshedCandidate);
        if (!refreshed) {
          const fallbackRaw = extractFromMarkdownFallback();
          const fallbackCandidate =
            fallbackRaw &&
            !isAnswerNowPlaceholder(fallbackRaw) &&
            !isActiveThinkingStatus(fallbackRaw)
              ? fallbackRaw
              : null;
          refreshed = acceptSnapshot(fallbackCandidate);
        }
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
        // Defense in depth (the node side re-confirms every capture): never settle on a
        // stable-but-quiet candidate while the model is actively thinking/generating, so the
        // observer does not hand a settled preamble to the node path during the reasoning gap.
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

    const extractedRaw = extractFromTurns();
    const extractedCandidate =
      extractedRaw &&
      !isAnswerNowPlaceholder(extractedRaw) &&
      !isActiveThinkingStatus(extractedRaw)
        ? extractedRaw
        : null;
    let extracted = acceptSnapshot(extractedCandidate);
    if (!extracted) {
      const fallbackRaw = extractFromMarkdownFallback();
      const fallbackCandidate =
        fallbackRaw &&
        !isAnswerNowPlaceholder(fallbackRaw) &&
        !isActiveThinkingStatus(fallbackRaw)
          ? fallbackRaw
          : null;
      extracted = acceptSnapshot(fallbackCandidate);
    }
    if (extracted) {
      return waitForSettle(extracted);
    }
    return captureViaObserver().then((payload) => waitForSettle(payload));
  })()`;
}

function buildAssistantExtractor(functionName: string): string {
  const assistantLiteral = JSON.stringify(ASSISTANT_ROLE_SELECTOR);
  return `const ${functionName} = () => {
    ${buildClickDispatcher()}
    ${buildThinkingActivityDetailsPredicateJs("readRetryThinkingActivity")}
    const isAssistantTurnUiError = ${isAssistantTurnUiErrorText.toString()};
    const ASSISTANT_SELECTOR = ${assistantLiteral};
    const isAssistantTurn = (node) => {
      if (!(node instanceof HTMLElement)) return false;
      const searchKey = (node.getAttribute('data-content-search-unit-key') || node.getAttribute('data-chatgpt-search-unit-key') || '').toLowerCase();
      if (searchKey.endsWith(':user')) return false;
      if (searchKey.endsWith(':assistant')) return true;
      const turnAttr = (node.getAttribute('data-turn') || node.dataset?.turn || '').toLowerCase();
      if (turnAttr === 'assistant') {
        return true;
      }
      const role = (node.getAttribute('data-message-author-role') || (node.getAttribute?.('data-content-search-unit-key') || node.getAttribute?.('data-chatgpt-search-unit-key'))?.split(':').at(-1) || node.dataset?.messageAuthorRole || '').toLowerCase();
      if (role === 'assistant') {
        return true;
      }
      const testId = (node.getAttribute('data-testid') || '').toLowerCase();
      if (testId.includes('assistant')) {
        return true;
      }
      return Boolean(node.querySelector(ASSISTANT_SELECTOR) || node.querySelector('[data-testid*="assistant"]'));
    };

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
    const markdowns = Array.from(root.querySelectorAll(markdownSelector))
      .filter((node) => !isExcluded(node))
      .filter((node) => {
        const container = node.closest(':is([data-message-author-role], [data-content-search-unit-key], [data-chatgpt-search-unit-key]), [data-turn]');
        if (!container) return true;
        const role =
          (container.getAttribute('data-message-author-role') || (container.getAttribute?.('data-content-search-unit-key') || container.getAttribute?.('data-chatgpt-search-unit-key'))?.split(':').at(-1) || container.getAttribute('data-turn') || '').toLowerCase();
        return role !== 'user';
      });
    if (markdowns.length === 0) return null;
    const actionButtons = Array.from(root.querySelectorAll('${FINISHED_ACTIONS_SELECTOR}'));
    // ChatGPT's current Pro layout can omit the per-turn action bar. Its live
    // completion announcement is positive evidence once the sampled answer is
    // after the current user turn; an empty/working announcement is not.
    const actionMarkdowns = [];
    for (const button of actionButtons) {
      const container =
        button.closest('${CONVERSATION_TURN_SELECTOR}') ||
        button.closest(':is([data-message-author-role="assistant"], [data-content-search-unit-key$=":assistant"], [data-chatgpt-search-unit-key$=":assistant"]), [data-turn="assistant"]') ||
        button.closest(':is([data-message-author-role], [data-content-search-unit-key], [data-chatgpt-search-unit-key]), [data-turn]') ||
        button.closest('[data-testid*="assistant"]');
      if (!container || container === root || container === document.body) continue;
      const scoped = Array.from(container.querySelectorAll(markdownSelector))
        .filter((node) => !isExcluded(node))
        .filter((node) => {
          const roleNode = node.closest(':is([data-message-author-role], [data-content-search-unit-key], [data-chatgpt-search-unit-key]), [data-turn]');
          if (!roleNode) return true;
          const role =
            (roleNode.getAttribute('data-message-author-role') || (roleNode.getAttribute?.('data-content-search-unit-key') || roleNode.getAttribute?.('data-chatgpt-search-unit-key'))?.split(':').at(-1) || roleNode.getAttribute('data-turn') || '').toLowerCase();
          return role !== 'user';
        });
      if (scoped.length === 0) continue;
      for (const node of scoped) {
        actionMarkdowns.push(node);
      }
    }
    const assistantMarkdowns = markdowns.filter((node) => {
      const container = node.closest(':is([data-message-author-role], [data-content-search-unit-key], [data-chatgpt-search-unit-key]), [data-turn], [data-testid*="assistant"]');
      if (!container) return false;
      const role =
        (container.getAttribute('data-message-author-role') || (container.getAttribute?.('data-content-search-unit-key') || container.getAttribute?.('data-chatgpt-search-unit-key'))?.split(':').at(-1) || container.getAttribute('data-turn') || '').toLowerCase();
      if (role === 'assistant') return true;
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
    const TIMEOUT_MS = 10000;

    const locateButton = () => {
      const hint = ${JSON.stringify(meta ?? {})};
      if (hint?.messageId) {
        const node = Array.from(document.querySelectorAll('[data-message-id], [data-content-search-unit-key], [data-chatgpt-search-message-ids]')).find(node => (node.getAttribute('data-message-id') || node.getAttribute('data-chatgpt-search-message-ids')?.split(' ')[0] || node.getAttribute('data-content-search-unit-key')) === hint.messageId)?.closest('[data-turn-key]') || Array.from(document.querySelectorAll('[data-message-id]')).find(node => node.getAttribute('data-message-id') === hint.messageId);
        const buttons = node ? Array.from(node.querySelectorAll('${COPY_BUTTON_SELECTOR}')) : [];
        const button = buttons.at(-1) ?? null;
        if (button) {
          return button;
        }
      }
      if (hint?.turnId) {
        const node = Array.from(document.querySelectorAll('[data-turn-key], [data-testid]')).find(node => (node.getAttribute('data-turn-key') || node.getAttribute('data-testid')) === hint.turnId);
        const buttons = node ? Array.from(node.querySelectorAll('${COPY_BUTTON_SELECTOR}')) : [];
        const button = buttons.at(-1) ?? null;
        if (button) {
          return button;
        }
      }
      const CONVERSATION_SELECTOR = ${JSON.stringify(CONVERSATION_TURN_SELECTOR)};
      const ASSISTANT_SELECTOR = '${ASSISTANT_ROLE_SELECTOR}';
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
      };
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
            button.removeEventListener('copy', handleCopy, true);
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

          const handleCopy = () => {
            maybeFinish();
          };

          button.addEventListener('copy', handleCopy, true);
          button.scrollIntoView({ block: 'center', behavior: 'instant' });
          dispatchClickSequence(button);
          pollId = setInterval(maybeFinish, 120);
          timeoutId = setTimeout(() => {
            button.removeEventListener('copy', handleCopy, true);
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

const LANGUAGE_TAGS = new Set(
  [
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
  ].map((token) => token.toLowerCase()),
);

function cleanAssistantText(text: string): string {
  const normalized = text.replace(/\u00a0/g, " ");
  const lines = normalized.split(/\r?\n/);
  const filtered = lines.filter((line) => {
    const trimmed = line.trim().toLowerCase();
    if (LANGUAGE_TAGS.has(trimmed)) return false;
    return true;
  });
  return filtered
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
