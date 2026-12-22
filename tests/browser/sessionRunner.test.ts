import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import type { RunOracleOptions } from "../../src/oracle.js";
import type { BrowserSessionConfig } from "../../src/sessionStore.js";
import {
  buildBrowserRunWarnings,
  runBrowserSessionExecution,
} from "../../src/browser/sessionRunner.js";
import { BrowserRunCancelledError } from "../../src/oracle/errors.js";
import { ensureLoggedIn } from "../../src/browser/actions/navigation.js";
import type { ChromeClient } from "../../src/browser/types.js";
import {
  enableFocusEmulation,
  shouldActivateBeforeTrustedInput,
} from "../../src/browser/focusEmulation.js";
import type { BrowserPromptArtifacts } from "../../src/browser/prompt.js";

const baseRunOptions: RunOracleOptions = {
  prompt: "Hello world",
  model: "gpt-5.2-pro",
  file: [],
  silent: false,
};

const baseConfig: BrowserSessionConfig = {};

describe("runBrowserSessionExecution", () => {
  test("does not start prompt preparation for an already cancelled run", async () => {
    const cancellation = new AbortController();
    cancellation.abort();
    const assemblePrompt = vi.fn();
    const executeBrowser = vi.fn();

    await expect(
      runBrowserSessionExecution(
        {
          runOptions: baseRunOptions,
          browserConfig: baseConfig,
          cwd: "/repo",
          log: vi.fn(),
          signal: cancellation.signal,
        },
        { assemblePrompt, executeBrowser },
      ),
    ).rejects.toThrow(BrowserRunCancelledError);

    expect(assemblePrompt).not.toHaveBeenCalled();
    expect(executeBrowser).not.toHaveBeenCalled();
  });

  test("cancellation wins during prompt preparation and cleans late bundles", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-cancel-preparation-"));
    const bundleDir = path.join(root, "oracle-browser-bundle-test");
    const bundlePath = path.join(bundleDir, "context.txt");
    const cancellation = new AbortController();
    let resolvePrompt!: (value: BrowserPromptArtifacts) => void;
    const assemblePrompt = vi.fn(
      () =>
        new Promise<BrowserPromptArtifacts>((resolve) => {
          resolvePrompt = resolve;
        }),
    );
    const executeBrowser = vi.fn();

    try {
      const execution = runBrowserSessionExecution(
        {
          runOptions: baseRunOptions,
          browserConfig: { inputTimeoutMs: 60_000 },
          cwd: "/repo",
          log: vi.fn(),
          signal: cancellation.signal,
        },
        { assemblePrompt, executeBrowser },
      );
      cancellation.abort();
      await expect(execution).rejects.toThrow(BrowserRunCancelledError);

      await fs.mkdir(bundleDir, { recursive: true });
      await fs.writeFile(bundlePath, "public test bundle", "utf8");
      resolvePrompt({
        markdown: "prompt",
        composerText: "prompt",
        estimatedInputTokens: 1,
        attachments: [{ path: bundlePath, displayPath: "context.txt", generatedBundle: true }],
        inlineFileCount: 0,
        tokenEstimateIncludesInlineFiles: false,
        attachmentsPolicy: "auto",
        attachmentMode: "bundle",
        fallback: null,
        bundled: { originalCount: 1, bundlePath },
      });

      await vi.waitFor(async () => {
        await expect(fs.stat(bundleDir)).rejects.toThrow();
      });
      expect(executeBrowser).not.toHaveBeenCalled();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("preserves browser cancellation as a cancellation", async () => {
    const cancellation = new AbortController();
    const executeBrowser = vi.fn(async () => {
      throw new BrowserRunCancelledError();
    });

    await expect(
      runBrowserSessionExecution(
        {
          runOptions: baseRunOptions,
          browserConfig: baseConfig,
          cwd: "/repo",
          log: vi.fn(),
          signal: cancellation.signal,
        },
        {
          assemblePrompt: async () => ({
            markdown: "prompt",
            composerText: "prompt",
            estimatedInputTokens: 1,
            attachments: [],
            inlineFileCount: 0,
            tokenEstimateIncludesInlineFiles: false,
            attachmentsPolicy: "auto",
            attachmentMode: "inline",
            fallback: null,
          }),
          executeBrowser,
        },
      ),
    ).rejects.toThrow(BrowserRunCancelledError);
  });

  test("bounds browser prompt preparation with the configured input timeout", async () => {
    vi.useFakeTimers();
    const executeBrowser = vi.fn();
    const execution = runBrowserSessionExecution(
      {
        runOptions: baseRunOptions,
        browserConfig: { inputTimeoutMs: 25 },
        cwd: "/repo",
        log: vi.fn(),
      },
      {
        assemblePrompt: () => new Promise(() => {}),
        executeBrowser,
      },
    );
    const failure = expect(execution).rejects.toMatchObject({
      name: "BrowserAutomationError",
      category: "browser-automation",
      message: expect.stringContaining("--browser-input-timeout"),
      details: {
        stage: "prepare-prompt",
        code: "prompt-preparation-timeout",
        timeoutMs: 25,
      },
    });

    try {
      await vi.advanceTimersByTimeAsync(25);
      await failure;
      expect(executeBrowser).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test("preserves prompt preparation errors without starting the browser", async () => {
    const executeBrowser = vi.fn();
    const preparationError = new Error("failed to read requested input file");

    await expect(
      runBrowserSessionExecution(
        {
          runOptions: baseRunOptions,
          browserConfig: { inputTimeoutMs: 1_000 },
          cwd: "/repo",
          log: vi.fn(),
        },
        {
          assemblePrompt: async () => {
            throw preparationError;
          },
          executeBrowser,
        },
      ),
    ).rejects.toBe(preparationError);

    expect(executeBrowser).not.toHaveBeenCalled();
  });

  test("logs stats and returns usage/runtime", async () => {
    const log = vi.fn();
    const persistRuntimeHint = vi.fn();
    const cancellation = new AbortController();
    const executeBrowser = vi.fn(async (options) => {
      await options.runtimeHintCb?.(
        {
          chromePort: 9999,
          chromeHost: "127.0.0.1",
          chromeTargetId: "t-1",
          tabUrl: "https://chatgpt.com/c/foo",
          conversationId: "foo",
        },
        {
          requestedModel: "Pro",
          resolvedLabel: "Pro",
          strategy: "select",
          status: "already-selected",
          verified: true,
          source: "chatgpt-model-picker",
          capturedAt: "2026-07-03T00:00:00.000Z",
        },
      );
      return {
        answerText: "ok",
        answerMarkdown: "ok",
        artifacts: [
          { kind: "file" as const, path: "/tmp/report.md", sha256: "a".repeat(64) },
          { kind: "transcript" as const, path: "/tmp/transcript.md" },
        ],
        savedFiles: [
          {
            kind: "file" as const,
            path: "/tmp/report.md",
            sha256: "a".repeat(64),
            url: "https://chatgpt.com/backend-api/files/report",
            filename: "report.md",
          },
        ],
        tookMs: 1000,
        answerTokens: 12,
        answerChars: 20,
        conversationId: "foo",
        researchPlan: {
          title: "Release status",
          steps: ["Read official sources"],
          phase: "researching" as const,
          capturedAt: "2026-09-02T00:00:00.000Z",
        },
      };
    });
    const result = await runBrowserSessionExecution(
      {
        runOptions: baseRunOptions,
        browserConfig: baseConfig,
        cwd: "/repo",
        log,
        signal: cancellation.signal,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 42,
          attachments: [],
          inlineFileCount: 3,
          tokenEstimateIncludesInlineFiles: true,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser,
        persistRuntimeHint,
      },
    );
    expect(result.fileCount).toBe(3);
    expect(result.usage).toEqual({
      inputTokens: 42,
      outputTokens: 12,
      reasoningTokens: 0,
      totalTokens: 54,
    });
    expect(result.runtime).toMatchObject({
      chromePid: undefined,
      conversationId: "foo",
      researchPlan: { title: "Release status", phase: "researching" },
    });
    expect(result.artifacts).toEqual([
      { kind: "file", path: "/tmp/report.md", sha256: "a".repeat(64) },
      { kind: "transcript", path: "/tmp/transcript.md" },
    ]);
    expect(result.savedFiles).toEqual([
      expect.objectContaining({ path: "/tmp/report.md", sha256: "a".repeat(64) }),
    ]);
    expect(persistRuntimeHint).toHaveBeenCalledWith(
      expect.objectContaining({ chromePort: 9999, chromeHost: "127.0.0.1", chromeTargetId: "t-1" }),
      expect.objectContaining({ resolvedLabel: "Pro", verified: true }),
    );
    expect(executeBrowser).toHaveBeenCalledWith(
      expect.objectContaining({
        signal: cancellation.signal,
        closeOwnedTabOnCancel: true,
      }),
    );
    expect(log).toHaveBeenCalled();
  });

  test("preserves an explicit keep-browser preference during cancellation", async () => {
    const executeBrowser = vi.fn(async () => ({
      answerText: "ok",
      answerMarkdown: "ok",
      tookMs: 1000,
      answerTokens: 1,
      answerChars: 2,
    }));

    await runBrowserSessionExecution(
      {
        runOptions: baseRunOptions,
        browserConfig: { keepBrowser: true },
        cwd: "/repo",
        log: vi.fn(),
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 1,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser,
      },
    );

    expect(executeBrowser).toHaveBeenCalledWith(
      expect.objectContaining({ closeOwnedTabOnCancel: false }),
    );
  });

  test("passes browser resume conversation URL to executeBrowser", async () => {
    const executeBrowser = vi.fn(async () => ({
      answerText: "ok",
      answerMarkdown: "ok",
      tookMs: 1000,
      answerTokens: 12,
      answerChars: 20,
    }));

    await runBrowserSessionExecution(
      {
        runOptions: {
          ...baseRunOptions,
          browserResumeConversationUrl: "https://chatgpt.com/c/resume-me",
        },
        browserConfig: {},
        cwd: "/repo",
        log: vi.fn(),
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 42,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser,
      },
    );

    expect(executeBrowser).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          resumeConversationUrl: "https://chatgpt.com/c/resume-me",
        }),
      }),
    );
  });

  test("logs and returns browser model selection evidence", async () => {
    const log = vi.fn();
    const result = await runBrowserSessionExecution(
      {
        runOptions: baseRunOptions,
        browserConfig: { desiredModel: "GPT-5.5 Pro", modelStrategy: "select" },
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 42,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser: vi.fn(async () => ({
          answerText: "ok",
          answerMarkdown: "ok",
          tookMs: 1000,
          answerTokens: 12,
          answerChars: 20,
          providerNativeCapture: {
            status: "unavailable" as const,
            answerFidelity: "unknown" as const,
            failure: { reason: "no-conversation-id" as const },
          },
          modelSelection: {
            requestedModel: "GPT-5.5 Pro",
            resolvedLabel: "Pro",
            strategy: "select" as const,
            status: "already-selected" as const,
            verified: true,
            source: "chatgpt-model-picker" as const,
            capturedAt: "2026-05-13T00:00:00.000Z",
          },
        })),
      },
    );

    expect(result.providerNativeCapture).toMatchObject({
      status: "unavailable",
      failure: { reason: "no-conversation-id" },
    });
    expect(result.modelSelection).toMatchObject({
      requestedModel: "GPT-5.5 Pro",
      resolvedLabel: "Pro",
      verified: true,
    });
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("Launching browser mode (target=GPT-5.5 Pro; requested=gpt-5.2-pro)"),
    );
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(
        "[browser] Model selection evidence: requestedKey=gpt-5.2-pro; target=GPT-5.5 Pro; resolvedLabel=Pro",
      ),
    );
  });

  test("prints model-picker diagnostics without verbose mode", async () => {
    const log = vi.fn();

    await runBrowserSessionExecution(
      {
        runOptions: baseRunOptions,
        browserConfig: baseConfig,
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 42,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser: vi.fn(async ({ log: browserLog }) => {
          browserLog('[browser] Model picker diagnostic: {"targetLevel":"extended"}');
          return {
            answerText: "ok",
            answerMarkdown: "ok",
            tookMs: 1000,
            answerTokens: 1,
            answerChars: 2,
          };
        }),
      },
    );

    expect(log).toHaveBeenCalledWith(
      '[browser] Model picker diagnostic: {"targetLevel":"extended"}',
    );
  });

  test("warns when a large browser Pro run finishes suspiciously quickly", () => {
    const warnings = buildBrowserRunWarnings({
      runOptions: { ...baseRunOptions, model: "gpt-5.5-pro" },
      browserConfig: { desiredModel: "GPT-5.5 Pro" },
      inputTokens: 42_641,
      elapsedMs: 53_000,
      modelSelection: {
        requestedModel: "GPT-5.5 Pro",
        resolvedLabel: null,
        strategy: "select",
        status: "unavailable",
        verified: false,
        source: "config",
        capturedAt: "2026-05-13T00:00:00.000Z",
      },
    });

    expect(warnings).toEqual([
      expect.objectContaining({
        code: "browser-pro-fast-large-run",
        message: expect.stringContaining("Large browser Pro run completed quickly"),
      }),
    ]);
  });

  test("passes ChatGPT image output paths into the browser runner", async () => {
    const executeBrowser = vi.fn(async () => ({
      answerText: "ok",
      answerMarkdown: "ok",
      artifacts: [{ kind: "transcript" as const, path: "/tmp/transcript.md" }],
      tookMs: 1000,
      answerTokens: 1,
      answerChars: 2,
    }));

    await runBrowserSessionExecution(
      {
        runOptions: {
          ...baseRunOptions,
          sessionId: "image-session",
          generateImage: "/tmp/generated.png",
          outputPath: "/tmp/output.png",
        },
        browserConfig: baseConfig,
        cwd: "/repo",
        log: vi.fn(),
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 5,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser,
      },
    );

    expect(executeBrowser).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "image-session",
        generateImagePath: "/tmp/generated.png",
        outputPath: "/tmp/output.png",
      }),
    );
  });

  test("passes browser follow-up prompts into the browser runner", async () => {
    const executeBrowser = vi.fn(async () => ({
      answerText: "ok",
      answerMarkdown: "ok",
      tookMs: 1000,
      answerTokens: 1,
      answerChars: 2,
    }));

    await runBrowserSessionExecution(
      {
        runOptions: {
          ...baseRunOptions,
          browserFollowUps: ["challenge the recommendation", "summarize the final decision"],
        },
        browserConfig: baseConfig,
        cwd: "/repo",
        log: vi.fn(),
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 5,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser,
      },
    );

    expect(executeBrowser).toHaveBeenCalledWith(
      expect.objectContaining({
        followUpPrompts: ["challenge the recommendation", "summarize the final decision"],
      }),
    );
  });

  test("persists attach-mode runtime metadata from the browser runner", async () => {
    const log = vi.fn();
    const persistRuntimeHint = vi.fn();
    const executeBrowser = vi.fn(async (options) => {
      await options.runtimeHintCb?.({
        browserTransport: "cdp" as const,
        chromeBrowserWSEndpoint: "ws://127.0.0.1:9222/devtools/browser/abc",
        chromeProfileRoot: "/Users/peter/Library/Application Support/Google/Chrome",
        chromeTargetId: "target-2",
        tabUrl: "https://chatgpt.com/c/attached",
      });
      return {
        answerText: "ok",
        answerMarkdown: "ok",
        tookMs: 100,
        answerTokens: 2,
        answerChars: 2,
        browserTransport: "cdp" as const,
        chromeBrowserWSEndpoint: "ws://127.0.0.1:9222/devtools/browser/abc",
        chromeProfileRoot: "/Users/peter/Library/Application Support/Google/Chrome",
        chromeTargetId: "target-2",
        tabUrl: "https://chatgpt.com/c/attached",
      };
    });

    const result = await runBrowserSessionExecution(
      {
        runOptions: baseRunOptions,
        browserConfig: { attachRunning: true },
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 10,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser,
        persistRuntimeHint,
      },
    );

    expect(persistRuntimeHint).toHaveBeenCalledWith(
      expect.objectContaining({
        browserTransport: "cdp",
        chromeBrowserWSEndpoint: "ws://127.0.0.1:9222/devtools/browser/abc",
        chromeProfileRoot: "/Users/peter/Library/Application Support/Google/Chrome",
        chromeTargetId: "target-2",
        tabUrl: "https://chatgpt.com/c/attached",
      }),
    );
    expect(result.runtime).toMatchObject({
      browserTransport: "cdp",
      chromeBrowserWSEndpoint: "ws://127.0.0.1:9222/devtools/browser/abc",
      chromeProfileRoot: "/Users/peter/Library/Application Support/Google/Chrome",
      chromeTargetId: "target-2",
      tabUrl: "https://chatgpt.com/c/attached",
    });
  });

  test("suppresses automation noise when not verbose", async () => {
    const log = vi.fn();
    const noisyLogger = vi.fn();
    await runBrowserSessionExecution(
      {
        runOptions: { ...baseRunOptions, verbose: false },
        browserConfig: baseConfig,
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 5,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser: async ({ log: automationLog }) => {
          automationLog?.("Prompt textarea ready");
          noisyLogger();
          return {
            answerText: "text",
            answerMarkdown: "markdown",
            tookMs: 1,
            answerTokens: 1,
            answerChars: 4,
          };
        },
      },
    );
    expect(log.mock.calls.some((call) => /Launching browser mode/.test(String(call[0])))).toBe(
      true,
    );
    expect(log.mock.calls.some((call) => /Prompt textarea ready/.test(String(call[0])))).toBe(
      false,
    );
    expect(noisyLogger).toHaveBeenCalled(); // ensure executeBrowser ran
  });

  test("passes a remote host's no-focus setting up to the session", async () => {
    const result = await runBrowserSessionExecution(
      { runOptions: baseRunOptions, browserConfig: { noFocus: true }, cwd: "/repo", log: vi.fn() },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 5,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser: async () => ({
          answerText: "text",
          answerMarkdown: "markdown",
          tookMs: 1,
          answerTokens: 1,
          answerChars: 4,
          noFocus: false,
        }),
      },
    );
    expect(result.noFocus).toBe(false);
  });

  test("prints fallback retry logs even when not verbose", async () => {
    const log = vi.fn();
    await runBrowserSessionExecution(
      {
        runOptions: { ...baseRunOptions, verbose: false },
        browserConfig: baseConfig,
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 5,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser: async ({ log: automationLog }) => {
          automationLog?.("[browser] Inline prompt too large; retrying with file uploads.");
          return {
            answerText: "text",
            answerMarkdown: "markdown",
            tookMs: 1,
            answerTokens: 1,
            answerChars: 4,
          };
        },
      },
    );
    expect(
      log.mock.calls.some((call) => String(call[0]).includes("Inline prompt too large; retrying")),
    ).toBe(true);
  });

  test("prints the no-focus fallback line but not routine focus emulation without verbose", async () => {
    const log = vi.fn();
    await runBrowserSessionExecution(
      {
        runOptions: { ...baseRunOptions, verbose: false },
        browserConfig: { noFocus: true },
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 5,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser: async ({ log: automationLog }) => {
          const browserLog = automationLog ?? (() => {});
          // The real helpers emit these lines; one target enables emulation, one cannot.
          const working = { Emulation: { setFocusEmulationEnabled: async () => ({}) } };
          const broken = {
            Emulation: {
              setFocusEmulationEnabled: async () => {
                throw new Error("not supported");
              },
            },
          };
          await enableFocusEmulation(working as never, browserLog, "local target");
          const emulated = await enableFocusEmulation(broken as never, browserLog, "local target");
          shouldActivateBeforeTrustedInput(true, emulated, browserLog);
          return {
            answerText: "text",
            answerMarkdown: "markdown",
            tookMs: 1,
            answerTokens: 1,
            answerChars: 4,
          };
        },
      },
    );
    const printed = log.mock.calls.map((call) => String(call[0]));
    expect(printed).toContain(
      "[browser] Focus emulation is unavailable; no-focus fallback: Oracle will bring Chrome to the front before trusted clicks.",
    );
    expect(printed.some((line) => line.includes("Focus emulation enabled"))).toBe(false);
  });

  test("prints manual login guidance even when not verbose", async () => {
    const log = vi.fn();
    await runBrowserSessionExecution(
      {
        runOptions: { ...baseRunOptions, verbose: false },
        browserConfig: baseConfig,
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 5,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser: async ({ log: automationLog }) => {
          automationLog?.(
            "[browser] Manual login required: sign into chatgpt.com in the Chrome window.",
          );
          return {
            answerText: "text",
            answerMarkdown: "markdown",
            tookMs: 1,
            answerTokens: 1,
            answerChars: 4,
          };
        },
      },
    );
    expect(log.mock.calls.some((call) => String(call[0]).includes("Manual login required"))).toBe(
      true,
    );
  });

  test("prints browser thinking heartbeat logs even when not verbose", async () => {
    const log = vi.fn();
    await runBrowserSessionExecution(
      {
        runOptions: { ...baseRunOptions, verbose: false },
        browserConfig: baseConfig,
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 5,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser: async ({ log: automationLog }) => {
          automationLog?.("[browser] ChatGPT thinking - 30s elapsed; status=planning");
          return {
            answerText: "text",
            answerMarkdown: "markdown",
            tookMs: 1,
            answerTokens: 1,
            answerChars: 4,
          };
        },
      },
    );
    expect(log.mock.calls.some((call) => String(call[0]).includes("ChatGPT thinking"))).toBe(true);
  });

  test("prints the failed login probe detail without verbose mode", async () => {
    const log = vi.fn();
    const runtime = {
      evaluate: vi.fn().mockResolvedValue({
        result: {
          value: {
            ok: false,
            status: 0,
            backendStatus: 0,
            pageUrl: "about:blank",
            error: "TypeError: Failed to fetch",
          },
        },
      }),
    } as unknown as ChromeClient["Runtime"];
    await expect(
      runBrowserSessionExecution(
        {
          runOptions: { ...baseRunOptions, verbose: false },
          browserConfig: baseConfig,
          cwd: "/repo",
          log,
        },
        {
          assemblePrompt: async () => ({
            markdown: "prompt",
            composerText: "prompt",
            estimatedInputTokens: 5,
            attachments: [],
            inlineFileCount: 0,
            tokenEstimateIncludesInlineFiles: false,
            attachmentsPolicy: "auto",
            attachmentMode: "inline",
            fallback: null,
          }),
          executeBrowser: async ({ log: automationLog }) => {
            await ensureLoggedIn(runtime, automationLog ?? (() => {}), { appliedCookies: 0 });
            throw new Error("unreachable");
          },
        },
      ),
    ).rejects.toThrow(/ChatGPT page did not load/);
    expect(
      log.mock.calls.some((call) =>
        /^\[browser\] Login probe failed \(sessionStatus=0, .*url=about:blank/.test(
          String(call[0]),
        ),
      ),
    ).toBe(true);
  });

  test("keeps auth URL query and fragment values out of the always-printed probe line", async () => {
    const log = vi.fn();
    const runtime = {
      evaluate: vi
        .fn()
        .mockResolvedValueOnce({
          result: {
            value: {
              ok: false,
              status: 200,
              sessionResolved: true,
              pageUrl:
                "https://auth.openai.com/log-in?state=STATE_SENTINEL&login_hint=person%40example.test#frag=FRAG_SENTINEL",
            },
          },
        })
        .mockResolvedValue({
          result: { value: { clicked: false, reason: "multiple-accounts", accountCount: 2 } },
        }),
    } as unknown as ChromeClient["Runtime"];
    const error = await runBrowserSessionExecution(
      {
        runOptions: { ...baseRunOptions, verbose: false },
        browserConfig: baseConfig,
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 5,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser: async ({ log: automationLog }) => {
          await ensureLoggedIn(runtime, automationLog ?? (() => {}), { appliedCookies: 0 });
          throw new Error("unreachable");
        },
      },
    ).catch((caught: unknown) => caught);
    const printed = [...log.mock.calls.map((call) => String(call[0])), String(error)].join("\n");
    expect(printed).toContain("url=https://auth.openai.com/log-in,");
    expect(printed).not.toMatch(/SENTINEL|login_hint|person/);
  });

  test("prints each approval wait and heartbeat without verbose mode", async () => {
    const log = vi.fn();
    await runBrowserSessionExecution(
      {
        runOptions: { ...baseRunOptions, verbose: false },
        browserConfig: baseConfig,
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 5,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser: async ({ log: automationLog }) => {
          automationLog?.(
            "[browser] Waiting for Chrome remote debugging approval for 127.0.0.1:9222...",
          );
          automationLog?.(
            "[browser] Still waiting for Chrome remote debugging approval for 127.0.0.1:9222 (15s elapsed). Click Allow in an open Chrome window.",
          );
          return {
            answerText: "text",
            answerMarkdown: "markdown",
            tookMs: 1,
            answerTokens: 1,
            answerChars: 4,
          };
        },
      },
    );
    expect(
      log.mock.calls.filter((call) => String(call[0]).includes("remote debugging approval")),
    ).toHaveLength(2);
  });

  test("prints browser follow-up progress logs even when not verbose", async () => {
    const log = vi.fn();
    await runBrowserSessionExecution(
      {
        runOptions: { ...baseRunOptions, verbose: false },
        browserConfig: baseConfig,
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 5,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser: async ({ log: automationLog }) => {
          automationLog?.("[browser] Sending follow-up 1/1");
          return {
            answerText: "text",
            answerMarkdown: "markdown",
            tookMs: 1,
            answerTokens: 1,
            answerChars: 4,
          };
        },
      },
    );
    expect(log.mock.calls.some((call) => String(call[0]).includes("Sending follow-up"))).toBe(true);
  });

  test("prints browser archive logs and returns archive metadata", async () => {
    const log = vi.fn();
    const result = await runBrowserSessionExecution(
      {
        runOptions: { ...baseRunOptions, verbose: false },
        browserConfig: baseConfig,
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 5,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser: async ({ log: automationLog }) => {
          automationLog?.("[browser] Archived ChatGPT conversation after saving local artifacts.");
          return {
            answerText: "text",
            answerMarkdown: "markdown",
            tookMs: 1,
            answerTokens: 1,
            answerChars: 4,
            archive: {
              mode: "auto" as const,
              attempted: true,
              archived: true,
              conversationUrl: "https://chatgpt.com/c/abc",
            },
          };
        },
      },
    );

    expect(log.mock.calls.some((call) => String(call[0]).includes("Archived ChatGPT"))).toBe(true);
    expect(result.archive).toMatchObject({
      archived: true,
      conversationUrl: "https://chatgpt.com/c/abc",
    });
  });

  test("prints browser control guidance even when not verbose", async () => {
    const log = vi.fn();
    await runBrowserSessionExecution(
      {
        runOptions: { ...baseRunOptions, verbose: false },
        browserConfig: baseConfig,
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 5,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser: async ({ log: automationLog }) => {
          automationLog?.(
            "[browser] Browser control: launch visible Chrome; may focus/control the browser UI.",
          );
          automationLog?.(
            "[browser] Browser guidance: Use --browser-attach-running to reduce desktop disruption.",
          );
          automationLog?.("[browser] Prompt textarea ready");
          return {
            answerText: "text",
            answerMarkdown: "markdown",
            tookMs: 1,
            answerTokens: 1,
            answerChars: 4,
          };
        },
      },
    );

    expect(log.mock.calls.some((call) => String(call[0]).includes("Browser control"))).toBe(true);
    expect(log.mock.calls.some((call) => String(call[0]).includes("Browser guidance"))).toBe(true);
    expect(log.mock.calls.some((call) => String(call[0]).includes("Prompt textarea ready"))).toBe(
      false,
    );
  });

  test("passes fallback submission through to browser runner", async () => {
    const log = vi.fn();
    const executeBrowser = vi.fn(async () => ({
      answerText: "text",
      answerMarkdown: "markdown",
      tookMs: 1,
      answerTokens: 1,
      answerChars: 4,
    }));
    await runBrowserSessionExecution(
      {
        runOptions: { ...baseRunOptions, verbose: false },
        browserConfig: baseConfig,
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 5,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: {
            composerText: "fallback prompt",
            attachments: [{ path: "/repo/a.txt", displayPath: "a.txt", sizeBytes: 1 }],
            bundled: null,
          },
        }),
        executeBrowser,
      },
    );
    expect(executeBrowser).toHaveBeenCalledWith(
      expect.objectContaining({
        fallbackSubmission: expect.objectContaining({
          prompt: "fallback prompt",
          attachments: [expect.objectContaining({ path: "/repo/a.txt", displayPath: "a.txt" })],
          prepare: expect.any(Function),
        }),
      }),
    );
  });

  test("removes generated browser bundles after execution even when the run fails", async () => {
    const bundleDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-browser-bundle-"));
    const bundlePath = path.join(bundleDir, "attachments-bundle.zip");
    await fs.writeFile(bundlePath, "zip");
    const executeBrowser = vi.fn(async () => {
      throw new Error("browser exploded");
    });

    await expect(
      runBrowserSessionExecution(
        {
          runOptions: baseRunOptions,
          browserConfig: baseConfig,
          cwd: "/repo",
          log: vi.fn(),
        },
        {
          assemblePrompt: async () => ({
            markdown: "prompt",
            composerText: "prompt",
            estimatedInputTokens: 5,
            attachments: [
              {
                path: bundlePath,
                displayPath: bundlePath,
                sizeBytes: 3,
                generatedBundle: true,
              },
            ],
            inlineFileCount: 0,
            tokenEstimateIncludesInlineFiles: false,
            attachmentsPolicy: "always",
            attachmentMode: "bundle",
            fallback: null,
          }),
          executeBrowser,
        },
      ),
    ).rejects.toThrow(/browser exploded/i);

    await expect(fs.access(bundleDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("redacts inline cookies from verbose logs without changing execution credentials", async () => {
    const log = vi.fn();
    const inlineCookies = [
      { name: "synthetic-session", value: "synthetic-cookie-value", domain: ".chatgpt.com" },
    ];
    const executeBrowser = vi.fn(async () => ({
      answerText: "text",
      answerMarkdown: "markdown",
      tookMs: 10,
      answerTokens: 1,
      answerChars: 5,
    }));
    await runBrowserSessionExecution(
      {
        runOptions: { ...baseRunOptions, verbose: true },
        browserConfig: { inlineCookies },
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 1,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser,
      },
    );
    expect(log.mock.calls.flat().join("\n")).not.toContain("synthetic-cookie-value");
    expect(executeBrowser).toHaveBeenCalledWith(
      expect.objectContaining({ config: expect.objectContaining({ inlineCookies }) }),
    );
  });

  test("respects verbose logging", async () => {
    const log = vi.fn();
    await runBrowserSessionExecution(
      {
        runOptions: { ...baseRunOptions, verbose: true },
        browserConfig: { keepBrowser: true },
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 1,
          attachments: [{ path: "/repo/a.txt", displayPath: "a.txt", sizeBytes: 1024 }],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "upload",
          fallback: null,
        }),
        executeBrowser: async () => ({
          answerText: "text",
          answerMarkdown: "markdown",
          tookMs: 10,
          answerTokens: 1,
          answerChars: 5,
        }),
      },
    );
    expect(log.mock.calls.some((call) => String(call[0]).includes("Browser attachments"))).toBe(
      true,
    );
  });

  test("verbose output spells out token labels", async () => {
    const log = vi.fn();
    await runBrowserSessionExecution(
      {
        runOptions: { ...baseRunOptions, verbose: true },
        browserConfig: baseConfig,
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 10,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser: async () => ({
          answerText: "text",
          answerMarkdown: "markdown",
          tookMs: 100,
          answerTokens: 5,
          answerChars: 10,
        }),
      },
    );

    const finishedLine = log.mock.calls
      .map((c) => String(c[0]))
      .find((line) => line.includes("↑") && line.includes("↓") && line.includes("Δ"));
    expect(finishedLine).toBeDefined();
    expect(finishedLine).toContain("[browser]");
    expect(finishedLine).not.toContain("tok(");
    expect(finishedLine).not.toContain("tokens (");
  });

  test("non-verbose output keeps short token label", async () => {
    const log = vi.fn();
    await runBrowserSessionExecution(
      {
        runOptions: { ...baseRunOptions, verbose: false },
        browserConfig: baseConfig,
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 10,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser: async () => ({
          answerText: "text",
          answerMarkdown: "markdown",
          tookMs: 100,
          answerTokens: 5,
          answerChars: 10,
        }),
      },
    );

    const finishedLine = log.mock.calls
      .map((c) => String(c[0]))
      .find((line) => line.includes("↑") && line.includes("↓") && line.includes("Δ"));
    expect(finishedLine).toBeDefined();
    expect(finishedLine).toContain("[browser]");
    expect(finishedLine).not.toContain("tok(");
    expect(finishedLine).not.toContain("tokens (");
  });

  test("uses a verified picker label in the live browser finish line", async () => {
    const log = vi.fn();
    await runBrowserSessionExecution(
      {
        runOptions: { ...baseRunOptions, model: "gpt-5.5-pro" },
        browserConfig: { desiredModel: "Pro", modelStrategy: "select" },
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 10,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser: async () => ({
          answerText: "text",
          answerMarkdown: "markdown",
          tookMs: 100,
          answerTokens: 5,
          answerChars: 10,
          modelSelection: {
            requestedModel: "Pro",
            resolvedLabel: "Pro",
            strategy: "select",
            status: "already-selected",
            verified: true,
            source: "chatgpt-model-picker",
            capturedAt: "2026-07-12T00:00:00.000Z",
          },
        }),
      },
    );

    const finishedLine = log.mock.calls
      .map((call) => String(call[0]))
      .find((line) => line.includes("↑") && line.includes("↓") && line.includes("Δ"));
    expect(finishedLine).toContain("Pro[browser]");
    expect(finishedLine).not.toContain("gpt-5.5-pro[browser]");
  });

  test("keeps the requested key in the live finish line when picker evidence is unverified", async () => {
    const log = vi.fn();
    await runBrowserSessionExecution(
      {
        runOptions: { ...baseRunOptions, model: "gpt-5.5-pro" },
        browserConfig: { desiredModel: "Pro", modelStrategy: "current" },
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 10,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser: async () => ({
          answerText: "text",
          answerMarkdown: "markdown",
          tookMs: 100,
          answerTokens: 5,
          answerChars: 10,
          modelSelection: {
            requestedModel: "Pro",
            resolvedLabel: "Thinking 5.5 Heavy",
            strategy: "current",
            status: "already-selected",
            verified: false,
            source: "chatgpt-model-picker",
            capturedAt: "2026-07-12T00:00:00.000Z",
          },
        }),
      },
    );

    const finishedLine = log.mock.calls
      .map((call) => String(call[0]))
      .find((line) => line.includes("↑") && line.includes("↓") && line.includes("Δ"));
    expect(finishedLine).toContain("gpt-5.5-pro[browser]");
    expect(finishedLine).not.toContain("Thinking 5.5 Heavy[browser]");
  });

  test("passes heartbeat interval through to browser runner", async () => {
    const log = vi.fn();
    const executeBrowser = vi.fn(async () => ({
      answerText: "text",
      answerMarkdown: "markdown",
      tookMs: 10,
      answerTokens: 1,
      answerChars: 5,
    }));
    await runBrowserSessionExecution(
      {
        runOptions: { ...baseRunOptions, heartbeatIntervalMs: 15_000 },
        browserConfig: baseConfig,
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 5,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser,
      },
    );
    expect(executeBrowser).toHaveBeenCalledWith(
      expect.objectContaining({ heartbeatIntervalMs: 15_000 }),
    );
  });

  test("allows Gemini in browser mode with custom executor", async () => {
    const log = vi.fn();
    const executeBrowser = vi.fn().mockResolvedValue({
      answerText: "gemini response",
      answerMarkdown: "gemini response",
      tookMs: 100,
      answerTokens: 5,
      answerChars: 15,
    });
    const result = await runBrowserSessionExecution(
      {
        runOptions: { ...baseRunOptions, model: "gemini-3-pro" },
        browserConfig: baseConfig,
        cwd: "/repo",
        log,
      },
      {
        assemblePrompt: async () => ({
          markdown: "prompt",
          composerText: "prompt",
          estimatedInputTokens: 1,
          attachments: [],
          inlineFileCount: 0,
          tokenEstimateIncludesInlineFiles: false,
          attachmentsPolicy: "auto",
          attachmentMode: "inline",
          fallback: null,
        }),
        executeBrowser,
      },
    );
    expect(result.answerText).toBe("gemini response");
    expect(executeBrowser).toHaveBeenCalled();
  });
});
