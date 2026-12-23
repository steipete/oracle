import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { runOracle } from "@src/oracle.ts";
import { resetOpenRouterCatalogCacheForTest } from "@src/oracle/modelResolver.ts";
import { MockClient, MockStream, buildResponse } from "./helpers.ts";

describe("runOracle request payload", () => {
  beforeEach(() => {
    resetOpenRouterCatalogCacheForTest();
    // Routing tests must not depend on the live OpenRouter catalog.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ data: [] })),
    );
  });

  afterEach(() => {
    resetOpenRouterCatalogCacheForTest();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  test.each(["gpt-5.1-pro", "gpt-5.2-pro"] as const)(
    "maps %s to gpt-5.5-pro in API requests",
    async (model) => {
      const stream = new MockStream([], buildResponse());
      const client = new MockClient(stream);
      const logs: string[] = [];
      await runOracle(
        {
          prompt: "Alias check",
          model,
          background: false,
        },
        {
          apiKey: "sk-test",
          client,
          log: (msg: string) => logs.push(msg),
        },
      );
      expect(client.lastRequest?.model).toBe("gpt-5.5-pro");
      expect(logs.join("\n")).toContain("(API: gpt-5.5-pro)");
      expect(logs.join("\n")).toContain(model);
      expect(logs.join("\n")).toContain("OpenAI API uses `gpt-5.5-pro`");
    },
  );

  test.each([
    ["claude-opus-5-6", "anthropic/claude-opus-5.6"],
    ["claude-sonnet-5-6", "anthropic/claude-sonnet-5.6"],
    ["claude-opus-5-5", "anthropic/claude-opus-5.5"],
    ["claude-sonnet-5-5", "anthropic/claude-sonnet-5.5"],
  ])("routes the preselected %s through OpenRouter even without a catalog", async (model, id) => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
    const client = new MockClient(new MockStream([], buildResponse()));
    const options = {
      model,
      effectiveModelId: model,
      prompt: "Synthetic route",
      baseUrl: "https://openrouter.ai/api/v1",
    };
    const deps = { apiKey: "synthetic", client, log: () => {}, allowStdout: false };
    await runOracle(options, deps);
    expect(client.lastRequest?.model).toBe(id);
    await runOracle(
      { ...options, modelOverrides: { [model]: { apiModel: "custom/selected" } } },
      deps,
    );
    expect(client.lastRequest?.model).toBe("custom/selected");
  });

  test("sends GPT-5.6 Pro + max as reasoning options instead of a model slug", async () => {
    const stream = new MockStream([], buildResponse());
    const client = new MockClient(stream);
    const logs: string[] = [];
    await runOracle(
      {
        prompt: "Review this difficult architecture",
        model: "gpt-5.6-sol",
        reasoningEffort: "max",
        reasoningMode: "pro",
        background: false,
      },
      {
        apiKey: "sk-test",
        client,
        log: (msg: string) => logs.push(msg),
      },
    );
    expect(client.lastRequest?.model).toBe("gpt-5.6-sol");
    expect(client.lastRequest?.reasoning).toEqual({ effort: "max", mode: "pro" });
    expect(logs.join("\n")).toContain("Reasoning mode: pro");
    expect(logs.join("\n")).toContain("Reasoning effort: max");
    expect(logs.join("\n")).toContain("gpt-5.6-sol[pro/max]");
  });

  test.each(["none", "low", "medium", "high", "xhigh", "max"] as const)(
    "forwards GPT-5.6 reasoning effort %s",
    async (reasoningEffort) => {
      const stream = new MockStream([], buildResponse());
      const client = new MockClient(stream);
      await runOracle(
        {
          prompt: "Verify reasoning effort forwarding",
          model: "gpt-5.6-sol",
          reasoningEffort,
          background: false,
        },
        {
          apiKey: "sk-test",
          client,
          log: () => {},
        },
      );
      expect(client.lastRequest?.reasoning).toEqual({ effort: reasoningEffort });
    },
  );

  test.each(["standard", "pro"] as const)(
    "forwards GPT-5.6 reasoning mode %s",
    async (reasoningMode) => {
      const stream = new MockStream([], buildResponse());
      const client = new MockClient(stream);
      await runOracle(
        {
          prompt: "Verify reasoning mode forwarding",
          model: "gpt-5.6-sol",
          reasoningMode,
          background: false,
        },
        {
          apiKey: "sk-test",
          client,
          log: () => {},
        },
      );
      expect(client.lastRequest?.reasoning).toEqual({ effort: "xhigh", mode: reasoningMode });
    },
  );

  test.each([
    {
      options: { model: "gpt-5.5", reasoningMode: "pro" },
      message: "Use --model gpt-6.2-astra --reasoning-mode pro",
    },
    {
      options: { model: "gpt-5.6-sol", reasoningMode: "turbo" as "pro" },
      message: 'Invalid reasoning mode "turbo"',
    },
    {
      options: { model: "gpt-5.6-sol", reasoningEffort: "extreme" as "max" },
      message: 'Invalid reasoning effort "extreme"',
    },
    {
      options: { model: "gpt-5.5", reasoningEffort: "max" },
      message: "Use --model gpt-6.3-astra --reasoning-effort max",
    },
    {
      options: { model: "gpt-6-astra", reasoningEffort: "none" },
      message: 'Reasoning effort "none" is not supported for gpt-6-astra',
    },
    {
      options: { model: "gpt-5.6-sol", reasoningMode: "pro", baseUrl: "https://litellm.test/v1" },
      message: "requires the OpenAI or Azure OpenAI Responses API",
    },
  ] as const)("rejects $options before submitting", async ({ options, message }) => {
    const client = new MockClient(new MockStream([], buildResponse()));
    await expect(
      runOracle(
        { prompt: "Check reasoning", background: false, ...options },
        { apiKey: "sk-test", client, log: () => {} },
      ),
    ).rejects.toThrow(message);
    expect(client.lastRequest).toBeNull();
  });

  test("search enabled by default", async () => {
    const stream = new MockStream([], buildResponse());
    const client = new MockClient(stream);
    await runOracle(
      {
        prompt: "Default search",
        model: "gpt-5.2-pro",
        background: false,
      },
      {
        apiKey: "sk-test",
        client,
        log: () => {},
      },
    );
    expect(client.lastRequest?.tools).toEqual([{ type: "web_search_preview" }]);
  });

  test("passes baseUrl through to clientFactory", async () => {
    const stream = new MockStream([], buildResponse());
    const client = new MockClient(stream);
    const captured: Array<{ apiKey: string; baseUrl?: string }> = [];
    await runOracle(
      {
        prompt: "Custom endpoint",
        model: "gpt-5.2-pro",
        baseUrl: "https://litellm.test/v1",
        background: false,
      },
      {
        apiKey: "sk-test",
        clientFactory: (apiKey, options) => {
          captured.push({ apiKey, baseUrl: options?.baseUrl });
          return client;
        },
        log: () => {},
        write: () => true,
      },
    );
    expect(captured).toEqual([{ apiKey: "sk-test", baseUrl: "https://litellm.test/v1" }]);
  });

  test("does not fallback to OpenRouter for first-party models with explicit proxy baseUrl", async () => {
    vi.stubEnv("OPENAI_API_KEY", undefined);
    vi.stubEnv("OPENROUTER_API_KEY", "or-route-key");

    await expect(
      runOracle(
        {
          prompt: "Custom endpoint route",
          model: "gpt-5.4",
          baseUrl: "https://litellm.test/v1",
          background: false,
        },
        {
          log: () => {},
          write: () => true,
        },
      ),
    ).rejects.toThrow(/Missing OPENAI_API_KEY/);
  });

  test("logs the first-party OpenAI route", async () => {
    const stream = new MockStream([], buildResponse());
    const client = new MockClient(stream);
    const logs: string[] = [];
    await runOracle(
      {
        prompt: "Route check",
        model: "gpt-5.1",
        background: false,
      },
      {
        apiKey: "sk-test",
        client,
        log: (message: string) => logs.push(message),
      },
    );
    expect(logs.join("\n")).toContain(
      "Provider: OpenAI | base: api.openai.com | key: apiKey option",
    );
  });

  test("passes gemini custom baseUrl through to clientFactory", async () => {
    const stream = new MockStream([], buildResponse());
    const client = new MockClient(stream);
    const captured: Array<{ apiKey: string; baseUrl?: string; model?: string }> = [];
    await runOracle(
      {
        prompt: "Gemini custom endpoint",
        model: "gemini-3-pro",
        baseUrl: "https://litellm.test/v1",
        background: false,
      },
      {
        apiKey: "gk-test",
        clientFactory: (apiKey, options) => {
          captured.push({ apiKey, baseUrl: options?.baseUrl, model: options?.model });
          return client;
        },
        log: () => {},
        write: () => true,
      },
    );
    expect(captured).toEqual([
      { apiKey: "gk-test", baseUrl: "https://litellm.test/v1", model: "gemini-3-pro" },
    ]);
  });

  test("keeps explicit claude baseUrl even when ANTHROPIC_BASE_URL is set", async () => {
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://env.anthropic.test/v1");

    const stream = new MockStream([], buildResponse());
    const client = new MockClient(stream);
    const captured: Array<{ apiKey: string; baseUrl?: string; model?: string }> = [];
    await runOracle(
      {
        prompt: "Claude custom endpoint",
        model: "claude-4.6-sonnet",
        baseUrl: "https://litellm.test/v1",
        background: false,
      },
      {
        apiKey: "ak-test",
        clientFactory: (apiKey, options) => {
          captured.push({ apiKey, baseUrl: options?.baseUrl, model: options?.model });
          return client;
        },
        log: () => {},
        write: () => true,
      },
    );
    expect(captured).toEqual([
      { apiKey: "ak-test", baseUrl: "https://litellm.test/v1", model: "claude-4.6-sonnet" },
    ]);
  });

  test("does not auto-fallback to OpenRouter when provider is forced to OpenAI", async () => {
    vi.stubEnv("OPENAI_API_KEY", undefined);
    vi.stubEnv("OPENROUTER_API_KEY", "or-test");

    await expect(
      runOracle(
        {
          prompt: "Forced OpenAI should require OpenAI key",
          model: "gpt-5.1",
          provider: "openai",
          background: false,
        },
        {
          clientFactory: () => {
            throw new Error("clientFactory should not be called");
          },
          log: () => {},
          write: () => true,
        },
      ),
    ).rejects.toThrow(/Missing OPENAI_API_KEY/);
  });

  test("uses OpenAI credentials for forced OpenAI custom model ids", async () => {
    const stream = new MockStream([], buildResponse());
    const client = new MockClient(stream);
    const captured: Array<{ apiKey: string; baseUrl?: string }> = [];
    const logs: string[] = [];
    vi.stubEnv("OPENAI_API_KEY", "sk-openai");
    vi.stubEnv("OPENROUTER_API_KEY", "or-test");

    await runOracle(
      {
        prompt: "Forced OpenAI custom model",
        model: "o3-mini",
        provider: "openai",
        background: false,
      },
      {
        clientFactory: (apiKey, options) => {
          captured.push({ apiKey, baseUrl: options?.baseUrl });
          return client;
        },
        log: (message: string) => logs.push(message),
        write: () => true,
      },
    );

    expect(captured).toEqual([{ apiKey: "sk-openai", baseUrl: undefined }]);
    expect(client.lastRequest?.model).toBe("o3-mini");
    expect(logs.join("\n")).toContain(
      "Provider: OpenAI | base: api.openai.com | key: OPENAI_API_KEY",
    );
  });

  test("logs explicit key source for forced OpenAI custom model ids", async () => {
    const stream = new MockStream([], buildResponse());
    const client = new MockClient(stream);
    const logs: string[] = [];

    await runOracle(
      {
        prompt: "Forced OpenAI custom model",
        model: "o3-mini",
        provider: "openai",
        background: false,
      },
      {
        apiKey: "sk-test",
        client,
        log: (message: string) => logs.push(message),
        write: () => true,
      },
    );

    expect(logs.join("\n")).toContain(
      "Provider: OpenAI | base: api.openai.com | key: apiKey option",
    );
  });

  test.each([undefined, "https://api.anthropic.com"])(
    "routes provider-qualified IDs to OpenRouter with native key and base %s",
    async (nativeBase) => {
      const stream = new MockStream([], buildResponse());
      const client = new MockClient(stream);
      const captured: Array<{ apiKey: string; baseUrl?: string; model?: string }> = [];
      const logs: string[] = [];
      vi.stubEnv("ANTHROPIC_API_KEY", "ak-native");
      vi.stubEnv("ANTHROPIC_BASE_URL", nativeBase);
      vi.stubEnv("OPENROUTER_API_KEY", "or-route-key");

      await runOracle(
        {
          prompt: "Provider qualified route",
          model: "anthropic/claude-sonnet-4.5",
          background: false,
        },
        {
          clientFactory: (apiKey, options) => {
            captured.push({ apiKey, baseUrl: options?.baseUrl, model: options?.model });
            return client;
          },
          log: (message: string) => logs.push(message),
          write: () => true,
        },
      );

      expect(captured).toEqual([
        {
          apiKey: "or-route-key",
          baseUrl: "https://openrouter.ai/api/v1",
          model: "anthropic/claude-sonnet-4.5",
        },
      ]);
      expect(client.lastRequest?.model).toBe("anthropic/claude-sonnet-4.5");
      expect(logs.join("\n")).toContain(
        "Provider: OpenRouter | base: openrouter.ai/api/... | key: OPENROUTER_API_KEY",
      );
    },
  );

  test("preserves explicit baseUrl for provider-qualified model ids", async () => {
    const stream = new MockStream([], buildResponse());
    const client = new MockClient(stream);
    const captured: Array<{ apiKey: string; baseUrl?: string; model?: string }> = [];
    const logs: string[] = [];
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    vi.stubEnv("OPENROUTER_API_KEY", "or-route-key");

    await runOracle(
      {
        prompt: "Provider qualified proxy route",
        model: "anthropic/claude-sonnet-4.5",
        baseUrl: "https://litellm.test/v1",
        background: false,
      },
      {
        clientFactory: (apiKey, options) => {
          captured.push({ apiKey, baseUrl: options?.baseUrl, model: options?.model });
          return client;
        },
        log: (message: string) => logs.push(message),
        write: () => true,
      },
    );

    expect(captured).toEqual([
      {
        apiKey: "or-route-key",
        baseUrl: "https://litellm.test/v1",
        model: "anthropic/claude-sonnet-4.5",
      },
    ]);
    expect(logs.join("\n")).toContain(
      "Provider: OpenAI-compatible | base: litellm.test/v1 | key: OPENROUTER_API_KEY",
    );
  });

  test("logs explicit key source for provider-qualified custom proxy routes", async () => {
    const stream = new MockStream([], buildResponse());
    const client = new MockClient(stream);
    const logs: string[] = [];

    await runOracle(
      {
        prompt: "Provider qualified proxy route",
        model: "anthropic/claude-sonnet-4.5",
        baseUrl: "https://litellm.test/v1",
        background: false,
      },
      {
        apiKey: "proxy-test-key",
        client,
        log: (message: string) => logs.push(message),
        write: () => true,
      },
    );

    expect(logs.join("\n")).toContain(
      "Provider: OpenAI-compatible | base: litellm.test/v1 | key: apiKey option",
    );
  });

  test("routes provider-qualified ids through OpenRouter instead of native base URLs", async () => {
    const stream = new MockStream([], buildResponse());
    const client = new MockClient(stream);
    const captured: Array<{ apiKey: string; baseUrl?: string; model?: string }> = [];
    const logs: string[] = [];
    vi.stubEnv("OPENAI_API_KEY", "sk-native");
    vi.stubEnv("OPENROUTER_API_KEY", "or-route-key");

    await runOracle(
      {
        prompt: "Provider qualified native base route",
        model: "openai/gpt-4o-mini",
        baseUrl: "https://api.openai.com/v1",
        background: false,
      },
      {
        clientFactory: (apiKey, options) => {
          captured.push({ apiKey, baseUrl: options?.baseUrl, model: options?.model });
          return client;
        },
        log: (message: string) => logs.push(message),
        write: () => true,
      },
    );

    expect(captured).toEqual([
      {
        apiKey: "or-route-key",
        baseUrl: "https://openrouter.ai/api/v1",
        model: "openai/gpt-4o-mini",
      },
    ]);
    expect(logs.join("\n")).toContain(
      "Provider: OpenRouter | base: openrouter.ai/api/... | key: OPENROUTER_API_KEY",
    );
  });

  test("routes provider-qualified ids to OpenRouter before auto Azure env routing", async () => {
    const stream = new MockStream([], buildResponse());
    const client = new MockClient(stream);
    const captured: Array<{ apiKey: string; azure?: unknown; baseUrl?: string; model?: string }> =
      [];
    vi.stubEnv("AZURE_OPENAI_API_KEY", "az-route-key");
    vi.stubEnv("OPENAI_BASE_URL", undefined);
    vi.stubEnv("OPENROUTER_API_KEY", "or-route-key");

    await runOracle(
      {
        prompt: "Provider qualified OpenAI route",
        model: "openai/gpt-4o-mini",
        azure: {
          endpoint: "https://example-resource.openai.azure.com/",
          deployment: "gpt-prod",
        },
        background: false,
      },
      {
        clientFactory: (apiKey, options) => {
          captured.push({
            apiKey,
            azure: options?.azure,
            baseUrl: options?.baseUrl,
            model: options?.model,
          });
          return client;
        },
        log: () => {},
        write: () => true,
      },
    );

    expect(captured).toEqual([
      {
        apiKey: "or-route-key",
        azure: undefined,
        baseUrl: "https://openrouter.ai/api/v1",
        model: "openai/gpt-4o-mini",
      },
    ]);
  });

  test.each([
    { provider: "openai", model: "claude-4.6-sonnet" },
    { provider: "openai", model: "claude-3-haiku" },
    { provider: "openai", model: "anthropic/claude-sonnet-4.5" },
    { provider: "azure", model: "claude-4.6-sonnet", deployment: "my-claude" },
    { provider: "azure", model: "gemini-3-pro-preview", deployment: "my-gemini" },
    { provider: "azure", model: "google/gemini-3-pro-preview", deployment: "my-gemini" },
  ] as const)("rejects $model on forced $provider routes", async (row) => {
    const { model, provider } = row;
    const azure =
      provider === "azure"
        ? { endpoint: "https://my-azure.com/", deployment: row.deployment }
        : undefined;
    const client = new MockClient(new MockStream([], buildResponse()));
    await expect(
      runOracle(
        { prompt: "Check provider", model, provider, azure, background: false },
        { apiKey: azure ? "az-test" : "sk-test", clientFactory: () => client, log: () => {} },
      ),
    ).rejects.toThrow(`${azure ? "Azure OpenAI" : "OpenAI"} provider cannot run ${model}`);
    expect(client.lastRequest).toBeNull();
  });

  test("passes azure config to clientFactory, logs the route, and sends the deployment name as the Azure model", async () => {
    const stream = new MockStream([], buildResponse());
    const client = new MockClient(stream);
    const captured: Array<{ apiKey: string; azure?: unknown; resolvedModelId?: string }> = [];
    const logs: string[] = [];
    const azureOptions = {
      endpoint: "https://my-azure.com/",
      deployment: "gpt-4-test",
      apiVersion: "2024-01-01",
    };

    await runOracle(
      {
        prompt: "Azure test",
        model: "gpt-5.2-pro",
        azure: azureOptions,
        background: false,
      },
      {
        apiKey: "sk-test",
        clientFactory: (apiKey, options) => {
          captured.push({
            apiKey,
            azure: options?.azure,
            resolvedModelId: options?.resolvedModelId,
          });
          return client;
        },
        log: (message: string) => logs.push(message),
        write: () => true,
      },
    );
    expect(captured).toEqual([
      { apiKey: "sk-test", azure: azureOptions, resolvedModelId: "gpt-4-test" },
    ]);
    expect(client.lastRequest?.model).toBe("gpt-4-test");
    expect(logs.join("\n")).toContain(
      "Provider: Azure OpenAI | endpoint: my-azure.com | deployment: gpt-4-test | key: apiKey option",
    );
  });

  test("treats custom GPT model ids with an Azure endpoint as Azure OpenAI", async () => {
    const stream = new MockStream([], buildResponse());
    const client = new MockClient(stream);
    const captured: Array<{ apiKey: string; azure?: unknown; resolvedModelId?: string }> = [];
    const logs: string[] = [];
    const azureOptions = {
      endpoint: "https://my-azure.com/",
      deployment: "custom-gpt4o",
    };
    vi.stubEnv("AZURE_OPENAI_API_KEY", "az-test");

    await runOracle(
      {
        prompt: "Azure custom GPT",
        model: "gpt-4o",
        azure: azureOptions,
        background: false,
      },
      {
        clientFactory: (apiKey, options) => {
          captured.push({
            apiKey,
            azure: options?.azure,
            resolvedModelId: options?.resolvedModelId,
          });
          return client;
        },
        log: (message: string) => logs.push(message),
        write: () => true,
      },
    );

    expect(captured).toEqual([
      { apiKey: "az-test", azure: azureOptions, resolvedModelId: "custom-gpt4o" },
    ]);
    expect(client.lastRequest?.model).toBe("custom-gpt4o");
    expect(logs.join("\n")).toContain(
      "Provider: Azure OpenAI | endpoint: my-azure.com | deployment: custom-gpt4o | key: AZURE_OPENAI_API_KEY|OPENAI_API_KEY",
    );
  });

  test.each([undefined, "azure"] as const)(
    "routes a custom non-GPT model to its Azure deployment with provider %s",
    async (provider) => {
      const stream = new MockStream([], buildResponse());
      const client = new MockClient(stream);
      const captured: Array<{ apiKey: string; azure?: unknown; resolvedModelId?: string }> = [];
      const logs: string[] = [];
      const azureOptions = {
        endpoint: "https://my-azure.com/",
        deployment: "my-o3",
      };
      vi.stubEnv("AZURE_OPENAI_API_KEY", "az-test");

      await runOracle(
        {
          prompt: "Azure custom O-series deployment",
          model: "o3-mini",
          provider,
          azure: azureOptions,
          effectiveModelId: "o3-mini",
          background: false,
        },
        {
          clientFactory: (apiKey, options) => {
            captured.push({
              apiKey,
              azure: options?.azure,
              resolvedModelId: options?.resolvedModelId,
            });
            return client;
          },
          log: (message: string) => logs.push(message),
          write: () => true,
        },
      );

      expect(captured).toEqual([
        { apiKey: "az-test", azure: azureOptions, resolvedModelId: "my-o3" },
      ]);
      expect(client.lastRequest?.model).toBe("my-o3");
      expect(logs.join("\n")).toContain(
        "Provider: Azure OpenAI | endpoint: my-azure.com | deployment: my-o3 | key: AZURE_OPENAI_API_KEY|OPENAI_API_KEY",
      );
    },
  );

  test("rejects explicit Azure provider mode without an endpoint", async () => {
    const client = new MockClient(new MockStream([], buildResponse()));
    await expect(
      runOracle(
        {
          prompt: "Azure provider needs endpoint",
          model: "gpt-5.1",
          provider: "azure",
          background: false,
        },
        {
          apiKey: "sk-test",
          clientFactory: () => client,
          log: () => {},
          write: () => true,
        },
      ),
    ).rejects.toThrow(/--provider azure requires --azure-endpoint/);
    expect(client.lastRequest).toBeNull();
  });

  test("keeps explicit Azure provider routing ahead of OpenRouter base URLs", async () => {
    const stream = new MockStream([], buildResponse());
    const client = new MockClient(stream);
    const captured: Array<{
      apiKey: string;
      azure?: unknown;
      baseUrl?: string;
      resolvedModelId?: string;
    }> = [];
    const azureOptions = {
      endpoint: "https://my-azure.com/",
      deployment: "my-o3",
    };
    vi.stubEnv("AZURE_OPENAI_API_KEY", "az-test");
    vi.stubEnv("OPENROUTER_API_KEY", "or-test");

    await runOracle(
      {
        prompt: "Azure should win over OpenRouter",
        model: "o3-mini",
        provider: "azure",
        azure: azureOptions,
        baseUrl: "https://openrouter.ai/api/v1",
        background: false,
      },
      {
        clientFactory: (apiKey, options) => {
          captured.push({
            apiKey,
            azure: options?.azure,
            baseUrl: options?.baseUrl,
            resolvedModelId: options?.resolvedModelId,
          });
          return client;
        },
        log: () => {},
        write: () => true,
      },
    );

    expect(captured).toEqual([
      { apiKey: "az-test", azure: azureOptions, baseUrl: undefined, resolvedModelId: "my-o3" },
    ]);
    expect(client.lastRequest?.model).toBe("my-o3");
    expect(fetch).not.toHaveBeenCalled();
  });

  test("allows Azure without deployment when the implicit deployment is gpt-5.5-pro", async () => {
    const stream = new MockStream([], buildResponse());
    const client = new MockClient(stream);
    const logs: string[] = [];
    await runOracle(
      {
        prompt: "Azure implicit deployment",
        model: "gpt-5.5-pro",
        azure: { endpoint: "https://my-azure.com/" },
        background: false,
      },
      {
        apiKey: "sk-test",
        client,
        log: (message: string) => logs.push(message),
        write: () => true,
      },
    );
    expect(client.lastRequest?.model).toBe("gpt-5.5-pro");
    expect(logs.join("\n")).toContain(
      "Provider: Azure OpenAI | endpoint: my-azure.com | deployment: gpt-5.5-pro | key: apiKey option",
    );
  });

  test.each(["gpt-5.1", "o3-mini"] as const)(
    "fails early without an Azure deployment for %s",
    async (model) => {
      const stream = new MockStream([], buildResponse());
      const client = new MockClient(stream);
      const logs: string[] = [];
      await expect(
        runOracle(
          {
            prompt: "Azure custom missing deployment",
            model,
            azure: { endpoint: "https://my-azure.com/" },
            background: false,
          },
          {
            apiKey: "sk-test",
            client,
            log: (message: string) => logs.push(message),
            write: () => true,
          },
        ),
      ).rejects.toThrow(
        /Azure mode requires --azure-deployment unless your deployment is literally gpt-5\.5-pro/,
      );
      expect(client.lastRequest).toBeNull();
      expect(logs.join("\n")).toContain(
        "Provider: Azure OpenAI | endpoint: my-azure.com | deployment: none | key: apiKey option",
      );
    },
  );

  test("does not require an Azure deployment for non-OpenAI providers", async () => {
    const stream = new MockStream([], buildResponse());
    const client = new MockClient(stream);
    const logs: string[] = [];
    await runOracle(
      {
        prompt: "Claude with unrelated Azure env",
        model: "claude-4.6-sonnet",
        azure: { endpoint: "https://my-azure.com/" },
        background: false,
      },
      {
        apiKey: "ak-test",
        clientFactory: () => client,
        log: (message: string) => logs.push(message),
        write: () => true,
      },
    );
    expect(logs.join("\n")).toContain(
      "Provider: Anthropic | base: api.anthropic.com | key: ANTHROPIC_API_KEY",
    );
    expect(logs.join("\n")).not.toContain("Provider: Azure OpenAI");
  });

  test("does not pass Azure client config to non-OpenAI OpenAI-compatible routes", async () => {
    const stream = new MockStream([], buildResponse());
    const client = new MockClient(stream);
    const captured: Array<{ apiKey: string; azure?: unknown; baseUrl?: string }> = [];
    const logs: string[] = [];
    await runOracle(
      {
        prompt: "Grok with unrelated Azure env",
        model: "grok-4.1",
        azure: { endpoint: "https://my-azure.com/" },
        background: false,
      },
      {
        apiKey: "xai-test",
        clientFactory: (apiKey, options) => {
          captured.push({ apiKey, azure: options?.azure, baseUrl: options?.baseUrl });
          return client;
        },
        log: (message: string) => logs.push(message),
        write: () => true,
      },
    );

    expect(captured).toEqual([
      { apiKey: "xai-test", azure: undefined, baseUrl: "https://api.x.ai/v1" },
    ]);
    expect(logs.join("\n")).toContain("Provider: xAI | base: api.x.ai/v1 | key: XAI_API_KEY");
    expect(logs.join("\n")).not.toContain("Provider: Azure OpenAI");
  });

  test("uses grok search tool shape", async () => {
    const stream = new MockStream([], buildResponse());
    const client = new MockClient(stream);
    await runOracle(
      {
        prompt: "Search capability",
        model: "grok-4.1",
        background: false,
      },
      {
        apiKey: "sk-test",
        client,
        log: () => {},
      },
    );
    expect(client.lastRequest?.tools).toEqual([{ type: "web_search" }]);
    expect(client.lastRequest?.background).toBeUndefined();
  });

  test("forces foreground for models without background support (grok)", async () => {
    const stream = new MockStream([], buildResponse());
    const createSpy = vi.fn();
    const client = new MockClient(stream);
    // Override background create handler to fail if invoked.
    client.responses.create = createSpy.mockImplementation(() => {
      throw new Error("create should not be called for grok");
    });
    await runOracle(
      {
        prompt: "Please run in foreground",
        model: "grok-4.1",
        background: true,
      },
      {
        apiKey: "sk-test",
        client,
        log: () => {},
      },
    );
    expect(createSpy).not.toHaveBeenCalled();
  });
});
