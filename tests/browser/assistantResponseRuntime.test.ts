import { afterEach, expect, test, vi } from "vitest";
import {
  matchesAssistantBaseline,
  waitForFreshAssistantResponse,
} from "../../src/browser/assistantResponseRuntime.js";

afterEach(() => {
  vi.useRealTimers();
});

test("short replies require equality while longer replies use up to 200 normalized characters", () => {
  expect(matchesAssistantBaseline("  Prior\nAnswer  ", "prior answer")).toBe(true);
  const short = "x".repeat(79);
  expect(matchesAssistantBaseline(short + " changed", short)).toBe(false);
  expect(matchesAssistantBaseline(short + "x changed", short + "x")).toBe(true);
  const prefix = "y".repeat(200);
  expect(matchesAssistantBaseline(prefix + " changed", prefix + " original")).toBe(true);
  expect(matchesAssistantBaseline(prefix.slice(1) + " changed", prefix + " original")).toBe(false);
});

test("rereads conversation identity and rejects older turns while waiting out a stale answer", async () => {
  vi.useFakeTimers();
  const evaluate = vi
    .fn()
    .mockResolvedValueOnce({ result: { value: { turnIndex: 2, text: "unrelated" } } })
    .mockResolvedValueOnce({ result: { value: { turnIndex: 4, text: "PREVIOUS answer" } } })
    .mockResolvedValueOnce({
      result: { value: { turnIndex: 4, text: "new answer", messageId: "new-id" } },
    });
  let conversationId = "initial";
  const pending = waitForFreshAssistantResponse(
    { evaluate },
    {
      baselineTurns: 3,
      baselineNormalized: "previous answer",
      expectedConversationId: () => conversationId,
      timeoutMs: 1500,
    },
  );
  conversationId = "updated-conversation";
  await vi.advanceTimersByTimeAsync(1000);
  await expect(pending).resolves.toMatchObject({
    text: "new answer",
    meta: { messageId: "new-id" },
  });
  expect(evaluate).toHaveBeenCalledTimes(3);
  expect(evaluate.mock.calls[2][0].expression).toContain("updated-conversation");
});
