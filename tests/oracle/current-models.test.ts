import { describe, expect, it, vi, afterEach } from "vitest";
import {
  DEFAULT_MODEL,
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_GEMINI_MODEL,
  MODEL_CONFIGS,
} from "../../src/oracle/config.js";
import { resolveApiModel, inferModelFromLabel } from "../../src/cli/options.js";
import { resolveModelConfig } from "../../src/oracle/modelResolver.js";
import { resolveGeminiModelId } from "../../src/oracle/geminiModels.js";
import { resolveGeminiWebModel } from "../../src/gemini-web/models.js";
import { createClaudeClient } from "../../src/oracle/claude.js";
import { buildRequestBody } from "../../src/oracle/request.js";
import { normalizeThinkingTimeLevel } from "../../src/oracle/thinkingTime.js";

const currentModels = [
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "claude-fable-5-2",
  "claude-opus-5-6",
  "claude-sonnet-5-6",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "gemini-4-carbon",
  "gemini-4-neon",
  "gemini-4-hydrogen",
  "gemini-4-argon",
  "gemini-3.8-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash-lite",
];

describe("current public model catalog", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("uses current defaults and public display-name aliases", () => {
    expect(DEFAULT_MODEL).toBe("gpt-6.3-astra");
    expect(resolveApiModel("latest")).toBe(DEFAULT_MODEL);
    expect(resolveApiModel("claude")).toBe(DEFAULT_CLAUDE_MODEL);
    expect(DEFAULT_CLAUDE_MODEL).toBe("claude-opus-5-6");
    expect(resolveApiModel("gemini")).toBe(DEFAULT_GEMINI_MODEL);
    expect(resolveApiModel("Claude Sonnet 5.5")).toBe("claude-sonnet-5-5");
    expect(resolveApiModel("Claude Opus 5.5")).toBe("claude-opus-5-5");
    expect(resolveApiModel("Claude Sonnet 5.6")).toBe("claude-sonnet-5-6");
    expect(resolveApiModel("Claude Opus 5.6")).toBe("claude-opus-5-6");
    expect(resolveApiModel("GPT-6.2 Sol")).toBe("gpt-6.2-sol");
    expect(resolveApiModel("GPT-6.3 Astra")).toBe(DEFAULT_MODEL);
    expect(inferModelFromLabel("GPT-6.3 Astra")).toBe(DEFAULT_MODEL);
    expect(inferModelFromLabel("GPT-6.2 Astra")).toBe("gpt-6.2-astra");
    expect(resolveApiModel("haiku")).toBe("claude-haiku-5-5");
    expect(resolveApiModel("opus")).toBe(DEFAULT_CLAUDE_MODEL);
    expect(normalizeThinkingTimeLevel("max")).toBe("max");
  });
  it.each(["GPT-6.3 Astra Pro", "gpt-6.3-astra-heavy", "gpt-6.3-astra-ultrafast"])(
    "rejects unsupported variant %s instead of falling back",
    (label) => {
      expect(() => resolveApiModel(label)).toThrow("GPT-6.3 Astra does not support");
      expect(() => inferModelFromLabel(label)).toThrow("GPT-6.3 Astra does not support");
    },
  );
  it.each(currentModels)("resolves %s locally and preserves the on-wire ID", async (model) => {
    const fetcher = vi.fn(() => {
      throw new Error("Unexpected catalog call");
    });
    expect(resolveApiModel(model)).toBe(model);
    const config = await resolveModelConfig(model, { fetcher });
    expect(fetcher).not.toHaveBeenCalled();
    const body = buildRequestBody({
      modelConfig: config,
      systemPrompt: "Synthetic",
      userPrompt: "OK",
      searchEnabled: false,
    });
    expect(body.model).toBe(model);
    expect(config.inputLimit).toBeGreaterThan(0);
    expect(config.maxOutputTokens).toBeGreaterThan(0);
  });
  it("retains explicit served and custom IDs instead of applying a fuzzy family alias", () => {
    expect(resolveApiModel("claude-sonnet-4-6")).toBe("claude-4.6-sonnet");
    expect(resolveApiModel("claude-opus-4-6")).toBe("claude-opus-4-6");
    expect(resolveApiModel("claude-custom-example")).toBe("claude-custom-example");
    expect(resolveApiModel("gemini-4-custom")).toBe("gemini-4-custom");
    expect(resolveGeminiModelId("gemini-3-pro")).toBe("gemini-3.1-pro-preview");
    expect(MODEL_CONFIGS["gpt-5.6"].apiModel).toBe("gpt-5.6-sol");
  });
  it("keeps budgets within supported price tiers and records retirement", () => {
    expect(MODEL_CONFIGS["gpt-6.3-astra"]).toMatchObject({
      inputLimit: 272_000,
      maxOutputTokens: 128_000,
      reasoning: { effort: "medium" },
      pricing: {
        inputPerToken: 8e-6,
        cachedInputPerToken: 0.4 / 1_000_000,
        cacheWritePerToken: 10e-6,
        outputPerToken: 40e-6,
      },
    });
    expect(MODEL_CONFIGS["gpt-6.2-astra"].pricing).toEqual({
      inputPerToken: 8e-6,
      outputPerToken: 40e-6,
    });
    expect(MODEL_CONFIGS["gpt-6.2-astra"].inputLimit).toBe(272_000);
    expect(MODEL_CONFIGS["claude-haiku-5-5"].inputLimit).toBe(100_000);
    expect(
      MODEL_CONFIGS["gemini-4-carbon"].inputLimit +
        MODEL_CONFIGS["gemini-4-carbon"].maxOutputTokens!,
    ).toBe(1_048_576);
    expect(MODEL_CONFIGS["claude-4.1-opus"].lifecycle).toBe("retired");
    expect(MODEL_CONFIGS["gemini-4-argon"].retirementDate).toBe("2026-12-15");
  });
  it.each(["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen", "gemini-3.8-flash"])(
    "refuses an unverified web route for %s",
    (model) => {
      expect(() => resolveGeminiWebModel(model)).toThrow("Use --engine api");
    },
  );
  it.each([
    ["claude-opus-5-6", "medium", 4, 20, 0.2],
    ["claude-sonnet-5-6", "medium", 2, 10, 0.1],
    ["claude-opus-5-5", "medium", 4, 20, 0.2],
    ["claude-sonnet-5-5", "high", 2, 10, 0.1],
    ["claude-fable-5-2", "high", 8, 40, 0.2],
    ["claude-haiku-5-5", "medium", 0.1, 0.5, 0.01],
  ] as const)(
    "uses the documented default effort and rates for %s",
    async (model, effort, input, output, read) => {
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json({
          id: "synthetic",
          content: [
            { type: "thinking", thinking: "", signature: "fixture" },
            { type: "text", text: "OK" },
          ],
          usage: { input_tokens: 2, output_tokens: 3 },
        }),
      );
      vi.stubGlobal("fetch", fetcher);
      const config = MODEL_CONFIGS[model];
      expect(config).toMatchObject({
        inputLimit: model === "claude-haiku-5-5" ? 100_000 : 1_000_000,
        maxOutputTokens: 128_000,
        pricing: {
          inputPerToken: input / 1_000_000,
          outputPerToken: output / 1_000_000,
          cachedInputPerToken: read / 1_000_000,
        },
      });
      const body = buildRequestBody({
        modelConfig: config,
        systemPrompt: "Synthetic system",
        userPrompt: "OK",
        searchEnabled: false,
        maxOutputTokens: 123,
      });
      const result = await createClaudeClient("synthetic-key", config.model).responses.create(body);
      const payload = JSON.parse(fetcher.mock.calls[0]![1]!.body as string);
      expect(payload).toEqual({
        model,
        system: "Synthetic system",
        messages: [{ role: "user", content: "OK" }],
        stream: false,
        max_tokens: 123,
        thinking: { type: "adaptive" },
        output_config: { effort },
      });
      expect(result.output_text).toEqual(["OK"]);
      expect(result.usage?.total_tokens).toBe(5);
    },
  );
});
