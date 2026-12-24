import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { BrowserCancellation } from "../../src/browser/cancellation.js";
import { withRendererWatchdog } from "../../src/browser/rendererWatchdog.js";
import {
  buildCompletionVisibilityExpressionForTest,
  waitForAssistantResponse,
} from "../../src/browser/actions/assistantResponse.js";
import { __test__ } from "../../src/browser/index.js";
import { waitForDeepResearchCompletion } from "../../src/browser/actions/deepResearch.js";
import { delay } from "../../src/browser/utils.js";
import { BrowserRunCancelledError } from "../../src/oracle/errors.js";
import type { ChromeClient } from "../../src/browser/types.js";

const never = () => new Promise<never>(() => undefined);
const runtime = { tabUrl: "https://chatgpt.com/c/saved", promptSubmitted: true };

describe("renderer watchdog", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    try {
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test.each(["assistant", "research"])(
    "bounds a frozen %s wait and keeps runtime hints",
    async (mode) => {
      const evaluate = vi.fn(never);
      const client = { Runtime: { evaluate } } as unknown as ChromeClient;
      const failure = withRendererWatchdog(
        client,
        3_000,
        ({ Runtime }) =>
          mode === "research"
            ? waitForDeepResearchCompletion(Runtime, () => {}, 3_000)
            : waitForAssistantResponse(Runtime, 3_000, () => {}),
        () => runtime,
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(8_000);
      expect(await failure).toMatchObject({
        details: { stage: "assistant-timeout", rendererUnresponsive: true, runtime },
      });
      expect(evaluate).toHaveBeenCalledTimes(mode === "research" ? 1 : 2);
    },
  );

  test.each([
    [1_195_000, false],
    [1_200_250, false],
    [1_200_250, true],
    [1_201_000, true],
    [1_200_500, false],
    [1_203_000, false],
  ] as const)(
    "confirms a large answer at %i ms with a 20-minute wait (preamble: %s)",
    async (stall, preamble) => {
      const start = Date.now();
      const answer = { text: "streaming ".repeat(10_000).trim(), messageId: "mid", turnId: "tid" };
      let observing = false;
      let busy = true;
      const evaluate = vi.fn(
        async ({ expression, awaitPromise }: { expression: string; awaitPromise?: boolean }) => {
          if (awaitPromise) {
            if (observing) return { result: { value: { success: true, markdown: answer.text } } };
            observing = true;
            if (preamble) {
              if (stall === 1_201_000) await delay(1_199_900);
              return {
                result: {
                  type: "object",
                  value: { ...answer, text: "Starting the task.".repeat(6_000) },
                },
              };
            }
            if (stall === 1_203_000) {
              await delay(stall);
              return { result: { type: "object", value: answer } };
            }
            if (stall > 1_200_000) {
              await delay(1_200_000);
              throw new Error("Response timeout");
            }
            return never();
          }
          if (expression.includes("extractAssistantTurn")) {
            const elapsed = Date.now() - start;
            if (preamble && elapsed < 1_198_400) {
              if (elapsed > 900) await delay(1_198_400 - elapsed);
              return { result: { value: { ...answer, text: "Starting the task.".repeat(6_000) } } };
            }
            if (busy) await delay(stall - elapsed);
            const beforePaint = busy && stall === 1_200_500;
            busy = false;
            if (beforePaint) return { result: { value: null } };
            return { result: { value: answer } };
          }
          return {
            result: {
              value: !busy && expression === buildCompletionVisibilityExpressionForTest(answer),
            },
          };
        },
      );
      const submit = vi.fn();
      const capture = __test__.captureConversationTurns(
        {
          mode: "remote",
          client: { Runtime: { evaluate } },
          config: { timeoutMs: 1_200_000 },
          logger: vi.fn(),
          options: { heartbeatIntervalMs: 0 },
          conversationUrl: () => undefined,
          updateConversationHint: async () => true,
          buildRuntimeDiagnostics: () => runtime,
          raceWithDisconnect: <T>(task: Promise<T>) => task,
        } as never,
        { baselineTurns: null, baselineAssistantText: null },
        "question",
        [],
        submit,
      );
      const done = expect(capture).resolves.toMatchObject([{ answerText: answer.text }]);
      await vi.advanceTimersByTimeAsync(1_210_000);
      await done;
      expect(submit).not.toHaveBeenCalled();
    },
  );

  test("resamples image turns when the machine slept past the page deadline", async () => {
    let reads = 0;
    const evaluate = vi.fn(async ({ expression }: { expression: string }) => {
      if (!expression.includes("extractAssistantTurn")) return { result: { value: [] } };
      if (++reads === 1) {
        vi.setSystemTime(Date.now() + 60_000);
        return { result: { value: null } };
      }
      return { result: { value: { text: "Generated image", messageId: "image" } } };
    });
    const result = withRendererWatchdog({ Runtime: { evaluate } } as never, 1_000, ({ Runtime }) =>
      __test__.pollGeneratedImageOrTextAssistantResponse(Runtime, 1_000),
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(result).resolves.toMatchObject({ text: "Generated image" });
    expect(reads).toBe(2);
  });

  test("a queued reply after wake and a fresh wait each get time to finish", async () => {
    const result = withRendererWatchdog({} as ChromeClient, 3_000, async (_, startWait) => {
      await delay(4_000);
      startWait(10_000);
      await delay(9_000);
      return "answer";
    });
    await vi.advanceTimersByTimeAsync(13_000);
    await expect(result).resolves.toBe("answer");
  });

  test("an observer timeout does not extend the budget for an outstanding renderer call", async () => {
    const evaluate = async ({ awaitPromise }: { awaitPromise?: boolean }) => {
      if (!awaitPromise) return never();
      await delay(1_000);
      throw new Error("Response timeout");
    };
    const failure = expect(
      withRendererWatchdog({ Runtime: { evaluate } } as never, 1_000, ({ Runtime }, startWait) =>
        waitForAssistantResponse(
          Runtime,
          1_000,
          () => {},
          undefined,
          undefined,
          () => startWait(15_000),
        ),
      ),
    ).rejects.toMatchObject({
      details: { rendererUnresponsive: true },
    });
    await vi.advanceTimersByTimeAsync(6_000);
    await failure;
  });

  test("preserves disconnect errors and cancels any outstanding poll", async () => {
    const failed = withRendererWatchdog({} as ChromeClient, 3_000, async () =>
      Promise.race([delay(60_000), Promise.reject(new Error("WebSocket connection closed"))]),
    );
    await expect(failed).rejects.toThrow("WebSocket connection closed");
  });

  test("cancels during the grace period without turning cancellation into a timeout", async () => {
    const controller = new AbortController();
    const cancellation = new BrowserCancellation(controller.signal);
    try {
      const evaluate = async ({ awaitPromise }: { awaitPromise?: boolean }) => {
        if (!awaitPromise) return never();
        await delay(3_000);
        throw new Error("Response timeout");
      };
      const pending = cancellation.run(() =>
        withRendererWatchdog({ Runtime: { evaluate } } as never, 3_000, ({ Runtime }) =>
          waitForAssistantResponse(Runtime, 3_000, () => {}),
        ),
      );
      await vi.advanceTimersByTimeAsync(4_000);
      controller.abort();
      await expect(pending).rejects.toThrow(BrowserRunCancelledError);
    } finally {
      cancellation.dispose();
    }
  });
});
