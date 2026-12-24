import path from "node:path";
import os from "node:os";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import {
  __test__,
  classifyPreservedBrowserErrorForTest,
  formatBrowserTurnTranscript,
  isLocalChromeHostForTest,
  maybeArchiveCompletedConversationForTest,
  resolveRemoteTabLeaseProfileDirForTest,
  runBrowserMode,
  runSubmissionWithRecoveryForTest,
  shouldPreferSystemTmpDirForTest,
  shouldPreserveBrowserOnErrorForTest,
} from "../../src/browser/index.js";
import { buildCompletionVisibilityExpressionForTest } from "../../src/browser/actions/assistantResponse.js";
import { resolveBrowserConfig } from "../../src/browser/config.js";
import { redactBrowserConfigForDebugLog } from "../../src/browser/configLogging.js";
import { BrowserAutomationError } from "../../src/oracle/errors.js";
import { buildPromptEchoMatcher } from "../../src/browser/reattachHelpers.js";

describe("prompt echo recovery", () => {
  const prompt = "Review this change";
  const input = {
    answerText: prompt,
    answerMarkdown: prompt,
    matcher: buildPromptEchoMatcher(prompt),
    copied: false,
    logger: () => {},
  };

  test("waits for two repeats of the longest non-echo snapshot", async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const readSnapshot = vi
      .fn()
      .mockResolvedValueOnce({ text: prompt })
      .mockResolvedValueOnce({ text: "Part" })
      .mockResolvedValue({ text: "Complete answer" });
    const answer = __test__.recoverPromptEcho({ ...input, readSnapshot });
    await vi.runAllTimersAsync();
    expect(await answer).toEqual({
      answerText: "Complete answer",
      answerMarkdown: "Complete answer",
    });
    expect(readSnapshot).toHaveBeenCalledTimes(5);
  });

  test("surfaces a terminal UI failure during echo recovery", async () => {
    await expect(
      __test__.recoverPromptEcho({
        ...input,
        readSnapshot: async () => ({ uiError: "temporary_unavailable" }),
      }),
    ).rejects.toMatchObject({ details: { stage: "assistant-ui-error" } });
  });
});

describe("generated image response failures", () => {
  test("completes image generation when a detached gallery appears without answer text", async () => {
    const evaluate = vi.fn(async ({ expression }: { expression: string }) => ({
      result: {
        value: expression.includes("const isGeneratedImage")
          ? [{ url: "blob:https://chatgpt.com/00000000-0000-4000-8000-000000000001", width: 1024 }]
          : { text: "Edit", turnIndex: 2 },
      },
    }));
    await expect(
      __test__.pollGeneratedImageOrTextAssistantResponse({ evaluate } as never, 100, 2),
    ).resolves.toMatchObject({ text: "Generated image" });
  });

  test("rejects a current Retry failure instead of accepting its text as an image answer", async () => {
    const evaluate = vi.fn().mockResolvedValue({
      result: {
        value: {
          text: "Something went wrong while generating the response.",
          turnIndex: 2,
          uiError: "temporary_unavailable",
        },
      },
    });
    await expect(
      __test__.pollGeneratedImageOrTextAssistantResponse(
        { evaluate } as unknown as Parameters<
          typeof __test__.pollGeneratedImageOrTextAssistantResponse
        >[0],
        30_000,
        2,
      ),
    ).rejects.toMatchObject({
      details: { stage: "assistant-ui-error", code: "chatgpt-ui-warning" },
    });
    expect(evaluate).toHaveBeenCalledOnce();
  });

  test("does not accept chrome text just because the html quotes an estuary file URL", async () => {
    const evaluate = vi.fn(async ({ expression }: { expression: string }) => ({
      result: {
        value: expression.includes("const isGeneratedImage")
          ? []
          : {
              text: "Edit",
              html: "<p>See /backend-api/estuary/content?id=file_quoted</p>",
              turnIndex: 2,
            },
      },
    }));
    await expect(
      __test__.pollGeneratedImageOrTextAssistantResponse({ evaluate } as never, 100, 2),
    ).resolves.toBeNull();
  });
});

