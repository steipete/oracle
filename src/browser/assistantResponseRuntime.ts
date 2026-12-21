import { readAssistantSnapshot, throwIfAssistantUiError } from "./actions/assistantResponse.js";
import { waitForResumedConversationHydration } from "./actions/navigation.js";
import { isStableConversationUrl as isConversationUrl } from "./conversationUrl.js";
import { throwChatGptUiWarningIfPresent } from "./uiWarnings.js";
import { BrowserAutomationError } from "../oracle/errors.js";
import { formatElapsed } from "../oracle/format.js";
import { delay } from "./utils.js";
import type { BrowserLogger, ChromeClient } from "./types.js";

export type AssistantAnswerSnapshot = {
  text: string;
  html?: string;
  meta: { turnId?: string | null; messageId?: string | null };
};

export const normalizeForComparison = (text: string): string =>
  text.toLowerCase().replace(/\s+/g, " ").trim();

export function matchesAssistantBaseline(text: string, baseline: string): boolean {
  const normalized = normalizeForComparison(text);
  return (
    normalized === baseline ||
    (baseline.length >= 80 && normalized.startsWith(baseline.slice(0, 200)))
  );
}

interface FreshAssistantResponseParams {
  baselineTurns?: number;
  expectedConversationId: () => string | undefined;
  baselineNormalized: string;
  timeoutMs: number;
}

export async function waitForFreshAssistantResponse(
  Runtime: Pick<ChromeClient["Runtime"], "evaluate">,
  params: FreshAssistantResponseParams,
): Promise<AssistantAnswerSnapshot | null> {
  const deadline = Date.now() + params.timeoutMs;
  while (Date.now() < deadline) {
    const snapshot = await readAssistantSnapshot(
      Runtime,
      params.baselineTurns,
      params.expectedConversationId(),
    ).catch(() => null);
    throwIfAssistantUiError(snapshot);
    const text = typeof snapshot?.text === "string" ? snapshot.text.trim() : "";
    if (text && !matchesAssistantBaseline(text, params.baselineNormalized)) {
      return {
        text,
        html: snapshot?.html ?? undefined,
        meta: {
          turnId: snapshot?.turnId ?? undefined,
          messageId: snapshot?.messageId ?? undefined,
        },
      };
    }
    await delay(350);
  }
  return null;
}

type RuntimeDiagnostics = Record<string, unknown>;

export interface BlockingUiWarningCheckParams {
  Runtime: ChromeClient["Runtime"];
  logger: BrowserLogger;
  stage: string;
  waitTarget: string;
  buildRuntimeDiagnostics: () => RuntimeDiagnostics;
}

export function createBlockingUiWarningCheck(
  params: BlockingUiWarningCheckParams,
): () => Promise<void> {
  return () =>
    throwChatGptUiWarningIfPresent({
      Runtime: params.Runtime,
      logger: params.logger,
      stage: params.stage,
      waitTarget: params.waitTarget,
      runtime: params.buildRuntimeDiagnostics(),
    });
}

interface AssistantRecheckEnv {
  Runtime: ChromeClient["Runtime"];
  Page: ChromeClient["Page"];
  logger: BrowserLogger;
  recheckDelayMs: number;
  recheckTimeoutMs: number;
  fallbackTimeoutMs: number;
  raceWithDisconnect: <T>(operation: Promise<T>) => Promise<T>;
  waitResponse: (timeoutMs: number) => Promise<AssistantAnswerSnapshot>;
  onRecheckDelayElapsed?: () => Promise<unknown>;
  onConversationUrlResolved?: (url: string) => void;
  onSessionInvalid: () => Promise<unknown>;
  onRecheckReady?: () => Promise<unknown>;
  lastUrl: () => string | undefined;
  buildRuntimeDiagnostics: () => RuntimeDiagnostics;
  readConversationUrl: (Runtime: ChromeClient["Runtime"]) => Promise<string | null>;
  validateChatGPTSession: (
    Runtime: ChromeClient["Runtime"],
    logger: BrowserLogger,
  ) => Promise<{ valid: boolean; reason?: string }>;
}

export async function recheckAssistantResponse(
  env: AssistantRecheckEnv,
): Promise<AssistantAnswerSnapshot | null> {
  if (!env.recheckDelayMs) return null;
  env.logger(
    `[browser] Assistant response timed out; waiting ${formatElapsed(env.recheckDelayMs)} before rechecking conversation.`,
  );
  await env.raceWithDisconnect(delay(env.recheckDelayMs));
  await env.onRecheckDelayElapsed?.();
  const conversationUrl = await env.readConversationUrl(env.Runtime);
  if (conversationUrl && isConversationUrl(conversationUrl)) {
    env.onConversationUrlResolved?.(conversationUrl);
    env.logger(`[browser] Rechecking assistant response at ${conversationUrl}`);
    await env.raceWithDisconnect(env.Page.navigate({ url: conversationUrl }));
    await env.raceWithDisconnect(
      waitForResumedConversationHydration(env.Runtime, env.recheckTimeoutMs || 30_000, env.logger, {
        requirePriorTurns: true,
        requirePromptReady: false,
        expectedConversationUrl: conversationUrl,
      }),
    );
  }
  const sessionValid = await env.validateChatGPTSession(env.Runtime, env.logger);
  if (!sessionValid.valid) {
    env.logger(`[browser] Session validation failed: ${sessionValid.reason}`);
    await env.onSessionInvalid();
    throw new BrowserAutomationError(
      `ChatGPT session expired during recheck: ${sessionValid.reason}. ` +
        `Conversation URL: ${conversationUrl || env.lastUrl() || "unknown"}. ` +
        `Please sign in and retry.`,
      {
        stage: "assistant-recheck",
        details: {
          conversationUrl: conversationUrl || env.lastUrl() || null,
          sessionStatus: "needs_login",
          validationReason: sessionValid.reason,
        },
        runtime: env.buildRuntimeDiagnostics(),
      },
    );
  }
  await env.onRecheckReady?.();
  const timeoutMs = env.recheckTimeoutMs > 0 ? env.recheckTimeoutMs : env.fallbackTimeoutMs;
  const rechecked = await env.waitResponse(timeoutMs);
  env.logger("Recovered assistant response after delayed recheck");
  return rechecked;
}
