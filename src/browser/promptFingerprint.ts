import { createHash } from "node:crypto";
import type { ChromeClient } from "./types.js";
import { buildConversationTurnListExpression } from "./conversationTurns.js";
import { delay } from "./utils.js";

export function browserPromptFingerprint(value: unknown, messageId: string): string {
  return createHash("sha256")
    .update(JSON.stringify([messageId, String(value ?? "").replace(/\r\n?/g, "\n")]))
    .digest("hex");
}

// A recovered user bubble can omit code fences and render newlines as <br>.
// Compare the entire normalized prompt so a shared prefix cannot identify a different send.
export function pendingPromptFingerprint(text: string): string {
  const normalized = text
    .replace(/```[^\n]*\n([\s\S]*?)```/g, " $1 ")
    .replace(/```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return browserPromptFingerprint(normalized, "");
}

export function readUserMessageIds(
  runtime: ChromeClient["Runtime"],
  timeoutMs = 0,
): Promise<string[] | undefined> {
  return readDomUntil(
    runtime,
    `Array.from(document.querySelectorAll(':is([data-message-author-role="user"], [data-content-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":user"])'), user => user.getAttribute('data-message-id') || user.getAttribute('data-chatgpt-selection-message-id') || user.getAttribute('data-chatgpt-search-message-ids')?.split(' ')[0] || user.closest('[data-turn-key]')?.getAttribute('data-turn-key') || (user.getAttribute('data-content-search-unit-key') || user.getAttribute('data-chatgpt-search-unit-key')))`,
    timeoutMs,
    (value) =>
      Array.isArray(value) && value.every((id) => typeof id === "string" && id.trim())
        ? (value as string[])
        : undefined,
  );
}

export async function readSubmittedPromptFingerprint(
  runtime: ChromeClient["Runtime"],
  previousMessageIds: readonly string[] | undefined,
  timeoutMs = 0,
): Promise<string | undefined> {
  return (await readSubmittedPromptTurn(runtime, previousMessageIds, timeoutMs))?.fingerprint;
}

export async function readSubmittedPromptTurn(
  runtime: ChromeClient["Runtime"],
  previousMessageIds: readonly string[] | undefined,
  timeoutMs = 0,
  allowMissingId = false,
): Promise<
  { fingerprint?: string; promptHash: string; index?: number; previousUserId?: string } | undefined
> {
  if (previousMessageIds === undefined) return undefined;
  const previous = new Set(previousMessageIds);
  return readDomUntil(
    runtime,
    `(() => {
        const turns = ${buildConversationTurnListExpression()};
        const readId = (user) => user.getAttribute('data-message-id') || user.getAttribute('data-chatgpt-selection-message-id') || user.getAttribute('data-chatgpt-search-message-ids')?.split(' ')[0] || user.closest('[data-turn-key]')?.getAttribute('data-turn-key') || (user.getAttribute('data-content-search-unit-key') || user.getAttribute('data-chatgpt-search-unit-key'));
        let latest = null;
        for (let index = turns.length - 1; index >= 0; index--) {
          const turn = turns[index];
          const user = turn.matches(':is([data-message-author-role="user"], [data-content-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":user"])') ? turn : turn.querySelector(':is([data-message-author-role="user"], [data-content-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":user"])');
          if (!user) continue;
          if (latest) return { ...latest, previousUserId: readId(user) };
          const bubble = user.querySelector('[data-user-message-bubble="true"]') || user;
          latest = { index, text: bubble.textContent, rendered: bubble.innerText, messageId: readId(user) };
          if (!${allowMissingId}) break;
        }
        return latest;
      })()`,
    timeoutMs,
    (value) => {
      const turn = value as {
        text?: unknown;
        rendered?: string;
        messageId?: unknown;
        index?: number;
        previousUserId?: string;
      } | null;
      if (typeof turn?.text === "string" && turn.text.trim()) {
        const id =
          typeof turn.messageId === "string" && turn.messageId.trim() ? turn.messageId : undefined;
        if (!id && !allowMissingId) return undefined;
        if (id && previous.has(id)) return undefined;
        return {
          fingerprint: id ? browserPromptFingerprint(turn.text, id) : undefined,
          promptHash: pendingPromptFingerprint(turn.rendered ?? turn.text),
          index: turn.index,
          previousUserId: turn.previousUserId,
        };
      }
      return undefined;
    },
  );
}

async function readDomUntil<T>(
  runtime: ChromeClient["Runtime"],
  expression: string,
  timeoutMs: number,
  select: (value: unknown) => T | undefined,
): Promise<T | undefined> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    try {
      const result = await runtime.evaluate({ expression, returnByValue: true });
      const selected = select(result.result?.value);
      if (selected !== undefined) return selected;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        !/Cannot find (?:default )?(?:execution )?context|Execution context (?:was destroyed|is not available)/i.test(
          message,
        )
      )
        return undefined;
    }
    if (Date.now() >= deadline) return undefined;
    await delay(Math.min(100, deadline - Date.now()));
  }
}
