import { describe, expect, test, vi } from "vitest";
import { runOracle } from "@src/oracle.ts";
import { createClaudeClient } from "@src/oracle/claude.js";
import { MockClient, MockStream, buildResponse } from "./helpers.ts";

const models = [
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-sol",
  "gpt-6-luna",
  "claude-fable-5-2",
  "claude-opus-5-6",
  "claude-sonnet-5-6",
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
    if (model.startsWith("claude-")) {
      for (const reasoningMode of ["pro", "standard"] as const) {
        await expect(
          runOracle(
            { model, prompt: "Synthetic invalid mode", reasoningMode },
            { apiKey: "synthetic", clientFactory: factory, log: () => {} },
          ),
        ).rejects.toThrow("not supported");
      }
    }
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
  test("rejects Astra 6.3 Pro before creating a client", async () => {
    const clientFactory = vi.fn();
    await expect(
      runOracle(
        { model: "gpt-6.3-astra", prompt: "Synthetic invalid mode", reasoningMode: "pro" },
        { apiKey: "synthetic", clientFactory, log: () => {} },
      ),
    ).rejects.toThrow(
      'Reasoning mode "pro" is not supported for gpt-6.3-astra. Use --model gpt-6.2-astra --reasoning-mode pro',
    );
    expect(clientFactory).not.toHaveBeenCalled();
  });
  test("prices Astra 6.3 cache reads and writes once and preserves total usage", async () => {
    const response = buildResponse();
    Object.assign(response.usage, {
      input_tokens_details: { cached_tokens: 5, cache_write_tokens: 3 },
      total_tokens: 15,
    });
    const client = new MockClient(new MockStream([], response));
    const result = await runOracle(
      {
        model: "gpt-6.3-astra",
        prompt: "Synthetic standard mode",
        reasoningMode: "standard",
        background: false,
      },
      { apiKey: "synthetic", client, log: () => {} },
    );
    expect(client.lastRequest?.reasoning).toEqual({ mode: "standard", effort: "medium" });
    expect(result.mode).toBe("live");
    if (result.mode === "live") {
      expect(result.usage.inputTokens).toBe(10);
      expect(result.usage.cost).toBeCloseTo((2 * 8 + 5 * 0.4 + 3 * 10 + 5 * 40) / 1_000_000, 10);
    }
  });
  test.each([
    { uncached: 88_000, inputRate: 0.1, outputRate: 0.5 },
    { uncached: 88_001, inputRate: 0.5, outputRate: 2.5 },
  ])(
    "prices the entire Haiku prompt including cache reads and writes at $uncached uncached tokens",
    async ({ uncached, inputRate, outputRate }) => {
      const model = "claude-haiku-5-5";
      const request = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json({
          id: "synthetic",
          content: [{ type: "text", text: "OK" }],
          usage: {
            input_tokens: uncached,
            cache_read_input_tokens: 9_000,
            cache_creation_input_tokens: 3_000,
            cache_creation: { ephemeral_5m_input_tokens: 2_000, ephemeral_1h_input_tokens: 1_000 },
            output_tokens: 1_000,
          },
        }),
      );
      try {
        const result = await runOracle(
          { model, prompt: "Synthetic cached request", maxInput: 200_000, reasoningEffort: "low" },
          {
            apiKey: "synthetic",
            client: createClaudeClient("synthetic", model),
            log: () => {},
            allowStdout: false,
          },
        );
        expect(JSON.parse(request.mock.calls[0]![1]!.body as string).output_config).toEqual({
          effort: "low",
        });
        expect(result.mode).toBe("live");
        if (result.mode === "live") {
          expect(result.usage.inputTokens).toBe(uncached + 12_000);
          expect(result.usage.totalTokens).toBe(uncached + 13_000);
          const inputCost = (uncached + 9_000 * 0.1 + 2_000 * 1.25 + 1_000 * 2) * inputRate;
          expect(result.usage.cost).toBeCloseTo((inputCost + 1_000 * outputRate) / 1_000_000, 10);
        }
      } finally {
        request.mockRestore();
      }
    },
  );
  test("retains the cost of a partial Claude answer on the response error", async () => {
    const response = buildResponse();
    response.status = "incomplete";
    const client = new MockClient(new MockStream([], response));
    const log = vi.fn();
    const write = vi.fn(() => true);
    await expect(
      runOracle(
        { model: "claude-opus-5-6", prompt: "Synthetic incomplete answer" },
        { apiKey: "synthetic", client, log, write, allowStdout: false },
      ),
    ).rejects.toMatchObject({
      usage: { inputTokens: 10, outputTokens: 5, cost: expect.closeTo(0.00014, 10) },
    });
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/\$.*↑10 ↓5.*incomplete/));
    expect(write).toHaveBeenCalledWith("Hello world");
  });
  test("keeps OpenAI mode independent from effort", async () => {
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