describe("shouldPreserveBrowserOnErrorForTest", () => {
  test("preserves the browser for headful cloudflare challenge errors", () => {
    const error = new BrowserAutomationError("Cloudflare challenge detected.", {
      stage: "cloudflare-challenge",
    });
    expect(shouldPreserveBrowserOnErrorForTest(error, false)).toBe(true);
  });

  test("does not preserve the browser for headless cloudflare challenge errors", () => {
    const error = new BrowserAutomationError("Cloudflare challenge detected.", {
      stage: "cloudflare-challenge",
    });
    expect(shouldPreserveBrowserOnErrorForTest(error, true)).toBe(false);
  });

  test("preserves the browser for headful assistant capture errors", () => {
    const timeout = new BrowserAutomationError("assistant timed out", {
      stage: "assistant-timeout",
    });
    const recheck = new BrowserAutomationError("assistant recheck failed", {
      stage: "assistant-recheck",
    });
    const uiError = new BrowserAutomationError("assistant failed", {
      stage: "assistant-ui-error",
    });

    expect(shouldPreserveBrowserOnErrorForTest(timeout, false)).toBe(true);
    expect(shouldPreserveBrowserOnErrorForTest(recheck, false)).toBe(true);
    expect(shouldPreserveBrowserOnErrorForTest(uiError, false)).toBe(true);
    expect(classifyPreservedBrowserErrorForTest(timeout, false)).toBe("reattachable-capture");
    expect(classifyPreservedBrowserErrorForTest(recheck, false)).toBe("reattachable-capture");
    expect(classifyPreservedBrowserErrorForTest(uiError, false)).toBe("reattachable-capture");
  });

  test("preserves an unresponsive headless tab for recovery", () => {
    const error = new BrowserAutomationError("frozen", {
      stage: "assistant-timeout",
      rendererUnresponsive: true,
    });
    expect(shouldPreserveBrowserOnErrorForTest(error, true)).toBe(true);
  });

  test("does not preserve ordinary assistant capture errors in headless mode", () => {
    const error = new BrowserAutomationError("assistant timed out", {
      stage: "assistant-timeout",
    });

    expect(shouldPreserveBrowserOnErrorForTest(error, true)).toBe(false);
    expect(classifyPreservedBrowserErrorForTest(error, true)).toBeNull();
  });

  test("does not preserve the browser for unrelated browser errors", () => {
    const error = new BrowserAutomationError("other browser error", {
      stage: "execute-browser",
    });
    expect(shouldPreserveBrowserOnErrorForTest(error, false)).toBe(false);
    expect(classifyPreservedBrowserErrorForTest(error, false)).toBeNull();
  });

  test("classifies Cloudflare preservation separately from assistant capture preservation", () => {
    const error = new BrowserAutomationError("Cloudflare challenge detected.", {
      stage: "cloudflare-challenge",
    });

    expect(classifyPreservedBrowserErrorForTest(error, false)).toBe("cloudflare-challenge");
  });
});

describe("authenticated model-selection errors", () => {
  test("preserves picker diagnostics without adding cookie guidance", () => {
    const error = new BrowserAutomationError(
      'Unable to find model option matching "GPT-5.2 Instant". Available: GPT-5.6 Sol.',
      { stage: "model-selection" },
    );

    const normalized = __test__.normalizeAuthenticatedModelSelectionError(error);

    expect(normalized).toBe(error);
    expect(normalized.message).toContain("Available: GPT-5.6 Sol");
    expect(normalized.message).not.toMatch(/cookies|log in/i);
  });
});

