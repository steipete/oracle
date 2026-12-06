import { describe, expect, test, vi } from "vitest";
import { runOracle } from "@src/oracle.ts";
import { MockClient, MockStream, buildResponse } from "./helpers.ts";

const models = [
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-sol",
  "gpt-6-luna",
  "claude-fable-5-2",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
];
describe("current model reasoning validation", () => {
  test.each(models)("dispatches supported effort and rejects none for %s", async (model) => {
    const client = new MockClient(new MockStream([], buildResponse()));
    await runOracle(
      { model, prompt: "Synthetic effort forwarding", reasoningEffort: "max", background: false },
      { apiKey: "synthetic", client, log: () => {} },
    );
    expect(client.lastRequest?.reasoning?.effort).toBe("max");
    const factory = vi.fn(() => client);
    await expect(
      runOracle(
        { model, prompt: "Synthetic validation", reasoningEffort: "none" },
        { apiKey: "synthetic", clientFactory: factory, log: () => {} },
      ),
    ).rejects.toThrow("not supported");
    expect(factory).not.toHaveBeenCalled();
  });
  test("rejects retired models and oversized outputs before dispatch", async () => {
    const factory = vi.fn();
    for (const [model, maxOutput, message] of [
      ["claude-4.1-opus", undefined, "retired"],
      ["gemini-4-carbon", 65_537, "65536 output tokens"],
    ] as const) {
      await expect(
        runOracle(
          { model, prompt: "Synthetic validation before dispatch", maxOutput },
          { apiKey: "synthetic", clientFactory: factory, log: () => {} },
        ),
      ).rejects.toThrow(message);
    }
    expect(factory).not.toHaveBeenCalled();
  });
  test("keeps OpenAI mode independent from effort and refuses it for Claude", async () => {
    const client = new MockClient(new MockStream([], buildResponse()));
    await runOracle(
      {
        model: "gpt-6.2-astra",
        prompt: "Synthetic Pro mode forwarding check",
        reasoningMode: "pro",
        reasoningEffort: "low",
        background: false,
      },
      { apiKey: "synthetic", client, log: () => {} },
    );
    expect(client.lastRequest?.reasoning).toEqual({ mode: "pro", effort: "low" });
    await expect(
      runOracle(
        { model: "claude-opus-5-5", prompt: "Synthetic invalid mode", reasoningMode: "pro" },
        { apiKey: "synthetic", client, log: () => {} },
      ),
    ).rejects.toThrow('Reasoning mode "pro" is not supported');
  });
});

test.each(["gpt-5.6-terra", "gpt-5.6-luna"])(
  "keeps none effort and Pro mode available for %s",
  async (model) => {
    const client = new MockClient(new MockStream([], buildResponse()));
    await runOracle(
      {
        model,
        prompt: "Synthetic legacy capability check",
        reasoningEffort: "none",
        reasoningMode: "pro",
        background: false,
      },
      { apiKey: "synthetic", client, log: () => {} },
    );
    expect(client.lastRequest?.reasoning).toEqual({ effort: "none", mode: "pro" });
  },
);
