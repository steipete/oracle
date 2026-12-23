import { describe, expect, test } from "vitest";
import { formatSessionTableRow, resolveSessionCost } from "../../src/cli/sessionTable.js";

describe("formatSessionTableRow", () => {
  test.each([
    ["claude-opus-5-5", 0.82],
    ["claude-sonnet-5-5", 0.41],
    ["claude-haiku-5-5", 0.1025],
    ["anthropic/claude-haiku-5.5", 0.1025],
  ] as const)(
    "keeps the saved %s ID and uses its rates only when cost is missing",
    (model, cost) => {
      const session = {
        id: "saved",
        createdAt: "2026-12-01T00:00:00.000Z",
        status: "completed",
        model,
        options: {},
        usage: {
          inputTokens: 200_000,
          outputTokens: 1_000,
          reasoningTokens: 0,
          totalTokens: 201_000,
        },
      };
      expect(formatSessionTableRow(session)).toContain(model);
      expect(resolveSessionCost(session)).toBeCloseTo(cost, 10);
      expect(
        resolveSessionCost({
          ...session,
          options: { modelOverrides: { [model]: { pricing: null } } },
        }),
      ).toBeNull();
      expect(resolveSessionCost({ ...session, usage: { ...session.usage, cost: 0.09 } })).toBe(
        0.09,
      );
    },
  );

  test("shows a verified browser label instead of the requested model key", () => {
    const row = formatSessionTableRow(
      {
        id: "browser-session",
        createdAt: "2026-07-12T00:00:00.000Z",
        status: "completed",
        mode: "browser",
        model: "gpt-5.6",
        options: {},
        browser: {
          modelSelection: {
            requestedModel: "GPT-5.6 Sol",
            resolvedLabel: "GPT-5.6 Sol",
            strategy: "select",
            status: "already-selected",
            verified: true,
            source: "chatgpt-model-picker",
            capturedAt: "2026-07-12T00:00:00.000Z",
          },
        },
      },
      { rich: false },
    );

    expect(row).toContain("GPT-5.6 Sol");
    expect(row).not.toContain("gpt-5.6 ");
  });
});