describe("browser run target cleanup", () => {
  test("never retains a copied profile after a preserved browser error", () => {
    expect(
      __test__.shouldKeepLocalBrowserOpen({
        effectiveKeepBrowser: false,
        preserveBrowserOnError: true,
        usingCopiedProfile: true,
      }),
    ).toBe(false);
  });

  test("keeps existing retention semantics for ordinary profiles", () => {
    expect(
      __test__.shouldKeepLocalBrowserOpen({
        effectiveKeepBrowser: false,
        preserveBrowserOnError: true,
        usingCopiedProfile: false,
      }),
    ).toBe(true);
  });

  test("keeps the completed conversation tab when keepBrowser is enabled", () => {
    expect(
      __test__.shouldCloseOwnedRunTargetAfterRun({
        runStatus: "complete",
        ownsTarget: true,
        keepBrowser: true,
      }),
    ).toBe(false);
  });

  test("closes owned completed tabs by default", () => {
    expect(
      __test__.shouldCloseOwnedRunTargetAfterRun({
        runStatus: "complete",
        ownsTarget: true,
        keepBrowser: false,
      }),
    ).toBe(true);
  });

  test("closes a completed service-owned tab while keeping shared Chrome alive", () => {
    expect(
      __test__.shouldCloseOwnedRunTargetAfterRun({
        runStatus: "complete",
        ownsTarget: true,
        keepBrowser: true,
        closeOwnedTabOnComplete: true,
      }),
    ).toBe(true);
  });

  test("does not close attached or incomplete targets", () => {
    expect(
      __test__.shouldCloseOwnedRunTargetAfterRun({
        runStatus: "complete",
        ownsTarget: false,
        keepBrowser: false,
        closeOwnedTabOnComplete: true,
      }),
    ).toBe(false);
    expect(
      __test__.shouldCloseOwnedRunTargetAfterRun({
        runStatus: "attempted",
        ownsTarget: true,
        keepBrowser: false,
        closeOwnedTabOnComplete: true,
      }),
    ).toBe(false);
  });

  test("schedules final blank cleanup for retained manual-login Chrome", () => {
    expect(
      __test__.shouldCleanupBlankTabsAfterLastLease({
        runStatus: "complete",
        ownsTarget: true,
        connectionClosedUnexpectedly: false,
        manualLogin: true,
        keepBrowser: true,
        chromePort: 9222,
      }),
    ).toBe(true);
    expect(
      __test__.shouldCleanupBlankTabsAfterLastLease({
        runStatus: "complete",
        ownsTarget: true,
        connectionClosedUnexpectedly: false,
        manualLogin: true,
        keepBrowser: false,
        chromePort: 9222,
      }),
    ).toBe(false);
    expect(
      __test__.shouldCleanupBlankTabsAfterLastLease({
        runStatus: "attempted",
        ownsTarget: true,
        connectionClosedUnexpectedly: false,
        manualLogin: true,
        keepBrowser: true,
        chromePort: 9222,
      }),
    ).toBe(false);
    expect(
      __test__.shouldCleanupBlankTabsAfterLastLease({
        runStatus: "complete",
        ownsTarget: false,
        connectionClosedUnexpectedly: false,
        manualLogin: true,
        keepBrowser: true,
        chromePort: 9222,
      }),
    ).toBe(false);
    expect(
      __test__.shouldCleanupBlankTabsAfterLastLease({
        runStatus: "complete",
        ownsTarget: true,
        connectionClosedUnexpectedly: true,
        manualLogin: true,
        keepBrowser: true,
        chromePort: 9222,
      }),
    ).toBe(false);
  });

  test("keeps shared Chrome alive when another tab lease remains", async () => {
    const terminateSharedChrome = vi.fn(async () => true);
    const closeOwnedRunTarget = vi.fn(async () => undefined);
    const cleanupBlankTabs = vi.fn(async () => undefined);
    const logger = vi.fn();
    const lease = {
      id: "lease-one",
      update: vi.fn(async () => undefined),
      release: vi.fn(async ({ onRelease }) => {
        await onRelease?.({ isLastLease: false });
      }),
    };

    const result = await __test__.releaseLocalBrowserTabLease({
      lease,
      closeOwnedRunTarget,
      cleanupBlankTabs,
      terminateSharedChrome,
      logger,
    });

    expect(result).toEqual({ keepBrowserOpen: true, terminationHandled: false });
    expect(closeOwnedRunTarget).toHaveBeenCalledOnce();
    expect(cleanupBlankTabs).not.toHaveBeenCalled();
    expect(terminateSharedChrome).not.toHaveBeenCalled();
    expect(logger).toHaveBeenCalledWith(expect.stringContaining("Other ChatGPT tab leases"));
  });

  test("terminates shared Chrome only inside the final tab lease release", async () => {
    const order: string[] = [];
    const logger = vi.fn();
    const lease = {
      id: "lease-last",
      update: vi.fn(async () => undefined),
      release: vi.fn(async ({ onRelease }) => {
        order.push("release-start");
        await onRelease?.({ isLastLease: true });
        order.push("release-finish");
      }),
    };

    const result = await __test__.releaseLocalBrowserTabLease({
      lease,
      closeOwnedRunTarget: async () => {
        order.push("close-target");
      },
      cleanupBlankTabs: async () => {
        order.push("cleanup-blank");
      },
      terminateSharedChrome: async () => {
        order.push("terminate-chrome");
        return true;
      },
      logger,
    });

    expect(result).toEqual({ keepBrowserOpen: false, terminationHandled: true });
    expect(order).toEqual([
      "release-start",
      "close-target",
      "cleanup-blank",
      "terminate-chrome",
      "release-finish",
    ]);
  });

  test("fails closed when final shared Chrome termination cannot be verified", async () => {
    const logger = vi.fn();
    const lease = {
      id: "lease-last-failed-termination",
      update: vi.fn(async () => undefined),
      release: vi.fn(async ({ onRelease }) => {
        await onRelease?.({ isLastLease: true });
      }),
    };

    const result = await __test__.releaseLocalBrowserTabLease({
      lease,
      closeOwnedRunTarget: async () => undefined,
      cleanupBlankTabs: async () => undefined,
      terminateSharedChrome: async () => false,
      logger,
    });

    expect(result).toEqual({ keepBrowserOpen: true, terminationHandled: false });
    expect(logger).toHaveBeenCalledWith(
      expect.stringContaining("Could not verify shared Chrome termination"),
    );
  });

  test("surfaces a registry unlock failure after final-lease cleanup succeeds", async () => {
    const logger = vi.fn();
    const releaseFailure = new Error("registry lock removal exhausted");
    const lease = {
      id: "lease-last-unlock-failure",
      update: vi.fn(async () => undefined),
      release: vi.fn(async ({ onRelease }) => {
        await onRelease?.({ isLastLease: true });
        throw releaseFailure;
      }),
    };

    const result = await __test__.releaseLocalBrowserTabLease({
      lease,
      closeOwnedRunTarget: async () => undefined,
      cleanupBlankTabs: async () => undefined,
      terminateSharedChrome: async () => true,
      logger,
    });

    expect(result).toEqual({
      keepBrowserOpen: false,
      terminationHandled: true,
      releaseError: releaseFailure,
    });
    expect(logger).toHaveBeenCalledWith(expect.stringContaining("restart Oracle/Codex MCP"));
  });

  test("fails closed when the tab lease release decision is unavailable", async () => {
    const terminateSharedChrome = vi.fn(async () => true);
    const logger = vi.fn();
    const lease = {
      id: "lease-unknown",
      update: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
    };

    const result = await __test__.releaseLocalBrowserTabLease({
      lease,
      closeOwnedRunTarget: async () => undefined,
      cleanupBlankTabs: async () => undefined,
      terminateSharedChrome,
      logger,
    });

    expect(result).toEqual({ keepBrowserOpen: true, terminationHandled: false });
    expect(terminateSharedChrome).not.toHaveBeenCalled();
    expect(logger).toHaveBeenCalledWith(expect.stringContaining("Could not verify final"));
  });
});

