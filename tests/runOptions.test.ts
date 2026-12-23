import { describe, expect, it } from "vitest";
import { resolveRunOptionsFromConfig } from "../src/cli/runOptions.js";
import { estimateRequestTokens } from "../src/oracle/tokenEstimate.js";
import { DEFAULT_MODEL, MODEL_CONFIGS } from "../src/oracle/config.js";

describe("resolveRunOptionsFromConfig", () => {
  const basePrompt = "This prompt is comfortably above twenty characters.";

  it("uses config engine when none provided and env lacks OPENAI_API_KEY", () => {
    const { resolvedEngine } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      userConfig: { engine: "browser" },
      env: {},
    });
    expect(resolvedEngine).toBe("browser");
  });

  it("prefers explicit engine over config", () => {
    const { resolvedEngine } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      engine: "api",
      userConfig: { engine: "browser" },
    });
    expect(resolvedEngine).toBe("api");
  });

  it("does not treat a browser config default as explicit when API is requested", () => {
    const { runOptions, resolvedEngine } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "claude-4.6-sonnet",
      engine: "api",
      userConfig: { engine: "browser" },
    });
    expect(resolvedEngine).toBe("api");
    expect(runOptions.model).toBe("claude-4.6-sonnet");
  });

  it("lets ORACLE_ENGINE=api override a browser config default for API-only models", () => {
    const env = { ORACLE_ENGINE: "api" } as NodeJS.ProcessEnv;
    const { runOptions, resolvedEngine } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gemini-3.1-pro",
      userConfig: { engine: "browser" },
      env,
    });
    expect(resolvedEngine).toBe("api");
    expect(runOptions.model).toBe("gemini-3.1-pro");
  });

  it("retains the API default when model is not provided", () => {
    const { runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
    });
    expect(runOptions.model).toBe(DEFAULT_MODEL);
  });

  it("uses config model when caller does not provide one", () => {
    const { runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      engine: "api",
      userConfig: { model: "gpt-5.1" },
    });
    expect(runOptions.model).toBe("gpt-5.1");
  });

  it("threads modelOverrides and sets effectiveModelId from the override apiModel", () => {
    const { runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      engine: "api",
      model: "gpt-5.5",
      userConfig: {
        modelOverrides: {
          "gpt-5.5": { apiModel: "gateway-model", reasoning: { effort: "xhigh" } },
        },
      },
    });
    // The override apiModel must become the on-wire model id (run.ts sets requestBody.model = effectiveModelId).
    expect(runOptions.effectiveModelId).toBe("gateway-model");
    expect(runOptions.modelOverrides?.["gpt-5.5"]?.apiModel).toBe("gateway-model");
  });

  it("lets modelOverrides.apiModel win over Gemini alias remapping", () => {
    const { runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      engine: "api",
      model: "gemini-3-pro",
      userConfig: {
        modelOverrides: { "gemini-3-pro": { apiModel: "gateway-model" } },
      },
    });
    expect(runOptions.effectiveModelId).toBe("gateway-model");
  });

  it("ignores API model overrides in browser mode", () => {
    const { runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      engine: "browser",
      model: "gpt-5.5",
      userConfig: {
        modelOverrides: { "gpt-5.5": { apiModel: "gateway-model" } },
      },
    });
    expect(runOptions.effectiveModelId).toBe("gpt-5.5");
    expect(runOptions.modelOverrides).toBeUndefined();
  });

  it("appends prompt suffix from config", () => {
    const { runOptions } = resolveRunOptionsFromConfig({
      prompt: "Hi there, this exceeds twenty characters.",
      userConfig: { promptSuffix: "// signed" },
    });
    expect(runOptions.prompt).toBe("Hi there, this exceeds twenty characters.\n// signed");
  });

  it("honors search off", () => {
    const { runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      userConfig: { search: "off" },
    });
    expect(runOptions.search).toBe(false);
  });

  it("uses heartbeatSeconds from config", () => {
    const { runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      userConfig: { heartbeatSeconds: 5 },
    });
    expect(runOptions.heartbeatIntervalMs).toBe(5000);
  });

  it("uses maxFileSizeBytes from config", () => {
    const { runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      userConfig: { maxFileSizeBytes: 2_097_152 },
    });
    expect(runOptions.maxFileSizeBytes).toBe(2_097_152);
  });

  it("lets ORACLE_MAX_FILE_SIZE_BYTES override config", () => {
    const env = {} as NodeJS.ProcessEnv;
    env.ORACLE_MAX_FILE_SIZE_BYTES = "3145728";
    const { runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      userConfig: { maxFileSizeBytes: 2_097_152 },
      env,
    });
    expect(runOptions.maxFileSizeBytes).toBe(3_145_728);
  });

  it("passes filesReport/background from config", () => {
    const { runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      userConfig: { filesReport: true, background: false },
    });
    expect(runOptions.filesReport).toBe(true);
    expect(runOptions.background).toBe(false);
  });

  it("includes apiBaseUrl from config", () => {
    const { runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      userConfig: { apiBaseUrl: "https://proxy.test/v1" },
    });
    expect(runOptions.baseUrl).toBe("https://proxy.test/v1");
  });

  it("falls back to OPENAI_BASE_URL env", () => {
    const env = {} as NodeJS.ProcessEnv;
    env.OPENAI_BASE_URL = "https://env.example/v2";
    const { runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      env,
    });
    expect(runOptions.baseUrl).toBe("https://env.example/v2");
  });

  it("hydrates Azure options from env when Azure endpoint selects API mode", () => {
    const env = {
      AZURE_OPENAI_ENDPOINT: "https://example-resource.openai.azure.com/",
      AZURE_OPENAI_DEPLOYMENT: "my-gpt",
      AZURE_OPENAI_API_VERSION: "2024-10-21",
    } as NodeJS.ProcessEnv;
    const { runOptions, resolvedEngine } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gpt-5.1",
      env,
    });
    expect(resolvedEngine).toBe("api");
    expect(runOptions.model).toBe("gpt-5.1");
    expect(runOptions.effectiveModelId).toBe("gpt-5.1");
    expect(runOptions.azure).toEqual({
      endpoint: "https://example-resource.openai.azure.com/",
      deployment: "my-gpt",
      apiVersion: "2024-10-21",
    });
  });

  it("keeps browser-capable Gemini in browser mode when Azure endpoint is present", () => {
    const env = {
      AZURE_OPENAI_ENDPOINT: "https://example-resource.openai.azure.com/",
    } as NodeJS.ProcessEnv;
    const { runOptions, resolvedEngine } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gemini-3-pro",
      env,
    });
    expect(resolvedEngine).toBe("browser");
    expect(runOptions.model).toBe("gemini-3-pro");
  });

  it("honors ORACLE_ENGINE=browser instead of auto-selecting Azure API", () => {
    const env = {
      AZURE_OPENAI_ENDPOINT: "https://example-resource.openai.azure.com/",
      AZURE_OPENAI_DEPLOYMENT: "configured-gpt",
      ORACLE_ENGINE: "browser",
    } as NodeJS.ProcessEnv;
    const { runOptions, resolvedEngine } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gpt-5.1",
      env,
    });
    expect(resolvedEngine).toBe("browser");
    expect(runOptions.model).toBe("gpt-5.2");
  });

  it("honors browser config instead of auto-selecting Azure API", () => {
    const env = {
      AZURE_OPENAI_ENDPOINT: "https://example-resource.openai.azure.com/",
      AZURE_OPENAI_DEPLOYMENT: "configured-gpt",
    } as NodeJS.ProcessEnv;
    const { runOptions, resolvedEngine } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gpt-5.1",
      userConfig: { engine: "browser" },
      env,
    });
    expect(resolvedEngine).toBe("browser");
    expect(runOptions.model).toBe("gpt-5.2");
  });

  it("keeps browser-capable Gemini in browser mode when Azure endpoint comes from config", () => {
    const { runOptions, resolvedEngine } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gemini-3-pro",
      userConfig: {
        azure: {
          endpoint: "https://configured.openai.azure.com/",
        },
      },
      env: {},
    });
    expect(resolvedEngine).toBe("browser");
    expect(runOptions.model).toBe("gemini-3-pro");
  });

  it("does not select API mode for an Azure key without an endpoint", () => {
    const env = { AZURE_OPENAI_API_KEY: "az-test" } as NodeJS.ProcessEnv;
    const { runOptions, resolvedEngine } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gpt-5.1",
      env,
    });
    expect(resolvedEngine).toBe("browser");
    expect(runOptions.azure).toBeUndefined();
  });

  it("hydrates Azure options from config and selects API mode", () => {
    const { runOptions, resolvedEngine } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gpt-5.1",
      userConfig: {
        azure: {
          endpoint: "https://configured.openai.azure.com/",
          deployment: "configured-gpt",
        },
      },
      env: {},
    });
    expect(resolvedEngine).toBe("api");
    expect(runOptions.model).toBe("gpt-5.1");
    expect(runOptions.effectiveModelId).toBe("gpt-5.1");
    expect(runOptions.azure).toEqual({
      endpoint: "https://configured.openai.azure.com/",
      deployment: "configured-gpt",
      apiVersion: undefined,
    });
  });

  it("keeps browser engine for gemini when auto-detected (no API key)", () => {
    const { runOptions, resolvedEngine, engineCoercedToApi } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gemini-3-pro",
      env: {},
    });
    expect(resolvedEngine).toBe("browser");
    expect(engineCoercedToApi).toBe(false);
    expect(runOptions.model).toBe("gemini-3-pro");
  });

  it("keeps browser engine for gemini-3.1-pro when auto-detected without an API key", () => {
    const { runOptions, resolvedEngine, engineCoercedToApi } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gemini-3.1-pro",
      env: {},
    });
    expect(resolvedEngine).toBe("browser");
    expect(engineCoercedToApi).toBe(false);
    expect(runOptions.model).toBe("gemini-3.1-pro");
    expect(runOptions.effectiveModelId).toBe("gemini-3.1-pro-preview");
  });

  it.each(["gemini-3.1-flash-lite", "gemini-3.5-flash", "gemini-3.1-pro"])(
    "accepts browser engine explicitly set for %s",
    (model) => {
      const { resolvedEngine, runOptions } = resolveRunOptionsFromConfig({
        prompt: basePrompt,
        model,
        engine: "browser",
      });
      expect(resolvedEngine).toBe("browser");
      expect(runOptions.model).toBe(model);
    },
  );

  it("uses the API model id for current Gemini API models", () => {
    const flash = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gemini-3.5-flash",
      engine: "api",
    });
    const lite = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gemini-3.1-flash-lite",
      engine: "api",
    });

    expect(flash.runOptions.effectiveModelId).toBe("gemini-3.5-flash");
    expect(lite.runOptions.effectiveModelId).toBe("gemini-3.1-flash-lite");
  });

  it("accepts browser engine explicitly set for gemini", () => {
    const { resolvedEngine, runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gemini-3-pro",
      engine: "browser",
    });
    expect(resolvedEngine).toBe("browser");
    expect(runOptions.model).toBe("gemini-3-pro");
  });

  it("accepts browser engine in config when model is gemini", () => {
    const { resolvedEngine, runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gemini-3-pro",
      userConfig: { engine: "browser" },
    });
    expect(resolvedEngine).toBe("browser");
    expect(runOptions.model).toBe("gemini-3-pro");
  });

  it("maps browser engine legacy GPT targets to gpt-5.2", () => {
    const { resolvedEngine, runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gpt-5.1",
      engine: "browser",
    });
    expect(resolvedEngine).toBe("browser");
    expect(runOptions.model).toBe("gpt-5.2");
  });

  it("keeps GPT-5.6 aliases in explicit browser runs", () => {
    const family = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gpt-5.6",
      engine: "browser",
    });
    expect(family.resolvedEngine).toBe("browser");
    expect(family.runOptions.model).toBe("gpt-5.6");

    const sol = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gpt-5.6-sol",
      engine: "browser",
    });
    expect(sol.resolvedEngine).toBe("browser");
    expect(sol.runOptions.model).toBe("gpt-5.6-sol");
  });

  it("keeps GPT-5.6 aliases in API and multi-model runs", () => {
    const single = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gpt-5.6",
      engine: "api",
    });
    expect(single.resolvedEngine).toBe("api");
    expect(single.runOptions.model).toBe("gpt-5.6");

    const multi = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      models: ["gpt-5.6-sol", "gpt-5.5"],
      engine: "browser",
    });
    expect(multi.resolvedEngine).toBe("api");
    expect(multi.runOptions.models).toEqual(["gpt-5.6-sol", "gpt-5.5"]);
  });

  it.each(["gpt-5.6", "gpt-5.6-sol"] as const)("caps %s at the flat-price boundary", (model) => {
    expect(MODEL_CONFIGS[model]).toMatchObject({
      provider: "openai",
      inputLimit: 272_000,
      pricing: {
        inputPerToken: 5 / 1_000_000,
        outputPerToken: 30 / 1_000_000,
      },
    });
  });

  it("preserves unrelated slashless 5.6 model ids in API runs", () => {
    const { resolvedEngine, runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "vendor-5.6-large",
      engine: "api",
    });
    expect(resolvedEngine).toBe("api");
    expect(runOptions.model).toBe("vendor-5.6-large");

    const officialSibling = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gpt-5.6-luna",
      engine: "api",
    });
    expect(officialSibling.runOptions.model).toBe("gpt-5.6-luna");
  });

  it("maps browser engine Pro aliases to GPT-5.6 Sol", () => {
    const { resolvedEngine, runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gpt-5.1-pro",
      engine: "browser",
    });
    expect(resolvedEngine).toBe("browser");
    expect(runOptions.model).toBe("gpt-5.6-sol");
  });

  it("maps browser engine gpt-5.4-pro to the current ChatGPT Pro target", () => {
    const { resolvedEngine, runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gpt-5.4-pro",
      engine: "browser",
    });
    expect(resolvedEngine).toBe("browser");
    expect(runOptions.model).toBe("gpt-5.6-sol");
  });

  it("maps browser engine gpt-6-pro to gpt-6-pro", () => {
    const { resolvedEngine, runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gpt-6-pro",
      engine: "browser",
    });
    expect(resolvedEngine).toBe("browser");
    expect(runOptions.model).toBe("gpt-6-pro");
  });

  it("rejects gpt-6-pro for API engine runs", () => {
    expect(() =>
      resolveRunOptionsFromConfig({
        prompt: basePrompt,
        model: "gpt-6-pro",
        engine: "api",
      }),
    ).toThrow("Use --model gpt-6-astra --reasoning-mode pro");
  });

  it("keeps gpt-5.4-pro unchanged for API engine runs", () => {
    const { resolvedEngine, runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gpt-5.4-pro",
      engine: "api",
    });
    expect(resolvedEngine).toBe("api");
    expect(runOptions.model).toBe("gpt-5.4-pro");
  });

  it("forces api engine for gpt-5.1-codex when engine is auto-detected", () => {
    const { resolvedEngine, runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gpt-5.1-codex",
      env: {},
    });
    expect(resolvedEngine).toBe("api");
    expect(runOptions.model).toBe("gpt-5.1-codex");
  });

  it("coerces browser engine to api for gpt-5.1-codex", () => {
    const { resolvedEngine, engineCoercedToApi } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gpt-5.1-codex",
      engine: "browser",
    });
    expect(resolvedEngine).toBe("api");
    expect(engineCoercedToApi).toBe(true);
  });

  it("coerces browser engine to api for multi-model codex runs", () => {
    const { resolvedEngine } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      models: ["gpt-5.1-codex", "gpt-5.2-pro"],
      engine: "browser",
    });
    expect(resolvedEngine).toBe("api");
  });

  it("rejects browser config defaults for multi-model non-browser runs", () => {
    expect(() =>
      resolveRunOptionsFromConfig({
        prompt: basePrompt,
        models: ["gpt-5.1", "claude-4.6-sonnet"],
        userConfig: { engine: "browser" },
        env: {},
      }),
    ).toThrow(/Browser engine only supports GPT and Gemini/);
  });

  it("normalizes shorthand multi-model entries", () => {
    const { runOptions } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      models: ["gpt-5.1", "gemini", "sonnet", "claude-sonnet-5-5", "opus", "claude-opus-5-5"],
    });

    expect(runOptions.model).toBe("gpt-5.1");
    expect(runOptions.models).toEqual([
      "gpt-5.1",
      "gemini-4-carbon",
      "claude-sonnet-5-6",
      "claude-sonnet-5-5",
      "claude-opus-5-6",
      "claude-opus-5-5",
    ]);
  });

  it("rejects browser engine for grok when explicitly set", () => {
    expect(() =>
      resolveRunOptionsFromConfig({
        prompt: basePrompt,
        model: "grok",
        engine: "browser",
      }),
    ).toThrow(/Browser engine only supports GPT and Gemini/);
  });

  it("forces api engine for grok when auto-selected browser and applies XAI base url", () => {
    // biome-ignore lint/style/useNamingConvention: env var is uppercase by convention
    const env: NodeJS.ProcessEnv = { XAI_BASE_URL: "https://api.example/v1" } as NodeJS.ProcessEnv;
    const { runOptions, resolvedEngine, engineCoercedToApi } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "grok",
      env,
    });
    expect(runOptions.model).toBe("grok-4.1");
    expect(resolvedEngine).toBe("api");
    expect(engineCoercedToApi).toBe(true);
    expect(runOptions.baseUrl).toBe("https://api.example/v1");
  });

  it("rejects gpt-6-pro when multi-model request coerces browser engine to api mode", () => {
    expect(() =>
      resolveRunOptionsFromConfig({
        prompt: basePrompt,
        engine: "browser",
        models: ["gpt-6-pro"],
      }),
    ).toThrow(/GPT-6 Pro is an API reasoning mode, not a model slug/);
  });

  it("rejects gpt-6-pro when implicit browser engine is coerced to api mode by Azure endpoint", () => {
    const env: NodeJS.ProcessEnv = {
      AZURE_OPENAI_ENDPOINT: "https://example-resource.openai.azure.com/",
      AZURE_OPENAI_DEPLOYMENT: "my-gpt",
    } as NodeJS.ProcessEnv;
    expect(() =>
      resolveRunOptionsFromConfig({
        prompt: basePrompt,
        model: "gpt-6-pro",
        env,
      }),
    ).toThrow(/GPT-6 Pro is an API reasoning mode, not a model slug/);
  });

  it("resolves gpt-6-pro when single-model browser engine is preserved", () => {
    const { runOptions, resolvedEngine } = resolveRunOptionsFromConfig({
      prompt: basePrompt,
      model: "gpt-6-pro",
      engine: "browser",
    });
    expect(resolvedEngine).toBe("browser");
    expect(runOptions.model).toBe("gpt-6-pro");
  });
});

describe("estimateRequestTokens", () => {
  const modelConfig = MODEL_CONFIGS["gpt-5.1"];

  it("includes instructions, input text, tools, reasoning, background/store, plus buffer", () => {
    const request = {
      model: "gpt-5.1",
      instructions: "sys",
      input: [
        {
          role: "user",
          content: [{ type: "input_text", text: "hello world" }],
        },
      ],
      tools: [{ type: "web_search_preview" }],
      reasoning: { effort: "high" },
      background: true,
      store: true,
    };
    const estimate = estimateRequestTokens(
      request as unknown as Parameters<typeof estimateRequestTokens>[0],
      modelConfig,
      10,
    );
    // Rough sanity: base tokenizer on text parts should be > 0; buffer ensures > base.
    expect(estimate).toBeGreaterThan(10);
  });

  it("adds buffer even with minimal input", () => {
    const request = {
      model: "gpt-5.1",
      instructions: "a",
      input: [{ role: "user", content: [{ type: "input_text", text: "b" }] }],
    };
    const estimate = estimateRequestTokens(
      request as unknown as Parameters<typeof estimateRequestTokens>[0],
      modelConfig,
      50,
    );
    expect(estimate).toBeGreaterThanOrEqual(50);
  });
});
