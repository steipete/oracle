import type { BrowserRuntimeMetadata } from "../sessionStore.js";
import { isStableConversationUrl } from "./conversationUrl.js";

/**
 * True when the URL points at a specific ChatGPT conversation (`/c/<id>`) on
 * chatgpt.com or chat.openai.com. Rejects home, project shell, and external
 * URLs — anything else would be unsafe to auto-reopen in a persistent
 * signed-in browser profile.
 */
export function isRecoverableChatGptConversationUrl(candidate: string | null | undefined): boolean {
  const trimmed = candidate?.trim();
  if (!trimmed) {
    return false;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" || url.port) {
      return false;
    }
    if (url.hostname !== "chatgpt.com" && url.hostname !== "chat.openai.com") {
      return false;
    }
    return isStableConversationUrl(url.pathname);
  } catch {
    return false;
  }
}

/** True when the run never sent its prompt, so no conversation can hold an answer to it. */
export function failedBeforeSend(runtime: BrowserRuntimeMetadata | null | undefined): boolean {
  return runtime?.promptSubmitted === false && !runtime.pendingSubmission;
}

export function hasRecoverableChatGptConversation(
  runtime: BrowserRuntimeMetadata | null | undefined,
): boolean {
  // A follow-up saves the conversation URL before sending; its latest answer is the previous one.
  if (!runtime || failedBeforeSend(runtime)) {
    return false;
  }
  if (runtime.conversationId?.trim()) {
    return true;
  }
  return isRecoverableChatGptConversationUrl(runtime.tabUrl);
}