describe("manual-login profile setup gate", () => {
  test("announces missing login and reveals the window before retrying", async () => {
    const evaluate = vi
      .fn()
      .mockResolvedValueOnce({ result: { value: { ok: false, domLoginCta: true } } })
      .mockResolvedValueOnce({ result: { value: { clicked: false, reason: "not-found" } } })
      .mockResolvedValue({ result: { value: { ok: true } } });
    const logger = vi.fn();
    const onLoginRequired = vi.fn(async () => {});
    await __test__.waitForLogin({
      runtime: { evaluate } as never,
      logger,
      appliedCookies: 0,
      manualLogin: true,
      timeoutMs: 5000,
      keepBrowser: false,
      onLoginRequired,
    });
    expect(onLoginRequired).toHaveBeenCalledOnce();
    expect(logger).toHaveBeenCalledWith(expect.stringContaining("[browser] Manual login required"));
  });

  test("fails fast with a not-loaded error instead of waiting for a sign-in", async () => {
    const evaluate = vi.fn().mockResolvedValue({
      result: {
        value: {
          ok: false,
          status: 0,
          backendStatus: 0,
          pageUrl: "about:blank",
          error: "TypeError: Failed to fetch",
        },
      },
    });
    const logger = vi.fn();
    const onLoginRequired = vi.fn(async () => {});
    vi.useFakeTimers();
    try {
      const start = Date.now();
      let settledAt = 0;
      const outcome = __test__
        .waitForLogin({
          runtime: { evaluate } as never,
          logger,
          appliedCookies: 0,
          manualLogin: true,
          timeoutMs: 5000,
          keepBrowser: false,
          onLoginRequired,
        })
        .then(
          () => "passed" as const,
          (error: unknown) => {
            settledAt = Date.now();
            return error;
          },
        );
      await vi.advanceTimersByTimeAsync(60_000);
      const error = await outcome;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/^ChatGPT page did not load \(url=about:blank/);
      expect(settledAt - start).toBeLessThan(1_000);
    } finally {
      vi.useRealTimers();
    }
    expect(onLoginRequired).not.toHaveBeenCalled();
    expect(logger).not.toHaveBeenCalledWith(expect.stringContaining("Manual login required"));
  });

  test("fails fast for an uninitialized manual-login profile unless setup keeps Chrome open", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "oracle-empty-profile-"));
    try {
      await expect(
        __test__.assertManualLoginProfileReadyForRun({
          userDataDir: dir,
          keepBrowser: false,
        }),
      ).rejects.toThrow(/private Chrome profile/i);

      await expect(
        __test__.assertManualLoginProfileReadyForRun({
          userDataDir: dir,
          keepBrowser: true,
        }),
      ).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("accepts an initialized manual-login Chrome profile", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "oracle-initialized-profile-"));
    try {
      await mkdir(path.join(dir, "Default"));
      await expect(
        __test__.assertManualLoginProfileReadyForRun({
          userDataDir: dir,
          keepBrowser: false,
        }),
      ).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("formats the first-time setup command with the selected profile", () => {
    expect(__test__.formatManualLoginSetupCommand("/tmp/oracle profile")).toContain(
      '--browser-manual-login-profile-dir "/tmp/oracle profile"',
    );
  });

  test("caps non-setup manual-login waits so MCP callers fail fast", () => {
    expect(__test__.resolveManualLoginWaitMs(20 * 60_000, false)).toBe(30_000);
    expect(__test__.resolveManualLoginWaitMs(5_000, false)).toBe(5_000);
    expect(__test__.resolveManualLoginWaitMs(20 * 60_000, true)).toBe(20 * 60_000);
  });
});

describe("thinking time selection policy", () => {
  test("keeps explicit effort selection enabled for Deep Research", () => {
    const config = resolveBrowserConfig({
      desiredModel: "gpt-5.6-sol",
      thinkingTime: "pro",
      researchMode: "deep",
    });

    expect(__test__.shouldApplyThinkingTimeSelection(config)).toBe(true);
  });

  test("does not select an effort when none was requested", () => {
    const config = resolveBrowserConfig({ researchMode: "deep" });

    expect(__test__.shouldApplyThinkingTimeSelection(config)).toBe(false);
  });
});

describe("formatBrowserTurnTranscript", () => {
  test("keeps single-turn browser output unchanged", () => {
    expect(
      formatBrowserTurnTranscript([
        {
          label: "Initial response",
          answerText: "plain answer",
          answerMarkdown: "**plain answer**",
        },
      ]),
    ).toEqual({
      answerText: "plain answer",
      answerMarkdown: "**plain answer**",
    });
  });

  test("formats multi-turn consult output with follow-up prompts", () => {
    const result = formatBrowserTurnTranscript([
      {
        label: "Initial response",
        answerText: "initial answer",
        answerMarkdown: "initial answer",
      },
      {
        label: "Follow-up 1",
        prompt: "Challenge your previous recommendation.",
        answerText: "revised answer",
        answerMarkdown: "revised answer",
      },
    ]);

    expect(result.answerMarkdown).toContain("## Initial response");
    expect(result.answerMarkdown).toContain("## Follow-up 1");
    expect(result.answerMarkdown).toContain(
      "### Prompt\n\nChallenge your previous recommendation.",
    );
    expect(result.answerMarkdown).toContain("### Answer\n\nrevised answer");
    expect(result.answerText).toBe(result.answerMarkdown);
  });
});

