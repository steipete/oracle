import { expect, test, vi } from "vitest";
import { buildCompletionVisibilityExpressionForTest } from "../../src/browser/actions/assistantResponse.js";
import { __test__ } from "../../src/browser/index.js";

const markdown = "For \\(x=2\\):\n\n```python\nprint(2)\n```";
const rendered = "For x = 2\nx=2:\nPython\nRun\nprint(2)\n".repeat(3);

test.each([
  ["remote", markdown, rendered, markdown],
  ["local", markdown, rendered, markdown],
  [
    "remote",
    "Initial portion",
    "Initial portion with the remainder",
    "Initial portion with the remainder",
  ],
  ["remote", "", rendered, rendered.trim()],
])(
  "%s capture preserves Markdown or recovers missing text (copy %j)",
  async (mode, copy, text, expected) => {
    vi.useFakeTimers();
    try {
      const answer = { text, messageId: "mid", turnId: "tid" };
      const evaluate = async ({
        expression,
        awaitPromise,
      }: {
        expression: string;
        awaitPromise?: boolean;
      }) => {
        if (awaitPromise) {
          if (expression.includes("interceptClipboard"))
            return { result: { value: { success: true, markdown: copy } } };
          return { result: { type: "object", value: answer } };
        }
        if (expression.includes("extractAssistantTurn")) return { result: { value: answer } };
        return {
          result: { value: expression === buildCompletionVisibilityExpressionForTest(answer) },
        };
      };
      const capture = __test__.captureConversationTurns(
        {
          mode,
          client: { Runtime: { evaluate } },
          config: { timeoutMs: 30000 },
          logger: vi.fn(),
          options: { heartbeatIntervalMs: 0 },
          conversationUrl: () => undefined,
          updateConversationHint: async () => true,
          buildRuntimeDiagnostics: () => ({}),
          raceWithDisconnect: <T>(task: Promise<T>) => task,
        } as never,
        { baselineTurns: null, baselineAssistantText: null },
        "question",
        [],
        vi.fn(),
      );

      await vi.advanceTimersByTimeAsync(20000);
      expect(await capture).toMatchObject([{ answerMarkdown: expected }]);
    } finally {
      vi.useRealTimers();
    }
  },
);
