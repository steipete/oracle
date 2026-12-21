import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { sessionStore, type SessionModelRun } from "../../src/sessionStore.js";
import { applyConsultPreset } from "../../src/mcp/consultPresets.ts";
import { consultInputSchema } from "../../src/mcp/types.ts";
import { setOracleHomeDirOverrideForTest } from "../../src/oracleHome.js";
import {
  buildConsultBrowserConfig,
  buildConsultDryRunResolved,
  formatConsultDryRunResolved,
  registerConsultTool,
  runConsultTool,
  summarizeArtifactsForConsult,
  summarizeImageArtifactsForConsult,
  summarizeModelRunsForConsult,
} from "../../src/mcp/tools/consult.ts";

describe("summarizeModelRunsForConsult", () => {
  test("starts a detached consult and returns a durable session id", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "oracle-home-"));
    setOracleHomeDirOverrideForTest(home);
    const previousNoDetach = process.env.ORACLE_NO_DETACH;
    delete process.env.ORACLE_NO_DETACH;
    try {
      const launchDetached = vi.fn(
        async ({ prepare }: { prepare: (pid: number) => Promise<void> }) => {
          await prepare(4242);
          return 4242;
        },
      );
      const result = await runConsultTool(
        {
          prompt: "review this plan",
          files: [],
          model: "gpt-5.4",
          engine: "api",
          waitForCompletion: false,
        },
        {
          log: vi.fn(async () => undefined),
          launchDetached: launchDetached as never,
        },
      );
      const structured = result.structuredContent as {
        sessionId?: string;
        status?: string;
        detached?: boolean;
      };

      expect(result.isError).not.toBe(true);
      expect(structured).toMatchObject({ status: "running", detached: true });
      expect(structured.sessionId).toBeTruthy();
      expect(launchDetached).toHaveBeenCalledTimes(1);

      const stored = await sessionStore.readSession(structured.sessionId!);
      expect(stored).toMatchObject({
        status: "running",
        lifecycle: {
          execution: "background",
          attached: false,
          detached: true,
          workerPid: 4242,
        },
        options: { waitPreference: false },
      });
    } finally {
      if (previousNoDetach === undefined) delete process.env.ORACLE_NO_DETACH;
      else process.env.ORACLE_NO_DETACH = previousNoDetach;
      setOracleHomeDirOverrideForTest(null);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("keeps detached dry-runs non-mutating when detaching is disabled", async () => {
    const previousNoDetach = process.env.ORACLE_NO_DETACH;
    process.env.ORACLE_NO_DETACH = "1";
    try {
      const launchDetached = vi.fn();
      const result = await runConsultTool(
        {
          prompt: "preview a long run",
          files: [],
          model: "gpt-5.4",
          engine: "api",
          waitForCompletion: false,
          dryRun: true,
        },
        {
          log: vi.fn(async () => undefined),
          launchDetached: launchDetached as never,
        },
      );

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ status: "dry-run", dryRun: true });
      expect(launchDetached).not.toHaveBeenCalled();
    } finally {
      if (previousNoDetach === undefined) delete process.env.ORACLE_NO_DETACH;
      else process.env.ORACLE_NO_DETACH = previousNoDetach;
    }
  });

  test("applies the ChatGPT Pro Heavy consult preset as overridable defaults", () => {
    expect(
      applyConsultPreset({
        preset: "chatgpt-pro-heavy",
        prompt: "review this plan",
        files: [],
      }),
    ).toMatchObject({
      engine: "browser",
      model: "gpt-5.5-pro",
      browserThinkingTime: "extended",
    });

    expect(
      applyConsultPreset({
        preset: "chatgpt-pro-heavy",
        prompt: "use current picker",
        files: [],
        model: "gpt-5.2",
        browserThinkingTime: "extended",
      }),
    ).toMatchObject({
      engine: "browser",
      model: "gpt-5.2",
      browserThinkingTime: "extended",
    });
  });

  test("rejects the ChatGPT Pro Heavy preset with multi-model fan-out", () => {
    expect(() =>
      applyConsultPreset({
        preset: "chatgpt-pro-heavy",
        prompt: "review this plan",
        files: [],
        models: ["gpt-5.1", "gpt-5.2"],
      }),
    ).toThrow(/cannot be combined with models/i);
  });

  test("normalizes browser thinking-time aliases for MCP callers", () => {
    expect(
      consultInputSchema.parse({
        prompt: "review this plan",
        files: [],
        browserThinkingTime: "xhigh",
      }),
    ).toMatchObject({
      browserThinkingTime: "extra-high",
    });
  });

  test("keeps the registered MCP input schema JSON-schema compatible", () => {
    let inputSchema: z.ZodType | undefined;
    registerConsultTool({
      registerTool: (_name: string, def: unknown) => {
        inputSchema = (def as { inputSchema: z.ZodType }).inputSchema;
      },
    } as unknown as Parameters<typeof registerConsultTool>[0]);

    expect(inputSchema).toBeDefined();
    expect(() => z.toJSONSchema(inputSchema!)).not.toThrow();
  });

  test("maps per-model metadata into consult summaries", () => {
    const runs: SessionModelRun[] = [
      {
        model: "gpt-5.2-pro",
        status: "completed",
        startedAt: "2025-11-19T00:00:00Z",
        completedAt: "2025-11-19T00:00:30Z",
        usage: { inputTokens: 1000, outputTokens: 200, reasoningTokens: 0, totalTokens: 1200 },
        response: { id: "resp_123", requestId: "req_456", status: "completed" },
        log: { path: "models/gpt-5.2-pro.log" },
      },
    ];
    const result = summarizeModelRunsForConsult(runs);
    expect(result).toEqual([
      expect.objectContaining({
        model: "gpt-5.2-pro",
        status: "completed",
        usage: expect.objectContaining({ totalTokens: 1200 }),
        response: expect.objectContaining({ id: "resp_123" }),
        logPath: "models/gpt-5.2-pro.log",
      }),
    ]);
  });

  test("returns undefined for empty lists", () => {
    expect(summarizeModelRunsForConsult([])).toBeUndefined();
    expect(summarizeModelRunsForConsult(undefined)).toBeUndefined();
  });

  test("surfaces saved image artifacts for agent callers", () => {
    const artifacts = [
      {
        kind: "image",
        path: "/tmp/mockup.png",
        label: "Generated image",
        mimeType: "image/png",
        sizeBytes: 1234,
        sourceUrl: "https://chatgpt.com/backend-api/estuary/content?id=file_abc",
        url: "https://chatgpt.com/backend-api/estuary/content?id=file_abc",
        finalUrl: "https://files.local/mockup.png",
        alt: "generated image",
        width: 1024,
        height: 1024,
        fileId: "file_abc",
      },
      {
        kind: "transcript",
        path: "/tmp/transcript.md",
        label: "Browser transcript",
      },
    ];

    const sessionArtifacts = artifacts as Parameters<typeof summarizeArtifactsForConsult>[0];

    expect(summarizeArtifactsForConsult(sessionArtifacts)).toEqual([
      expect.objectContaining({
        kind: "image",
        path: "/tmp/mockup.png",
        mimeType: "image/png",
      }),
      expect.objectContaining({
        kind: "transcript",
        path: "/tmp/transcript.md",
      }),
    ]);
    const summarizedImages = summarizeImageArtifactsForConsult(sessionArtifacts);
    expect(summarizedImages).toEqual([
      expect.objectContaining({
        kind: "image",
        path: "/tmp/mockup.png",
        width: 1024,
        height: 1024,
        fileId: "file_abc",
      }),
    ]);
    expect(summarizeArtifactsForConsult(sessionArtifacts)?.[0]).not.toHaveProperty("sourceUrl");
    expect(summarizedImages?.[0]).not.toHaveProperty("sourceUrl");
    expect(summarizedImages?.[0]).not.toHaveProperty("url");
    expect(summarizedImages?.[0]).not.toHaveProperty("finalUrl");
  });

  test.each(["strict", "current", "ignore"] as const)(
    "preserves Astra browser strategy %s from saved config or input",
    (modelStrategy) => {
      for (const explicit of [false, true]) {
        const config = buildConsultBrowserConfig({
          userConfig: { browser: { modelStrategy: explicit ? "select" : modelStrategy } },
          env: {},
          runModel: "gpt-6-astra",
          browserModelStrategy: explicit ? modelStrategy : undefined,
        });
        expect(config.modelStrategy).toBe(modelStrategy);
        expect(config.thinkingTime).toBeUndefined();
      }
    },
  );

  // MCP sessions record the no-focus setting they ran with; the default is off.
  test.each([
    { browser: {}, expected: false },
    { browser: { noFocus: false }, expected: false },
    { browser: { noFocus: true }, expected: true },
  ])("records the resolved no-focus setting for config $browser", ({ browser, expected }) => {
    const config = buildConsultBrowserConfig({
      userConfig: { browser },
      env: {},
      runModel: "gpt-5.5",
    });
    expect(JSON.parse(JSON.stringify(config)).noFocus).toBe(expected);
  });

  test("selects GPT-6 through MCP including explicit strategy overrides", () => {
    expect(
      buildConsultBrowserConfig({ userConfig: {}, env: {}, runModel: "gpt-6-astra" }),
    ).toMatchObject({ desiredModel: "GPT-6" });
    expect(
      buildConsultBrowserConfig({
        userConfig: { browser: { modelStrategy: "current" } },
        env: {},
        runModel: "gpt-6-astra",
        browserModelStrategy: "select",
      }),
    ).toMatchObject({ desiredModel: "GPT-6", modelStrategy: "select" });
  });

  test.each(["GPT-6", "GPT-6 Pro"])(
    "resolves explicit MCP GPT-6 Pro independently of label %s",
    (browserModelLabel) => {
      expect(
        buildConsultBrowserConfig({
          userConfig: {},
          env: {},
          runModel: "gpt-6-pro",
          inputModel: "gpt-6-pro",
          browserModelLabel,
          browserThinkingTime: "heavy",
          browserModelStrategy: "select",
        }),
      ).toMatchObject({ desiredModel: "GPT-6", thinkingTime: "heavy", modelStrategy: "select" });
    },
  );

  test("marks only omitted MCP models as implicit defaults", () => {
    const base = { userConfig: {}, env: {}, runModel: "gpt-5.5-pro" };
    expect(buildConsultBrowserConfig(base).modelIsImplicitDefault).toBe(true);
    expect(
      buildConsultBrowserConfig({ ...base, inputModel: "gpt-5.5-pro" }).modelIsImplicitDefault,
    ).toBe(false);
    expect(
      buildConsultBrowserConfig({ ...base, userConfig: { model: "gpt-5.5-pro" } })
        .modelIsImplicitDefault,
    ).toBe(false);
    expect(
      buildConsultBrowserConfig({ ...base, browserModelLabel: "GPT-5.5" }).modelIsImplicitDefault,
    ).toBe(false);
  });

  test("merges browser defaults from config for consult runs", () => {
    const config = buildConsultBrowserConfig({
      userConfig: {
        browser: {
          chatgptUrl: "https://chatgpt.com/g/g-p-foo/project",
          debugPort: 9224,
          keepBrowser: true,
          manualLogin: true,
          manualLoginProfileDir: "/tmp/oracle-profile",
          thinkingTime: "high" as never,
          researchMode: "deep",
          archiveConversations: "never",
        },
      },
      env: {},
      runModel: "gpt-5.1",
      inputModel: "gpt-5.1",
    });

    expect(config).toMatchObject({
      chatgptUrl: "https://chatgpt.com/g/g-p-foo/project",
      url: "https://chatgpt.com/g/g-p-foo/project",
      debugPort: 9224,
      keepBrowser: true,
      manualLogin: true,
      manualLoginProfileDir: "/tmp/oracle-profile",
      thinkingTime: "extended",
      researchMode: "deep",
      archiveConversations: "never",
      desiredModel: "GPT-5.2",
      cookieSync: false,
    });
  });

  test("defaults MCP browser consults to no Chrome cookie copy", () => {
    const config = buildConsultBrowserConfig({
      userConfig: {},
      env: {},
      runModel: "gpt-5.5-pro",
      inputModel: "gpt-5.5-pro",
    });

    expect(config.manualLogin).toBe(process.platform === "win32");
    expect(config.cookieSync).toBe(false);
  });

  test("honors explicit cookie sync for ordinary MCP browser consults", () => {
    const config = buildConsultBrowserConfig({
      userConfig: { browser: { cookieSync: true, manualLogin: false } },
      env: {},
      runModel: "gpt-5.5-pro",
      inputModel: "gpt-5.5-pro",
    });

    expect(config).toMatchObject({ manualLogin: false, cookieSync: true });
  });

  test("honors explicit cookie sync for MCP manual-login consults", () => {
    const config = buildConsultBrowserConfig({
      userConfig: {
        browser: {
          manualLogin: true,
          manualLoginCookieSync: true,
        },
      },
      env: {},
      runModel: "gpt-5.5-pro",
      inputModel: "gpt-5.5-pro",
    });

    expect(config).toMatchObject({
      manualLogin: true,
      manualLoginCookieSync: true,
      cookieSync: true,
    });
  });

  test("keeps current Pro alias semantics after MCP model normalization", () => {
    const config = buildConsultBrowserConfig({
      userConfig: {},
      env: {},
      runModel: "gpt-5.6-sol",
      inputModel: "gpt-5-pro",
    });

    expect(config).toMatchObject({
      desiredModel: "GPT-5.6 Sol",
      thinkingTime: "pro",
    });
  });

  test.each(["current", "ignore"] as const)(
    "keeps saved and per-call effort for the active picker with %s",
    (modelStrategy) => {
      const request = {
        userConfig: { browser: { thinkingTime: "heavy" as const, modelStrategy } },
        env: {},
        runModel: "gpt-6.3-astra" as const,
        inputModel: "latest",
      };
      expect(buildConsultBrowserConfig(request).thinkingTime).toBe("heavy");
      expect(
        buildConsultBrowserConfig({ ...request, browserThinkingTime: "pro" }).thinkingTime,
      ).toBe("pro");
      expect(() =>
        buildConsultBrowserConfig({ ...request, browserModelStrategy: "strict" }),
      ).toThrow(/GPT-6\.3 Astra does not support/);
    },
  );

  test("validates the resolved picker label for custom models", () => {
    const request = {
      userConfig: {},
      env: {},
      runModel: "custom",
      browserThinkingTime: "heavy" as const,
    };
    expect(() =>
      buildConsultBrowserConfig({ ...request, browserModelLabel: "GPT-6.3 Astra" }),
    ).toThrow(/GPT-6\.3 Astra does not support heavy/);
    expect(buildConsultBrowserConfig({ ...request, browserModelLabel: "GPT-6" })).toMatchObject({
      desiredModel: "GPT-6",
      thinkingTime: "heavy",
    });
  });

  test.each(["pro", "heavy"] as const)("rejects saved %s on GPT-6.3 Astra", (thinkingTime) => {
    expect(() =>
      buildConsultBrowserConfig({
        userConfig: { browser: { thinkingTime } },
        env: {},
        runModel: "gpt-6.3-astra",
      }),
    ).toThrow(/GPT-6\.3 Astra does not support/);
  });

  test("supports gpt-6-pro through MCP browser consult config", () => {
    const config = buildConsultBrowserConfig({
      userConfig: {},
      env: {},
      runModel: "gpt-6-pro",
      inputModel: "gpt-6-pro",
    });

    expect(config).toMatchObject({
      desiredModel: "GPT-6",
      thinkingTime: "pro",
    });
  });

  test.each(["standard", "extended"] as const)(
    "keeps explicit MCP GPT-6 Pro above saved %s effort",
    (thinkingTime) => {
      const config = buildConsultBrowserConfig({
        userConfig: { browser: { thinkingTime } },
        env: {},
        runModel: "gpt-6-pro",
        inputModel: "gpt-6-pro",
        browserModelStrategy: "select",
      });

      expect(config).toMatchObject({
        desiredModel: "GPT-6",
        thinkingTime: "pro",
        modelStrategy: "select",
      });
    },
  );

  test("lets explicit MCP effort override GPT-6 Pro and saved effort", () => {
    const config = buildConsultBrowserConfig({
      userConfig: { browser: { thinkingTime: "extended" } },
      env: {},
      runModel: "gpt-6-pro",
      inputModel: "gpt-6-pro",
      browserThinkingTime: "standard",
      browserModelStrategy: "select",
    });

    expect(config).toMatchObject({ desiredModel: "GPT-6", thinkingTime: "standard" });
  });

  test("preserves saved effort when the MCP GPT-6 Pro model is omitted", () => {
    const config = buildConsultBrowserConfig({
      userConfig: { model: "gpt-6-pro", browser: { thinkingTime: "standard" } },
      env: {},
      runModel: "gpt-6-pro",
      browserModelStrategy: "select",
    });

    expect(config).toMatchObject({ desiredModel: "GPT-6", thinkingTime: "standard" });
  });

  test.each(["current", "ignore"] as const)(
    "preserves saved effort for explicit MCP GPT-6 Pro with strategy %s",
    (browserModelStrategy) => {
      const base = {
        env: {},
        runModel: "gpt-6-pro",
        inputModel: "gpt-6-pro",
        browserModelStrategy,
      };

      expect(buildConsultBrowserConfig({ ...base, userConfig: {} }).thinkingTime).toBeUndefined();
      expect(
        buildConsultBrowserConfig({
          ...base,
          userConfig: { browser: { thinkingTime: "standard" } },
        }),
      ).toMatchObject({ thinkingTime: "standard", modelStrategy: browserModelStrategy });
    },
  );

  test("lets configured effort override the current Pro alias default", () => {
    const config = buildConsultBrowserConfig({
      userConfig: { browser: { thinkingTime: "extended" } },
      env: {},
      runModel: "gpt-5.6-sol",
      inputModel: "gpt-5-pro",
    });

    expect(config).toMatchObject({
      desiredModel: "GPT-5.6 Sol",
      thinkingTime: "extended",
    });
  });

  test("does not force Pro effort when the MCP request keeps ChatGPT's current model", () => {
    const config = buildConsultBrowserConfig({
      userConfig: {},
      env: {},
      runModel: "gpt-5.6-sol",
      inputModel: "gpt-5-pro",
      browserModelStrategy: "current",
    });

    expect(config.thinkingTime).toBeUndefined();
  });

  test("defaults an explicit historical Pro target to Pro effort", () => {
    const config = buildConsultBrowserConfig({
      userConfig: {},
      env: {},
      runModel: "gpt-5.5-pro",
      inputModel: "gpt-5.5-pro",
    });

    expect(config).toMatchObject({
      desiredModel: "GPT-5.5",
      thinkingTime: "pro",
    });
  });

  test("lets explicit consult inputs override config defaults", () => {
    const config = buildConsultBrowserConfig({
      userConfig: {
        browser: {
          keepBrowser: false,
          manualLogin: false,
          manualLoginProfileDir: "/tmp/config-profile",
          thinkingTime: "light",
        },
      },
      env: {
        ORACLE_BROWSER_PROFILE_DIR: "/tmp/env-profile",
      },
      runModel: "claude-3.7-sonnet",
      inputModel: "claude-3.7-sonnet",
      browserModelLabel: "Claude Sonnet",
      browserKeepBrowser: true,
      browserThinkingTime: "heavy",
      browserModelStrategy: "current",
      browserResearchMode: "deep",
      browserArchive: "always",
    });

    expect(config).toMatchObject({
      keepBrowser: true,
      manualLogin: true,
      manualLoginProfileDir: "/tmp/env-profile",
      thinkingTime: "heavy",
      modelStrategy: "current",
      researchMode: "deep",
      archiveConversations: "always",
      desiredModel: "Claude Sonnet",
      cookieSync: false,
    });
  });

  test("summarizes resolved browser dry-runs for agent callers", () => {
    const resolved = buildConsultDryRunResolved({
      resolvedEngine: "browser",
      runOptions: {
        prompt: "review this",
        model: "gpt-5.5-pro",
        file: ["README.md"],
        browserAttachments: "always",
        browserBundleFiles: true,
        browserBundleFormat: "zip",
        browserFollowUps: ["challenge", "final"],
        generateImage: "/tmp/oracle-image.png",
      },
      browserConfig: {
        desiredModel: "GPT-5.5 Pro",
        thinkingTime: "extended",
        modelStrategy: "select",
        researchMode: "off",
        keepBrowser: false,
        manualLogin: true,
        manualLoginProfileDir: "/tmp/oracle-profile",
        chatgptUrl: "https://chatgpt.com/",
      },
    });

    expect(resolved).toMatchObject({
      resolvedEngine: "browser",
      model: "gpt-5.5-pro",
      files: ["README.md"],
      followUpCount: 2,
      browser: {
        desiredModel: "GPT-5.5 Pro",
        thinkingTime: "extended",
        attachments: "always",
        bundleFiles: true,
        bundleFormat: "zip",
        profileDir: "/tmp/oracle-profile",
        imageOutputPath: "/tmp/oracle-image.png",
      },
    });
    expect(resolved.guidance.join("\n")).toContain("signed-in ChatGPT profile");
    expect(resolved.guidance.join("\n")).toContain("private Chrome profile");
    expect(resolved.guidance.join("\n")).toContain("--browser-keep-browser");
    expect(resolved.guidance.join("\n")).toContain("image-aware wait/download");
    expect(formatConsultDryRunResolved(resolved).join("\n")).toContain(
      "browser thinking time: extended",
    );
    expect(formatConsultDryRunResolved(resolved).join("\n")).toContain(
      "browser bundle format: zip",
    );
    expect(formatConsultDryRunResolved(resolved).join("\n")).toContain(
      "image output: /tmp/oracle-image.png",
    );
  });

  test.each(["gemini-3-deep-think", "gemini-3-pro-deep-think"])(
    "previews browser-only %s without API validation",
    async (model) => {
      const home = mkdtempSync(path.join(tmpdir(), "oracle-home-"));
      setOracleHomeDirOverrideForTest(home);
      try {
        const result = await runConsultTool(
          { dryRun: true, engine: "browser", model, prompt: "review this", files: [] },
          { log: vi.fn(async () => undefined) },
        );
        expect(result.structuredContent).toMatchObject({
          status: "dry-run",
          resolved: { resolvedEngine: "browser", model: "gemini-3-pro-deep-think" },
        });
      } finally {
        setOracleHomeDirOverrideForTest(null);
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test("returns resolved dry-run details from the registered MCP consult tool", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "oracle-home-"));
    setOracleHomeDirOverrideForTest(home);
    const imagePath = path.join(home, "generated", "from-mcp.png");
    try {
      const handlers: Array<(input: unknown) => Promise<unknown>> = [];
      registerConsultTool({
        registerTool: (
          _name: string,
          _def: unknown,
          fn: (input: unknown, context: unknown) => Promise<unknown>,
        ) => {
          handlers.push((input) => fn(input, { mcpReq: { log: async () => undefined } }));
        },
      } as unknown as Parameters<typeof registerConsultTool>[0]);
      const handler = handlers[0];
      if (!handler) throw new Error("handler not registered");

      const result = (await handler({
        dryRun: true,
        engine: "browser",
        model: "gpt-5.5-pro",
        prompt: "review this",
        files: [],
        browserThinkingTime: "extended",
        browserModelStrategy: "select",
        generateImage: imagePath,
      })) as {
        content: Array<{ type: "text"; text: string }>;
        structuredContent: {
          status: string;
          dryRun: boolean;
          resolved: ReturnType<typeof buildConsultDryRunResolved>;
        };
      };

      expect(result.structuredContent).toMatchObject({
        status: "dry-run",
        dryRun: true,
        resolved: {
          resolvedEngine: "browser",
          model: "gpt-5.5-pro",
          browser: expect.objectContaining({
            desiredModel: "GPT-5.5",
            thinkingTime: "extended",
            modelStrategy: "select",
            imageOutputPath: path.join(realpathSync(home), "generated", "from-mcp.png"),
          }),
        },
      });
      expect(result.content[0]?.text).toContain("[dry-run] MCP resolved request:");
    } finally {
      setOracleHomeDirOverrideForTest(null);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("rejects an MCP consult image path outside the generated output directory", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "oracle-home-"));
    setOracleHomeDirOverrideForTest(home);
    try {
      const handlers: Array<(input: unknown) => Promise<unknown>> = [];
      registerConsultTool({
        registerTool: (
          _name: string,
          _def: unknown,
          fn: (input: unknown, context: unknown) => Promise<unknown>,
        ) => {
          handlers.push((input) => fn(input, { mcpReq: { log: async () => undefined } }));
        },
      } as unknown as Parameters<typeof registerConsultTool>[0]);
      const handler = handlers[0];
      if (!handler) throw new Error("handler not registered");

      const result = (await handler({
        dryRun: true,
        engine: "browser",
        model: "gpt-5.5-pro",
        prompt: "review this",
        files: [],
        generateImage: "/tmp/from-mcp.png",
      })) as { isError?: boolean; content: Array<{ type: "text"; text: string }> };

      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toMatch(/generated output directory/);
    } finally {
      setOracleHomeDirOverrideForTest(null);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("allows image output over a remote browser service", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "oracle-home-"));
    setOracleHomeDirOverrideForTest(home);
    const prevHost = process.env.ORACLE_REMOTE_HOST;
    const prevToken = process.env.ORACLE_REMOTE_TOKEN;
    process.env.ORACLE_REMOTE_HOST = "remote.example:8080";
    process.env.ORACLE_REMOTE_TOKEN = "remote-token";
    try {
      const handlers: Array<(input: unknown) => Promise<unknown>> = [];
      registerConsultTool({
        registerTool: (
          _name: string,
          _def: unknown,
          fn: (input: unknown, context: unknown) => Promise<unknown>,
        ) => {
          handlers.push((input) => fn(input, { mcpReq: { log: async () => undefined } }));
        },
      } as unknown as Parameters<typeof registerConsultTool>[0]);
      const handler = handlers[0];
      if (!handler) throw new Error("handler not registered");

      const result = (await handler({
        dryRun: true,
        engine: "browser",
        model: "gpt-5.5",
        prompt: "make an image",
        files: [],
        generateImage: path.join(home, "generated", "img.png"),
      })) as { isError?: boolean; content: Array<{ type: "text"; text: string }> };

      expect(result.isError).not.toBe(true);
      expect(result.content[0]?.text).toContain("image-aware wait/download path");
    } finally {
      if (prevHost === undefined) delete process.env.ORACLE_REMOTE_HOST;
      else process.env.ORACLE_REMOTE_HOST = prevHost;
      if (prevToken === undefined) delete process.env.ORACLE_REMOTE_TOKEN;
      else process.env.ORACLE_REMOTE_TOKEN = prevToken;
      setOracleHomeDirOverrideForTest(null);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("rejects image output when consult resolves to the API engine", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "oracle-home-"));
    setOracleHomeDirOverrideForTest(home);
    try {
      const handlers: Array<(input: unknown) => Promise<unknown>> = [];
      registerConsultTool({
        registerTool: (
          _name: string,
          _def: unknown,
          fn: (input: unknown, context: unknown) => Promise<unknown>,
        ) => {
          handlers.push((input) => fn(input, { mcpReq: { log: async () => undefined } }));
        },
      } as unknown as Parameters<typeof registerConsultTool>[0]);
      const handler = handlers[0];
      if (!handler) throw new Error("handler not registered");

      const result = (await handler({
        dryRun: true,
        engine: "api",
        model: "gpt-5.5",
        prompt: "make an image",
        files: [],
        generateImage: path.join(home, "generated", "img.png"),
      })) as { isError?: boolean; content: Array<{ type: "text"; text: string }> };

      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toMatch(/requires engine:"browser"/);
    } finally {
      setOracleHomeDirOverrideForTest(null);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("rejects unsupported consult fields instead of silently ignoring them", async () => {
    const handlers: Array<(input: unknown) => Promise<unknown>> = [];
    registerConsultTool({
      registerTool: (
        _name: string,
        _def: unknown,
        fn: (input: unknown, context: unknown) => Promise<unknown>,
      ) => {
        handlers.push((input) => fn(input, { mcpReq: { log: async () => undefined } }));
      },
    } as unknown as Parameters<typeof registerConsultTool>[0]);
    const handler = handlers[0];
    if (!handler) throw new Error("handler not registered");

    const result = (await handler({
      dryRun: true,
      engine: "browser",
      model: "gpt-5.5-pro",
      prompt: "review this",
      files: [],
      run_in_background: true,
    })) as {
      isError?: boolean;
      content: Array<{ type: "text"; text: string }>;
    };

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("run_in_background");
  });
});