describe("ChatGPT UI warning detection", () => {
  test("classifies request-speed warnings as rate limits", () => {
    expect(
      __test__.classifyChatGptUiWarningText(
        "You are sending too many requests too quickly. Please try again later.",
      ),
    ).toBe("rate_limit");
  });

  test("classifies visually mangled request-speed modal text as rate limits", () => {
    expect(
      __test__.classifyChatGptUiWarningText(
        "Too many reque t. You’re making reque t too quickly. We’ve temporarily limited access to your conversations. Please wait a few minutes before trying again.",
      ),
    ).toBe("rate_limit");
  });

  test("classifies bare retry-later warnings as temporary unavailability", () => {
    expect(__test__.classifyChatGptUiWarningText("Try again later.")).toBe("temporary_unavailable");
  });

  test("collects visible warning candidates from the browser DOM", async () => {
    const Runtime = {
      evaluate: vi.fn().mockResolvedValue({
        result: {
          value: [
            {
              text: "You are sending too many requests too quickly. Please try again later.",
              source: "selector",
              role: "alert",
              ariaLive: "assertive",
              selector: '[role="alert"]',
            },
            {
              text: "ordinary page text",
              source: "visible-warning-text",
            },
          ],
        },
      }),
    };

    await expect(__test__.collectChatGptUiWarnings(Runtime as never)).resolves.toEqual([
      {
        type: "rate_limit",
        message: "You are sending too many requests too quickly. Please try again later.",
        source: "selector",
        role: "alert",
        ariaLive: "assertive",
        selector: '[role="alert"]',
      },
    ]);
    const expression = Runtime.evaluate.mock.calls[0]?.[0]?.expression;
    expect(expression).not.toContain("createTreeWalker");
    expect(expression).not.toContain('[class*="error" i]');
    expect(expression).not.toContain('[class*="warning" i]');
    expect(expression).toContain("current = current.parentElement");
    expect(expression).toContain("Number.parseFloat(currentStyle.opacity || '1') === 0");
  });

  test("redacts account and token-like values from warning details", async () => {
    const Runtime = {
      evaluate: vi.fn().mockResolvedValue({
        result: {
          value: [
            {
              text: "Sign in as private@example.test with session_token=secret-session-value",
              source: "selector",
              role: "dialog",
              selector: '[role="dialog"]',
            },
          ],
        },
      }),
    };

    const warnings = await __test__.collectChatGptUiWarnings(Runtime as never);
    expect(warnings).toEqual([
      {
        type: "auth_or_challenge",
        message: "Sign in as [redacted-email] with session_token=[redacted]",
        source: "selector",
        role: "dialog",
        ariaLive: null,
        selector: '[role="dialog"]',
      },
    ]);
    expect(JSON.stringify(warnings)).not.toContain("private@example.test");
    expect(JSON.stringify(warnings)).not.toContain("secret-session-value");
  });

  test("builds a structured timeout error when ChatGPT shows a blocking warning", async () => {
    const Runtime = {
      evaluate: vi.fn().mockResolvedValue({
        result: {
          value: [
            {
              text: "You are sending too many requests too quickly. Please try again later.",
              source: "selector",
              role: "alert",
              ariaLive: "assertive",
              selector: '[role="alert"]',
            },
          ],
        },
      }),
    };
    const logger = vi.fn<(message: string) => void>();

    const error = await __test__.createAssistantTimeoutError({
      Runtime: Runtime as never,
      logger: logger as never,
      runtime: { chromePort: 9222 },
      diagnostics: { domPath: "/tmp/assistant-timeout.dom.json" },
      cause: new Error("timeout"),
    });

    expect(error.message).toContain("rate-limit warning");
    expect(error.details).toMatchObject({
      stage: "assistant-timeout",
      code: "chatgpt-ui-warning",
      runtime: { chromePort: 9222 },
      diagnostics: { domPath: "/tmp/assistant-timeout.dom.json" },
      uiWarning: {
        type: "rate_limit",
        message: "You are sending too many requests too quickly. Please try again later.",
      },
    });
    expect(logger).toHaveBeenCalledWith(
      "[browser] ChatGPT UI warning detected (rate_limit): You are sending too many requests too quickly. Please try again later.",
    );
  });

  test("keeps the generic timeout error when no blocking warning is visible", async () => {
    const Runtime = {
      evaluate: vi.fn().mockResolvedValue({ result: { value: [] } }),
    };

    const error = await __test__.createAssistantTimeoutError({
      Runtime: Runtime as never,
      logger: vi.fn() as never,
      runtime: { chromePort: 9222 },
      cause: new Error("timeout"),
    });

    expect(error.message).toBe(
      "Assistant response timed out before completion; reattach later to capture the answer.",
    );
    expect(error.details).toMatchObject({
      stage: "assistant-timeout",
      runtime: { chromePort: 9222 },
    });
    expect(error.details).not.toHaveProperty("uiWarning");
  });

  test("routes plain response observer timeouts through assistant timeout handling", () => {
    expect(__test__.isAssistantResponseTimeoutError(new Error("Response timeout"))).toBe(true);
    expect(__test__.isAssistantResponseTimeoutError(new Error("Navigation timeout"))).toBe(false);
  });

  test("waits for prior turns to hydrate before retrying capture after a stall reload", async () => {
    vi.useFakeTimers();
    try {
      let reloaded = false;
      let hydrated = false;
      const responseProbeHydrationStates: boolean[] = [];
      const partial = { text: "Synthetic preamble.", messageId: "mid", turnId: "tid" };
      const complete = {
        text: "Synthetic complete answer after safe reload.",
        messageId: "mid",
        turnId: "tid",
      };
      const Runtime = {
        evaluate: vi.fn(async (params: { expression?: string; awaitPromise?: boolean }) => {
          const expression = String(params.expression ?? "");
          if (expression === "location.href") {
            return { result: { value: "https://chatgpt.com/c/synthetic-recovery" } };
          }
          if (expression.startsWith("document.querySelectorAll(")) {
            return { result: { value: hydrated ? 2 : 0 } };
          }
          if (expression.includes("const selectors =")) {
            return { result: { value: true } };
          }
          if (params.awaitPromise) {
            responseProbeHydrationStates.push(hydrated);
            if (!reloaded) {
              return new Promise(() => undefined);
            }
            return { result: { type: "object", value: complete } };
          }
          if (expression.includes("extractAssistantTurn")) {
            return { result: { value: reloaded ? complete : partial } };
          }
          if (expression === buildCompletionVisibilityExpressionForTest(complete)) {
            return { result: { value: reloaded } };
          }
          return { result: { value: false } };
        }),
        terminateExecution: vi.fn().mockResolvedValue(undefined),
      };
      const Page = {
        navigate: vi.fn(async () => {
          reloaded = true;
          setTimeout(() => {
            hydrated = true;
          }, 250);
          return {};
        }),
      };

      const promise = __test__.waitForAssistantResponseWithReload(
        Runtime as never,
        Page as never,
        3_000,
        vi.fn() as never,
        undefined,
        "synthetic-recovery",
      );
      await vi.advanceTimersByTimeAsync(10_000);

      await expect(promise).resolves.toMatchObject({ text: complete.text });
      expect(Page.navigate).toHaveBeenCalledOnce();
      expect(responseProbeHydrationStates).toEqual([false, true]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("browser follow-ups", () => {
  test("rejects direct attachment basename collisions before launching Chrome", async () => {
    await expect(
      runBrowserMode({
        prompt: "test",
        attachments: [
          { path: "/tmp/first/SKILL.md", displayPath: "first/SKILL.md" },
          { path: "/tmp/second/SKILL.md", displayPath: "second/SKILL.md" },
        ],
      }),
    ).rejects.toMatchObject({
      details: {
        stage: "upload",
        code: "attachment-basename-collision",
        collisions: [
          {
            basename: "SKILL.md",
            files: ["first/SKILL.md", "second/SKILL.md"],
          },
        ],
        files: ["first/SKILL.md", "second/SKILL.md"],
      },
    });
  });

  test("rejects copy-profile with manual-login before launching Chrome", async () => {
    await expect(
      runBrowserMode({
        prompt: "test",
        config: {
          manualLogin: true,
          copyProfileSource: "/tmp/source-profile",
        },
      }),
    ).rejects.toThrow(/cannot be combined.*browser-manual-login/i);
  });

  test("rejects copy-profile with existing-browser modes before connecting", async () => {
    await expect(
      runBrowserMode({
        prompt: "test",
        config: {
          attachRunning: true,
          copyProfileSource: "/tmp/source-profile",
        },
      }),
    ).rejects.toThrow(/cannot be combined.*remote Chrome/i);
    await expect(
      runBrowserMode({
        prompt: "test",
        config: {
          remoteChrome: { host: "127.0.0.1", port: 9222 },
          copyProfileSource: "/tmp/source-profile",
        },
      }),
    ).rejects.toThrow(/cannot be combined.*remote Chrome/i);
  });

  test("rejects Deep Research follow-ups before launching Chrome", async () => {
    await expect(
      runBrowserMode({
        prompt: "research this",
        followUpPrompts: ["now challenge the report"],
        config: { researchMode: "deep" },
      }),
    ).rejects.toThrow(/follow-ups are not supported with Deep Research/i);
  });
});

describe("browser conversation archiving", () => {
  test("does not attempt archive when required local artifacts were not saved", async () => {
    const runtime = {
      evaluate: vi.fn(),
    };
    const log = vi.fn();

    await expect(
      maybeArchiveCompletedConversationForTest({
        Runtime: runtime as never,
        logger: log as never,
        config: resolveBrowserConfig({ archiveConversations: "always" }),
        conversationUrl: "https://chatgpt.com/c/abc",
        followUpCount: 0,
        requiredArtifactsSaved: false,
      }),
    ).resolves.toMatchObject({
      mode: "always",
      attempted: false,
      archived: false,
      reason: "artifact-save-failed",
    });
    expect(runtime.evaluate).not.toHaveBeenCalled();
  });
});

describe("remote Chrome option warnings", () => {
  test("does not mark browser-chrome-path as ignored for attach-running", () => {
    expect(
      __test__.listIgnoredRemoteChromeFlags({
        attachRunning: true,
        chromePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      }),
    ).not.toContain("--browser-chrome-path");
  });

  test("marks browser-chrome-path as ignored for classic remote-chrome", () => {
    expect(
      __test__.listIgnoredRemoteChromeFlags({
        attachRunning: false,
        chromePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      }),
    ).toContain("--browser-chrome-path");
  });

  test("marks browser-headless as ignored for classic remote-chrome", () => {
    expect(
      __test__.listIgnoredRemoteChromeFlags({
        attachRunning: false,
        headless: true,
      }),
    ).toContain("--browser-headless");
  });
});

describe("remote Chrome cleanup", () => {
  test("unrefs a kept browser so the CLI can exit after preserving Chrome", () => {
    const unref = vi.fn();

    __test__.detachKeptChromeProcess({
      process: { unref } as never,
    });

    expect(unref).toHaveBeenCalledTimes(1);
  });

  test("closes the dedicated target after a completed run", async () => {
    const closeConnection = vi.fn().mockResolvedValue(undefined);
    const closeClient = vi.fn().mockResolvedValue(undefined);

    await __test__.closeRemoteConnectionAfterRun({
      connectionClosedUnexpectedly: false,
      connection: { close: closeConnection },
      client: { close: closeClient },
      preserveTarget: false,
    });

    expect(closeConnection).toHaveBeenCalledTimes(1);
    expect(closeClient).not.toHaveBeenCalled();
  });

  test("disconnects the browser transport while retaining an incomplete target", async () => {
    const closeConnection = vi.fn().mockResolvedValue(undefined);
    const closeClient = vi.fn().mockResolvedValue(undefined);

    await __test__.closeRemoteConnectionAfterRun({
      connectionClosedUnexpectedly: false,
      connection: { close: closeConnection },
      client: { close: closeClient },
      preserveTarget: true,
    });

    expect(closeConnection).toHaveBeenCalledExactlyOnceWith({ preserveTarget: true });
    expect(closeClient).not.toHaveBeenCalled();
  });

  test("detaches raw target clients when a run attaches to an existing remote tab", async () => {
    const closeClient = vi.fn().mockResolvedValue(undefined);

    await __test__.closeRemoteConnectionAfterRun({
      connectionClosedUnexpectedly: false,
      connection: null,
      client: { close: closeClient },
      preserveTarget: false,
    });

    expect(closeClient).toHaveBeenCalledTimes(1);
  });

  test("releases an already-lost connection without closing its target", async () => {
    const closeConnection = vi.fn().mockResolvedValue(undefined);
    const closeClient = vi.fn().mockResolvedValue(undefined);

    await __test__.closeRemoteConnectionAfterRun({
      connectionClosedUnexpectedly: true,
      connection: { close: closeConnection },
      client: { close: closeClient },
      preserveTarget: true,
    });

    expect(closeConnection).toHaveBeenCalledExactlyOnceWith({ preserveTarget: true });
    expect(closeClient).not.toHaveBeenCalled();
  });
});

describe("image-only assistant turn detection", () => {
  test("treats ChatGPT image-only chrome text as non-answer UI", () => {
    expect(__test__.isImageOnlyUiChromeText("Stopped thinking\nEdit")).toBe(true);
    expect(__test__.isImageOnlyUiChromeText("Edit")).toBe(true);
    expect(__test__.isImageOnlyUiChromeText("Thought for 12s Edit")).toBe(true);
    expect(__test__.isImageOnlyUiChromeText("Reasoning Thought for 12s Edit")).toBe(true);
    expect(__test__.isImageOnlyUiChromeText("Pro thinking Thought for 3.5s Edit")).toBe(true);
    expect(__test__.isImageOnlyUiChromeText("PR169_IMAGE_OK")).toBe(false);
  });
});

describe("redactBrowserConfigForDebugLog", () => {
  test("redacts inline cookie values while preserving count context", () => {
    const redacted = redactBrowserConfigForDebugLog({
      inlineCookies: [
        { name: "__Secure-next-auth.session-token", value: "secret-token" },
        { name: "_account", value: "secret-account" },
      ],
      inlineCookiesSource: "inline-file",
      debug: true,
    });

    expect(redacted).toMatchObject({
      inlineCookies: "[redacted:2 cookies]",
      inlineCookieCount: 2,
      inlineCookiesSource: "inline-file",
      debug: true,
    });
    expect(JSON.stringify(redacted)).not.toContain("secret-token");
    expect(JSON.stringify(redacted)).not.toContain("secret-account");
  });

  test("leaves missing inline cookies unchanged", () => {
    expect(redactBrowserConfigForDebugLog({ debug: true })).toEqual({ debug: true });
  });
});

describe("shouldPreferSystemTmpDirForTest", () => {
  test("prefers /tmp for Linux tmpdirs under a hidden home segment", () => {
    expect(shouldPreferSystemTmpDirForTest("linux", "/home/openclaw/.tmp", "/home/openclaw")).toBe(
      true,
    );
    expect(
      shouldPreferSystemTmpDirForTest("linux", "/home/openclaw/.cache/tmp", "/home/openclaw"),
    ).toBe(true);
  });

  test("keeps normal Linux tmpdirs and non-Linux platforms unchanged", () => {
    expect(shouldPreferSystemTmpDirForTest("linux", "/tmp", "/home/openclaw")).toBe(false);
    expect(shouldPreferSystemTmpDirForTest("linux", "/home/openclaw/tmp", "/home/openclaw")).toBe(
      false,
    );
    expect(shouldPreferSystemTmpDirForTest("darwin", "/Users/me/.tmp", "/Users/me")).toBe(false);
  });

  test("does not treat sibling home paths as inside the home directory", () => {
    expect(shouldPreferSystemTmpDirForTest("linux", "/home/openclaw2/.tmp", "/home/openclaw")).toBe(
      false,
    );
  });
});

describe("runSubmissionWithRecoveryForTest", () => {
  test("rejects colliding fallback basenames before preparing or submitting fallback", async () => {
    const submit = vi
      .fn()
      .mockRejectedValueOnce(
        new BrowserAutomationError("prompt too large", { code: "prompt-too-large" }),
      );
    const prepareFallbackSubmission = vi.fn().mockResolvedValue(undefined);

    await expect(
      runSubmissionWithRecoveryForTest({
        prompt: "inline prompt",
        attachments: [],
        fallbackSubmission: {
          prompt: "fallback prompt",
          attachments: [
            { path: "/tmp/first/SKILL.md", displayPath: "first/SKILL.md", sizeBytes: 5 },
            { path: "/tmp/second/SKILL.md", displayPath: "second/SKILL.md", sizeBytes: 6 },
          ],
        },
        submit,
        reloadPromptComposer: vi.fn().mockResolvedValue(undefined),
        prepareFallbackSubmission,
        logger: vi.fn<(message: string) => void>(),
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining(
        'inline prompt was too large, but its upload fallback cannot safely include multiple files named "SKILL.md"',
      ),
      details: {
        stage: "upload-fallback",
        code: "attachment-basename-collision",
        collisions: [
          {
            basename: "SKILL.md",
            files: ["first/SKILL.md", "second/SKILL.md"],
          },
        ],
        files: ["first/SKILL.md", "second/SKILL.md"],
      },
    });

    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith("inline prompt", []);
    expect(prepareFallbackSubmission).not.toHaveBeenCalled();
  });

  test("preserves prompt-too-large fallback after a dead-composer retry", async () => {
    const submit = vi
      .fn()
      .mockRejectedValueOnce(new BrowserAutomationError("dead composer", { code: "dead-composer" }))
      .mockRejectedValueOnce(
        new BrowserAutomationError("prompt too large", { code: "prompt-too-large" }),
      )
      .mockResolvedValueOnce({
        baselineTurns: 7,
        baselineAssistantText: "done",
      });
    const reloadPromptComposer = vi.fn().mockResolvedValue(undefined);
    const prepareFallbackSubmission = vi.fn().mockResolvedValue(undefined);
    const logger = vi.fn<(message: string) => void>();

    await expect(
      runSubmissionWithRecoveryForTest({
        prompt: "inline prompt",
        attachments: [],
        fallbackSubmission: {
          prompt: "fallback prompt",
          attachments: [{ path: "/tmp/fallback.txt", displayPath: "fallback.txt", sizeBytes: 12 }],
        },
        submit,
        reloadPromptComposer,
        prepareFallbackSubmission,
        logger,
      }),
    ).resolves.toEqual({
      baselineTurns: 7,
      baselineAssistantText: "done",
    });

    expect(reloadPromptComposer).toHaveBeenCalledTimes(1);
    expect(prepareFallbackSubmission).toHaveBeenCalledTimes(1);
    expect(logger).toHaveBeenCalledWith(
      "[browser] Inline prompt too large; retrying with file uploads.",
    );
    expect(submit).toHaveBeenNthCalledWith(1, "inline prompt", []);
    expect(submit).toHaveBeenNthCalledWith(2, "inline prompt", []);
    expect(submit).toHaveBeenNthCalledWith(3, "fallback prompt", [
      expect.objectContaining({ displayPath: "fallback.txt" }),
    ]);
  });

  test("materializes fallback attachments before retrying a prompt-too-large submit", async () => {
    const fallbackSubmission = {
      prompt: "unbundled fallback",
      attachments: [{ path: "/tmp/one.txt", displayPath: "one.txt", sizeBytes: 3 }],
      prepare: vi.fn(async () => {
        fallbackSubmission.prompt = "bundled fallback";
        fallbackSubmission.attachments = [
          {
            path: "/tmp/attachments-bundle.zip",
            displayPath: "attachments-bundle.zip",
            sizeBytes: 12,
          },
        ];
      }),
    };
    const submit = vi
      .fn()
      .mockRejectedValueOnce(
        new BrowserAutomationError("prompt too large", { code: "prompt-too-large" }),
      )
      .mockResolvedValueOnce({
        baselineTurns: 1,
        baselineAssistantText: "ok",
      });

    await runSubmissionWithRecoveryForTest({
      prompt: "inline prompt",
      attachments: [],
      fallbackSubmission,
      submit,
      reloadPromptComposer: vi.fn().mockResolvedValue(undefined),
      prepareFallbackSubmission: vi.fn().mockResolvedValue(undefined),
      logger: vi.fn<(message: string) => void>(),
    });

    expect(fallbackSubmission.prepare).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenNthCalledWith(2, "bundled fallback", [
      expect.objectContaining({ displayPath: "attachments-bundle.zip" }),
    ]);
  });

  test("throws when prompt-too-large happens again after fallback", async () => {
    const submit = vi
      .fn()
      .mockRejectedValueOnce(
        new BrowserAutomationError("prompt too large", { code: "prompt-too-large" }),
      )
      .mockRejectedValueOnce(
        new BrowserAutomationError("prompt too large again", { code: "prompt-too-large" }),
      );

    await expect(
      runSubmissionWithRecoveryForTest({
        prompt: "inline prompt",
        attachments: [],
        fallbackSubmission: {
          prompt: "fallback prompt",
          attachments: [],
        },
        submit,
        reloadPromptComposer: vi.fn().mockResolvedValue(undefined),
        prepareFallbackSubmission: vi.fn().mockResolvedValue(undefined),
        logger: vi.fn<(message: string) => void>(),
      }),
    ).rejects.toThrow(/prompt too large again/i);
  });
});

describe("resolveRemoteTabLeaseProfileDirForTest", () => {
  test("coordinates remote Chrome only when a manual-login profile is configured", () => {
    const coordinated = resolveBrowserConfig({
      remoteChrome: { host: "127.0.0.1", port: 9222 },
      manualLogin: true,
      manualLoginProfileDir: "/tmp/oracle-profile",
    });
    expect(resolveRemoteTabLeaseProfileDirForTest(coordinated)).toBe(
      path.resolve("/tmp/oracle-profile"),
    );

    const uncoordinated = resolveBrowserConfig({
      remoteChrome: { host: "127.0.0.1", port: 9222 },
      manualLogin: false,
      manualLoginProfileDir: "/tmp/oracle-profile",
    });
    expect(resolveRemoteTabLeaseProfileDirForTest(uncoordinated)).toBeNull();
  });
});

describe("isLocalChromeHostForTest", () => {
  test.each(["localhost", "LOCALHOST", "127.0.0.1", "127.12.34.56", "::1", "[::1]"])(
    "accepts loopback host %s",
    (host) => {
      expect(isLocalChromeHostForTest(host)).toBe(true);
    },
  );

  test.each(["remote-host", "192.168.1.5", "10.0.0.2", "2001:db8::1"])(
    "rejects remote host %s",
    (host) => {
      expect(isLocalChromeHostForTest(host)).toBe(false);
    },
  );
});
