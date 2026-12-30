import { describe, expect, test } from "vitest";
import { hasRecoverableChatGptConversation } from "../../src/browser/reattachability.js";

describe("hasRecoverableChatGptConversation", () => {
  test("accepts explicit conversation ids", () => {
    expect(hasRecoverableChatGptConversation({ conversationId: "abc" })).toBe(true);
  });

  test("accepts ChatGPT conversation URLs", () => {
    expect(hasRecoverableChatGptConversation({ tabUrl: "https://chatgpt.com/c/abc123" })).toBe(
      true,
    );
    expect(
      hasRecoverableChatGptConversation({
        tabUrl: "https://chatgpt.com/g/g-p-demo/project/c/abc123",
      }),
    ).toBe(true);
    expect(hasRecoverableChatGptConversation({ tabUrl: "https://chat.openai.com/c/abc123" })).toBe(
      true,
    );
  });

  test("rejects a conversation the prompt was never sent to", () => {
    const runtime = { tabUrl: "https://chatgpt.com/c/abc123", promptSubmitted: false };
    expect(hasRecoverableChatGptConversation(runtime)).toBe(false);
    expect(hasRecoverableChatGptConversation({ ...runtime, promptSubmitted: true })).toBe(true);
    expect(
      hasRecoverableChatGptConversation({
        ...runtime,
        pendingSubmission: { promptHash: "hash", minTurnIndex: 2 },
      }),
    ).toBe(true);
  });

  test("rejects ChatGPT home and project shell URLs", () => {
    expect(hasRecoverableChatGptConversation({ tabUrl: "https://chatgpt.com/" })).toBe(false);
    expect(
      hasRecoverableChatGptConversation({
        tabUrl: "https://chatgpt.com/g/g-p-demo/project",
      }),
    ).toBe(false);
    expect(
      hasRecoverableChatGptConversation({
        tabUrl: "https://chatgpt.com/c/WEB:32229414-5afa-4478-890c-9ca80aa82430",
      }),
    ).toBe(false);
  });

  test("rejects malformed or non-ChatGPT URLs", () => {
    expect(hasRecoverableChatGptConversation({ tabUrl: "not a url" })).toBe(false);
    expect(hasRecoverableChatGptConversation({ tabUrl: "https://example.com/c/abc" })).toBe(false);
    expect(hasRecoverableChatGptConversation({ tabUrl: "https://chatgpt.com/?next=/c/abc" })).toBe(
      false,
    );
    expect(hasRecoverableChatGptConversation({ tabUrl: "https://chatgpt.com/#/c/abc" })).toBe(
      false,
    );
  });
});
