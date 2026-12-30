import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import { resumeBrowserSession, __test__ } from "../../src/browser/reattach.js";
import * as chromeLifecycle from "../../src/browser/chromeLifecycle.js";
import type { BrowserLogger, ChromeClient } from "../../src/browser/types.js";
import { BrowserAutomationError, BrowserRunCancelledError } from "../../src/oracle/errors.js";
import { browserPromptFingerprint } from "../../src/browser/promptFingerprint.js";

type FakeTarget = { id?: string; targetId?: string; type?: string; url?: string };
type FakeClient = {
  // biome-ignore lint/style/useNamingConvention: mirrors DevTools protocol domain names
  Runtime: {
    enable: () => void;
    evaluate: (params: {
      expression: string;
      returnByValue?: boolean;
    }) => Promise<{ result: { value: unknown } }>;
  };
  // biome-ignore lint/style/useNamingConvention: mirrors DevTools protocol domain names
  DOM: { enable: () => void };
  // biome-ignore lint/style/useNamingConvention: mirrors DevTools protocol domain names
  Page?: { enable: () => void };
  close: () => Promise<void> | void;
};

describe("resumeBrowserSession", () => {
  test("removes a temporary recovery profile created as cancellation arrives", async () => {
    const cancellation = new AbortController();
    const launchChrome = vi.fn();
    let profileDir = "";
    const createTemporaryProfile = async () => {
      profileDir = await mkdtemp(path.join(os.tmpdir(), "oracle-reattach-cancel-test-"));
      cancellation.abort();
      return profileDir;
    };

    await expect(
      resumeBrowserSession(
        {},
        // Windows defaults to the persistent manual-login profile, so pin the
        // temporary-profile path this test is exercising on every platform.
        { manualLogin: false },
        vi.fn() as BrowserLogger,
        {
          signal: cancellation.signal,
          createTemporaryProfile,
          launchChrome: launchChrome as never,
        },
      ),
    ).rejects.toThrow(BrowserRunCancelledError);

    expect(launchChrome).not.toHaveBeenCalled();
    await expect(stat(profileDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.each(["ping", "enable"])(
    "reopens the saved conversation once when %s stalls",
    async (stage) => {
      vi.useFakeTimers();
      try {
        const never = () => new Promise<never>(() => undefined);
        const enable = vi.fn(never);
        const close = vi.fn(async () => {});
        const recoverSession = vi.fn(async () => ({
          answerText: "saved",
          answerMarkdown: "saved",
        }));
        const connect = vi.fn(async () => ({
          Runtime: {
            enable,
            evaluate: stage === "ping" ? never : async () => ({ result: { value: 2 } }),
          },
          DOM: { enable },
          Page: { enable },
          close,
        })) as unknown as (options?: unknown) => Promise<ChromeClient>;

        const result = resumeBrowserSession(
          { chromePort: 9222, chromeTargetId: "frozen", tabUrl: "https://chatgpt.com/c/saved" },
          { timeoutMs: 1_000 },
          vi.fn() as BrowserLogger,
          { listTargets: vi.fn(async () => []), connect, recoverSession },
        );

        await vi.advanceTimersByTimeAsync(50_000);
        expect((await result).answerText).toBe("saved");
        expect(enable).toHaveBeenCalledTimes(stage === "ping" ? 0 : 1);
        expect(close).toHaveBeenCalledOnce();
        expect(recoverSession).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test.each([
    "match",
    "missing",
    "follow-up",
    "ambiguous",
    "older turns unmounted",
    "prior answer",
    "repeated prompt",
    "saved URL only",
  ])(
    "checks available turn evidence before accepting a recovered answer (%s)",
    async (scenario) => {
      const matches =
        scenario !== "missing" && scenario !== "prior answer" && scenario !== "repeated prompt";
      const pending =
        scenario === "ambiguous" ||
        scenario === "prior answer" ||
        scenario === "repeated prompt" ||
        scenario === "older turns unmounted";
      const followup = scenario === "follow-up" || pending;
      const legacy = scenario === "saved URL only";
      const browserWSEndpoint = legacy ? "wss://chrome.example/devtools/browser/test" : undefined;
      vi.useFakeTimers();
      const url = "https://chatgpt.com/c/saved";
      const close = vi.fn(async () => {});
      const evaluate = vi.fn(async ({ expression }: { expression: string }) => ({
        result: {
          value:
            followup && expression.includes("messageId:")
              ? {
                  text: "next question",
                  messageId: pending ? undefined : "next",
                  index: 4,
                  previousUserId: "previous",
                }
              : matches
                ? 0
                : null,
        },
      }));
      const fresh = vi.spyOn(chromeLifecycle, "connectToRemoteChrome").mockResolvedValue({
        client: { Runtime: { evaluate } } as never,
        close,
      });
      // The turn list may settle before the message ID mounts on the saved prompt.
      if (scenario === "follow-up") evaluate.mockResolvedValueOnce({ result: { value: null } });
      const waitForAssistantResponse = vi.fn(async () => ({ text: "saved", meta: {} }));
      const recoverSession = vi.fn();
      try {
        const result = resumeBrowserSession(
          {
            chromePort: legacy ? undefined : 9222,
            chromeBrowserWSEndpoint: browserWSEndpoint,
            chromeTargetId: "original",
            tabUrl: legacy ? url : "https://chatgpt.com/",
            promptSubmitted: legacy ? undefined : !pending,
            pendingSubmission: pending
              ? {
                  promptHash: browserPromptFingerprint("next question", ""),
                  minTurnIndex:
                    scenario === "older turns unmounted"
                      ? 8
                      : matches
                        ? 4
                        : scenario === "repeated prompt"
                          ? 2
                          : 6,
                  previousUserId: scenario === "older turns unmounted" ? "previous" : undefined,
                }
              : undefined,
            submittedPromptHash:
              followup && !pending ? browserPromptFingerprint("next question", "next") : undefined,
          },
          { timeoutMs: 5_000, manualLogin: true },
          () => {},
          {
            listTargets: async () => [{ id: "original", url, type: "page" }],
            connect: async () =>
              ({
                Runtime: { evaluate: () => new Promise(() => {}) },
                close: async () => {},
              }) as never,
            promptPreview: legacy ? undefined : "original prompt",
            waitForConversationHydration: async () => 2,
            waitForAssistantResponse,
            captureAssistantMarkdown: async () => null,
            recoverSession,
          },
        );
        const done = matches
          ? expect(result).resolves.toMatchObject({ answerText: "saved" })
          : expect(result).rejects.toThrow(/submitted prompt/);
        await vi.advanceTimersByTimeAsync(2_000);
        await done;
        expect(fresh).toHaveBeenCalledWith(
          "127.0.0.1",
          9222,
          expect.any(Function),
          url,
          browserWSEndpoint,
          expect.objectContaining({ fallbackToDefault: false }),
        );
        expect(waitForAssistantResponse).toHaveBeenCalledTimes(matches ? 1 : 0);
        if (matches)
          expect(waitForAssistantResponse).toHaveBeenCalledWith(
            expect.any(Object),
            5_000,
            expect.any(Function),
            followup ? 4 : 0,
          );
        expect(close).toHaveBeenCalledOnce();
        expect(recoverSession).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        fresh.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  test("does not relaunch or capture a different reply if the conversation has advanced", async () => {
    const url = "https://chatgpt.com/c/saved";
    const recoverSession = vi.fn();
    const waitForAssistantResponse = vi.fn();
    const close = vi.fn(async () => {});
    await expect(
      resumeBrowserSession(
        {
          chromePort: 9222,
          chromeTargetId: "saved",
          tabUrl: url,
          submittedPromptHash: browserPromptFingerprint("first", "old"),
        },
        {},
        () => {},
        {
          listTargets: async () => [{ id: "saved", type: "page", url }],
          connect: async () =>
            ({
              Runtime: {
                evaluate: async ({ expression }: { expression: string }) => ({
                  result: {
                    value:
                      expression === "location.href"
                        ? url
                        : { text: "later", messageId: "new", index: 4 },
                  },
                }),
              },
              close,
            }) as never,
          waitForConversationHydration: async () => 6,
          waitForAssistantResponse,
          recoverSession,
        },
      ),
    ).rejects.toThrow(/latest user message/);
    expect(waitForAssistantResponse).not.toHaveBeenCalled();
    expect(recoverSession).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  test("cancels an in-flight response wait without falling back to a new browser", async () => {
    const cancellation = new AbortController();
    const close = vi.fn(async () => {});
    const recoverSession = vi.fn();
    const waitForAssistantResponse = vi.fn(() => new Promise<never>(() => undefined));
    const runtime = {
      chromePort: 9222,
      chromeTargetId: "saved-tab",
      tabUrl: "https://chatgpt.com/c/saved",
    };
    const evaluate = vi.fn(async ({ expression }: { expression: string }) => ({
      result: { value: expression === "location.href" ? runtime.tabUrl : 2 },
    }));
    const connect = vi.fn(async () => ({
      Runtime: { enable: vi.fn(), evaluate },
      DOM: { enable: vi.fn() },
      close,
    })) as unknown as (options?: unknown) => Promise<ChromeClient>;

    const logger = vi.fn() as BrowserLogger;
    const execution = resumeBrowserSession(runtime, { timeoutMs: 60_000 }, logger, {
      signal: cancellation.signal,
      listTargets: vi.fn(async () => [
        { targetId: "saved-tab", type: "page", url: runtime.tabUrl },
      ]),
      connect,
      waitForConversationHydration: vi.fn(async () => 2),
      waitForAssistantResponse,
      recoverSession,
    });
    await vi.waitFor(() => expect(waitForAssistantResponse).toHaveBeenCalledOnce());
    cancellation.abort();

    await expect(execution).rejects.toThrow(BrowserRunCancelledError);
    expect(close).toHaveBeenCalledOnce();
    expect(recoverSession).not.toHaveBeenCalled();
  });

  test("uses the saved approval wait for both browser-level reattach connections", async () => {
    const list = vi
      .spyOn(chromeLifecycle, "listRemoteChromeTargets")
      .mockResolvedValue([
        { targetId: "saved-tab", type: "page", url: "https://chatgpt.com/c/saved" },
      ]);
    const connect = vi
      .spyOn(chromeLifecycle, "connectToRemoteChromeTarget")
      .mockRejectedValue(new Error("synthetic stop after attach"));
    const logger = vi.fn<(message: string) => void>();
    const recoverSession = vi.fn(async () => ({
      answerText: "recovered",
      answerMarkdown: "recovered",
    }));
    try {
      await resumeBrowserSession(
        {
          chromePort: 9222,
          chromeBrowserWSEndpoint: "ws://127.0.0.1:9222/devtools/browser/approval-fixture",
          chromeTargetId: "saved-tab",
          tabUrl: "https://chatgpt.com/c/saved",
        },
        { approvalWaitMs: 300_000 },
        logger,
        { recoverSession },
      );
      expect(list).toHaveBeenCalledWith(
        expect.objectContaining({ approvalWaitMs: 300_000, logger }),
      );
      expect(connect).toHaveBeenCalledWith(
        "127.0.0.1",
        9222,
        logger,
        expect.objectContaining({
          approvalWaitMs: 300_000,
          targetId: "saved-tab",
          closeTargetOnDispose: false,
        }),
      );
    } finally {
      list.mockRestore();
      connect.mockRestore();
    }
  });

  test.each([true, false])(
    "creates a reattach tab in the background only when the session saved noFocus=%s",
    async (noFocus) => {
      // No saved tab is listed, so reattach must create one through the browser socket.
      const list = vi.spyOn(chromeLifecycle, "listRemoteChromeTargets").mockResolvedValue([]);
      const connect = vi
        .spyOn(chromeLifecycle, "connectToRemoteChromeTarget")
        .mockRejectedValue(new Error("synthetic stop after attach"));
      const recoverSession = vi.fn(async () => ({
        answerText: "recovered",
        answerMarkdown: "recovered",
      }));
      try {
        await resumeBrowserSession(
          {
            chromePort: 9222,
            chromeBrowserWSEndpoint: "ws://127.0.0.1:9222/devtools/browser/no-focus-fixture",
            tabUrl: "https://chatgpt.com/c/saved",
          },
          { noFocus },
          vi.fn<(message: string) => void>(),
          { recoverSession },
        );
        expect(connect).toHaveBeenCalledOnce();
        const options = connect.mock.calls[0]?.[3];
        expect(options?.targetId).toBeUndefined();
        if (noFocus) expect(options).toMatchObject({ background: true });
        else expect(options).not.toHaveProperty("background");
      } finally {
        list.mockRestore();
        connect.mockRestore();
      }
    },
  );

  test.each([false, true])(
    "captures the answer when final identity lookup fails=%s",
    async (identityFails) => {
      const runtime = {
        chromePort: 51559,
        chromeHost: "127.0.0.1",
        chromeTargetId: "target-1",
        tabUrl: "https://chatgpt.com/c/abc",
      };
      const listTargets = vi.fn(
        async () =>
          [
            { targetId: "target-1", type: "page", url: runtime.tabUrl },
            { targetId: "target-2", type: "page", url: "about:blank" },
          ] satisfies FakeTarget[],
      ) as unknown as () => Promise<FakeTarget[]>;
      let identityReads = 0;
      const evaluate = vi.fn(async ({ expression }: { expression: string }) => {
        if (expression === "location.href") {
          if (++identityReads > 1 && identityFails) throw new Error("late CDP disconnect");
          return { result: { value: runtime.tabUrl } };
        }
        if (expression === "1+1") {
          return { result: { value: 2 } };
        }
        return { result: { value: null } };
      });
      const close = vi.fn(async () => {});
      const connect = vi.fn(
        async () =>
          ({
            // biome-ignore lint/style/useNamingConvention: mirrors DevTools protocol domain names
            Runtime: { enable: vi.fn(), evaluate },
            // biome-ignore lint/style/useNamingConvention: mirrors DevTools protocol domain names
            DOM: { enable: vi.fn() },
            close,
          }) satisfies FakeClient,
      ) as unknown as (options?: unknown) => Promise<ChromeClient>;
      const waitForAssistantResponse = vi.fn(async () => ({
        text: "Hello PATH plan",
        html: "",
        meta: { messageId: "m1", turnId: "conversation-turn-1" },
      }));
      const captureAssistantMarkdown = vi.fn(async () => "markdown response");
      const waitForConversationHydration = vi.fn(async () => 2);
      const logger = vi.fn() as BrowserLogger;
      logger.verbose = true;
      const recoverSession = vi.fn(async () => {
        throw new Error("must not discard a captured answer");
      });

      const result = await resumeBrowserSession(runtime, { timeoutMs: 2000 }, logger, {
        listTargets,
        connect,
        waitForAssistantResponse,
        captureAssistantMarkdown,
        waitForConversationHydration,
        recoverSession,
      });

      expect(result.answerMarkdown).toBe("markdown response");
      expect(recoverSession).not.toHaveBeenCalled();
      expect(result.captureTarget?.targetId).toBe(identityFails ? undefined : "target-1");
      expect(connect).toHaveBeenCalledWith(
        expect.objectContaining({ host: "127.0.0.1", port: 51559, target: "target-1" }),
      );
      expect(waitForAssistantResponse).toHaveBeenCalled();
      expect(captureAssistantMarkdown).toHaveBeenCalled();
      expect(waitForConversationHydration).toHaveBeenCalledWith(expect.anything(), 2000, logger, {
        requirePriorTurns: true,
        requirePromptReady: false,
        expectedConversationUrl: runtime.tabUrl,
      });
      expect(waitForConversationHydration.mock.invocationCallOrder[0]).toBeLessThan(
        waitForAssistantResponse.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
      );
      expect(close).toHaveBeenCalledOnce();
    },
  );

  test("uses prompt preview turn index when reattaching to an already-open answer", async () => {
    const runtime = {
      chromePort: 51559,
      chromeHost: "127.0.0.1",
      chromeTargetId: "target-1",
      tabUrl: "https://chatgpt.com/c/abc",
    };
    const listTargets = vi.fn(
      async () =>
        [{ targetId: "target-1", type: "page", url: runtime.tabUrl }] satisfies FakeTarget[],
    ) as unknown as () => Promise<FakeTarget[]>;
    const evaluate = vi.fn(async ({ expression }: { expression: string }) => {
      if (expression === "location.href") {
        return { result: { value: runtime.tabUrl } };
      }
      if (expression === "1+1") {
        return { result: { value: 2 } };
      }
      if (expression.includes("const needle =")) {
        return { result: { value: 3 } };
      }
      return { result: { value: null } };
    });
    const connect = vi.fn(
      async () =>
        ({
          // biome-ignore lint/style/useNamingConvention: mirrors DevTools protocol domain names
          Runtime: { enable: vi.fn(), evaluate },
          // biome-ignore lint/style/useNamingConvention: mirrors DevTools protocol domain names
          DOM: { enable: vi.fn() },
          close: vi.fn(async () => {}),
        }) satisfies FakeClient,
    ) as unknown as (options?: unknown) => Promise<ChromeClient>;
    const waitForAssistantResponse = vi.fn(async () => ({
      text: "live reattach pro 123",
      html: "",
      meta: { messageId: "m1", turnId: "conversation-turn-4" },
    }));
    const captureAssistantMarkdown = vi.fn(async () => "live reattach pro 123");
    const logger = vi.fn() as BrowserLogger;

    await resumeBrowserSession(runtime, { timeoutMs: 2000 }, logger, {
      listTargets,
      connect,
      waitForAssistantResponse,
      captureAssistantMarkdown,
      waitForConversationHydration: vi.fn(async () => 2),
      promptPreview: "live reattach pro 123",
    });

    expect(waitForAssistantResponse).toHaveBeenCalledWith(expect.anything(), 2000, logger, 3);
  });

  test("uses Deep Research completion path when reattaching research sessions", async () => {
    const runtime = {
      chromePort: 51559,
      chromeHost: "127.0.0.1",
      chromeTargetId: "target-1",
      tabUrl: "https://chatgpt.com/c/deep",
    };
    const listTargets = vi.fn(
      async () =>
        [
          { targetId: "target-1", type: "page", url: runtime.tabUrl },
          { targetId: "target-2", type: "page", url: "about:blank" },
        ] satisfies FakeTarget[],
    ) as unknown as () => Promise<FakeTarget[]>;
    const evaluate = vi.fn(async ({ expression }: { expression: string }) => {
      if (expression === "location.href") {
        return { result: { value: runtime.tabUrl } };
      }
      if (expression === "1+1") {
        return { result: { value: 2 } };
      }
      if (expression.includes("querySelectorAll")) {
        return { result: { value: 3 } };
      }
      return { result: { value: null } };
    });
    const connect = vi.fn(
      async () =>
        ({
          // biome-ignore lint/style/useNamingConvention: mirrors DevTools protocol domain names
          Runtime: { enable: vi.fn(), evaluate },
          // biome-ignore lint/style/useNamingConvention: mirrors DevTools protocol domain names
          DOM: { enable: vi.fn() },
          // biome-ignore lint/style/useNamingConvention: mirrors DevTools protocol domain names
          Page: { enable: vi.fn() },
          close: vi.fn(async () => {}),
        }) satisfies FakeClient,
    ) as unknown as (options?: unknown) => Promise<ChromeClient>;
    const waitForAssistantResponse = vi.fn();
    const captureAssistantMarkdown = vi.fn();
    const waitForDeepResearchCompletion = vi.fn(async () => ({
      text: "Deep report body",
      html: "<p>Deep report body</p>",
      meta: { turnId: null, messageId: null },
    }));
    const logger = vi.fn() as BrowserLogger;
    logger.verbose = true;

    const result = await resumeBrowserSession(
      runtime,
      { timeoutMs: 2000, researchMode: "deep" },
      logger,
      {
        listTargets,
        connect,
        waitForAssistantResponse,
        captureAssistantMarkdown,
        waitForDeepResearchCompletion,
        waitForConversationHydration: vi.fn(async () => 2),
      },
    );

    expect(result.answerMarkdown).toBe("Deep report body");
    expect(waitForDeepResearchCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ evaluate: expect.any(Function) }),
      logger,
      2000,
      2,
      expect.any(Object),
      expect.any(Object),
      {
        requireScopedTargetOwner: true,
      },
    );
    expect(waitForAssistantResponse).not.toHaveBeenCalled();
    expect(captureAssistantMarkdown).not.toHaveBeenCalled();
  });

  test("falls back to recovery when chrome port is missing", async () => {
    const runtime = {
      tabUrl: "https://chatgpt.com/c/abc",
    };
    const recoverSession = vi.fn(async () => ({
      answerText: "fallback",
      answerMarkdown: "fallback-md",
    }));
    const logger = vi.fn() as BrowserLogger;

    const result = await resumeBrowserSession(runtime, {}, logger, { recoverSession });

    expect(result.answerMarkdown).toBe("fallback-md");
    expect(recoverSession).toHaveBeenCalled();
  });

  test("tries live reattach from browser websocket metadata before falling back", async () => {
    const runtime = {
      chromeBrowserWSEndpoint: "ws://127.0.0.1:9222/devtools/browser/abc",
      chromeProfileRoot: "/tmp/oracle-attach-running-profile",
      tabUrl: "https://chatgpt.com/c/abc",
      chromeTargetId: "target-2",
    };
    const listTargets = vi.fn(
      async () =>
        [
          { targetId: "target-2", type: "page", url: "https://chatgpt.com/c/abc" },
        ] satisfies FakeTarget[],
    ) as unknown as () => Promise<FakeTarget[]>;
    const evaluate = vi.fn(async ({ expression }: { expression: string }) => {
      if (expression === "location.href") {
        return { result: { value: runtime.tabUrl } };
      }
      if (expression === "1+1") {
        return { result: { value: 2 } };
      }
      return { result: { value: null } };
    });
    const connect = vi.fn(
      async () =>
        ({
          Runtime: { enable: vi.fn(), evaluate },
          DOM: { enable: vi.fn() },
          close: vi.fn(async () => {}),
        }) satisfies FakeClient,
    ) as unknown as (options?: unknown) => Promise<ChromeClient>;
    const waitForAssistantResponse = vi.fn(async () => ({
      text: "attached",
      html: "",
      meta: { messageId: "m1", turnId: "conversation-turn-1" },
    }));
    const captureAssistantMarkdown = vi.fn(async () => "attached-md");
    const logger = vi.fn() as BrowserLogger;

    const result = await resumeBrowserSession(
      runtime,
      { attachRunning: true, timeoutMs: 2_000 },
      logger,
      {
        listTargets,
        connect,
        waitForAssistantResponse,
        captureAssistantMarkdown,
        waitForConversationHydration: vi.fn(async () => 2),
      },
    );

    expect(result.answerMarkdown).toBe("attached-md");
    expect(listTargets).toHaveBeenCalled();
    expect(connect).toHaveBeenCalledWith(
      expect.objectContaining({
        target: "ws://127.0.0.1:9222/devtools/browser/abc",
        local: true,
      }),
    );
  });

  describe("response wait failures on the saved tab", () => {
    async function resumeWithResponseFailure(failure: Error) {
      const runtime = {
        chromePort: 9222,
        chromeTargetId: "saved-tab",
        tabUrl: "https://chatgpt.com/c/saved",
      };
      const close = vi.fn(async () => {});
      const evaluate = vi.fn(async ({ expression }: { expression: string }) => ({
        result: { value: expression === "location.href" ? runtime.tabUrl : 2 },
      }));
      const connect = vi.fn(async () => ({
        Runtime: { enable: vi.fn(), evaluate },
        DOM: { enable: vi.fn() },
        close,
      })) as unknown as (options?: unknown) => Promise<ChromeClient>;
      const waitForAssistantResponse = vi.fn(async () => {
        throw failure;
      });
      const recoverSession = vi.fn(async () => ({
        answerText: "recovered",
        answerMarkdown: "recovered-md",
      }));
      const outcome = await resumeBrowserSession(
        runtime,
        { timeoutMs: 60_000 },
        vi.fn() as BrowserLogger,
        {
          listTargets: vi.fn(async () => [
            { targetId: "saved-tab", type: "page", url: runtime.tabUrl },
          ]),
          connect,
          waitForConversationHydration: vi.fn(async () => 2),
          waitForAssistantResponse,
          recoverSession,
        },
      ).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
      return { outcome, close, recoverSession, waitForAssistantResponse };
    }

    test("propagates a terminal assistant UI error without reopening the browser", async () => {
      const uiError = new BrowserAutomationError(
        "ChatGPT could not generate the submitted assistant turn and offered Retry.",
        {
          stage: "assistant-ui-error",
          code: "chatgpt-ui-warning",
          uiWarning: { type: "temporary_unavailable", source: "assistant-turn" },
        },
      );

      const { outcome, close, recoverSession, waitForAssistantResponse } =
        await resumeWithResponseFailure(uiError);

      expect(outcome).toEqual({ error: uiError });
      expect(waitForAssistantResponse).toHaveBeenCalledOnce();
      expect(recoverSession).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
    });

    test("reopens the session after a page-wide warning that names no failed turn", async () => {
      const bannerError = new BrowserAutomationError(
        "ChatGPT displayed a temporary-unavailable warning while waiting for the assistant: No response from ChatGPT. Check your connection. Retry",
        {
          stage: "assistant-wait",
          code: "chatgpt-ui-warning",
          uiWarning: {
            type: "temporary_unavailable",
            message: "No response from ChatGPT. Check your connection. Retry",
          },
        },
      );

      const { outcome, recoverSession } = await resumeWithResponseFailure(bannerError);

      expect(outcome).toEqual({
        result: { answerText: "recovered", answerMarkdown: "recovered-md" },
      });
      expect(recoverSession).toHaveBeenCalledOnce();
    });

    test("still reopens the session after a challenge warning while waiting", async () => {
      const { outcome, recoverSession } = await resumeWithResponseFailure(
        new BrowserAutomationError("challenge", {
          stage: "assistant-wait",
          code: "chatgpt-ui-warning",
          uiWarning: { type: "auth_or_challenge", message: "Verify you are human" },
        }),
      );

      expect(outcome).toEqual({
        result: { answerText: "recovered", answerMarkdown: "recovered-md" },
      });
      expect(recoverSession).toHaveBeenCalledOnce();
    });

    test("still reopens the session after a recoverable response timeout", async () => {
      const { outcome, close, recoverSession } = await resumeWithResponseFailure(
        new BrowserAutomationError("assistant timed out", { stage: "assistant-timeout" }),
      );

      expect(outcome).toEqual({
        result: { answerText: "recovered", answerMarkdown: "recovered-md" },
      });
      expect(recoverSession).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
    });
  });

  test("closes the attached client before falling back to recovery", async () => {
    const runtime = {
      chromePort: 51559,
      chromeHost: "127.0.0.1",
      chromeTargetId: "target-1",
      tabUrl: "https://chatgpt.com/c/abc",
    };
    const listTargets = vi.fn(async () => {
      return [{ targetId: "target-1", type: "page", url: runtime.tabUrl }] satisfies FakeTarget[];
    }) as unknown as () => Promise<FakeTarget[]>;
    const evaluate = vi.fn(async ({ expression }: { expression: string }) => {
      if (expression === "location.href") {
        return { result: { value: runtime.tabUrl } };
      }
      if (expression === "1+1") {
        return { result: { value: 2 } };
      }
      return { result: { value: null } };
    });
    const close = vi.fn(async () => {});
    const connect = vi.fn(
      async () =>
        ({
          Runtime: { enable: vi.fn(), evaluate },
          DOM: { enable: vi.fn() },
          close,
        }) satisfies FakeClient,
    ) as unknown as (options?: unknown) => Promise<ChromeClient>;
    const waitForAssistantResponse = vi.fn(async () => ({
      text: "must not be captured from an unhydrated shell",
      html: "",
      meta: { messageId: "m1", turnId: "conversation-turn-1" },
    }));
    const waitForConversationHydration = vi.fn(async () => {
      throw new Error("saved conversation did not hydrate");
    });
    const recoverSession = vi.fn(async () => ({
      answerText: "fallback",
      answerMarkdown: "fallback-md",
    }));
    const logger = vi.fn() as BrowserLogger;

    const result = await resumeBrowserSession(runtime, {}, logger, {
      listTargets,
      connect,
      waitForAssistantResponse,
      waitForConversationHydration,
      recoverSession,
    });

    expect(result.answerText).toBe("fallback");
    expect(close).toHaveBeenCalledOnce();
    expect(waitForAssistantResponse).not.toHaveBeenCalled();
    expect(recoverSession).toHaveBeenCalled();
  });
});

describe("reattach helpers", () => {
  const {
    pickTarget,
    extractConversationIdFromUrl,
    buildConversationUrl,
    openConversationFromSidebar,
  } = __test__;
  type EvaluateParams = { expression: string };
  type EvaluateResult<T> = { result: { value: T } };

  test("extracts conversation id from a chat URL", () => {
    expect(extractConversationIdFromUrl("https://chatgpt.com/c/abc-123")).toBe("abc-123");
    expect(
      extractConversationIdFromUrl(
        "https://chatgpt.com/c/WEB:32229414-5afa-4478-890c-9ca80aa82430",
      ),
    ).toBeUndefined();
    expect(extractConversationIdFromUrl("")).toBeUndefined();
  });

  test("builds conversation URL from tabUrl or conversationId", () => {
    expect(
      buildConversationUrl(
        { tabUrl: "https://chatgpt.com/c/live", conversationId: "ignored" },
        "https://chatgpt.com/",
      ),
    ).toBe("https://chatgpt.com/c/live");
    expect(buildConversationUrl({ conversationId: "abc" }, "https://chatgpt.com/")).toBe(
      "https://chatgpt.com/c/abc",
    );
  });

  test("pickTarget prefers a saved conversation over a stale target id", () => {
    const targets = [
      { targetId: "t-1", type: "page", url: "https://chatgpt.com/c/first" },
      { targetId: "t-2", type: "page", url: "https://chatgpt.com/c/second" },
      { targetId: "t-3", type: "page", url: "about:blank" },
    ];
    expect(pickTarget(targets, { chromeTargetId: "t-2" })).toEqual(targets[1]);
    expect(
      pickTarget(targets, {
        chromeTargetId: "t-2",
        tabUrl: "https://chatgpt.com/c/first",
        conversationId: "first",
      }),
    ).toEqual(targets[0]);
    expect(pickTarget(targets, { tabUrl: "https://chatgpt.com/c/first" })).toEqual(targets[0]);
    expect(pickTarget(targets, {})).toEqual(targets[0]);
  });

  test("pickTarget keeps the saved target among duplicate conversation tabs", () => {
    const targets = [
      { targetId: "duplicate", type: "page", url: "https://chatgpt.com/c/same" },
      { targetId: "submitted", type: "page", url: "https://chatgpt.com/c/same" },
    ];

    expect(
      pickTarget(targets, {
        chromeTargetId: "submitted",
        conversationId: "same",
      }),
    ).toEqual(targets[1]);
  });

  test("pickTarget understands CDP list ids", () => {
    const targets = [
      { id: "page-1", type: "page", url: "https://chatgpt.com/c/first" },
      { id: "page-2", type: "page", url: "about:blank" },
    ];

    expect(pickTarget(targets, { chromeTargetId: "page-1" })).toEqual(targets[0]);
  });

  test("openConversationFromSidebar passes conversationId and projects preference", async () => {
    const evaluate = vi.fn<
      (
        params: EvaluateParams,
      ) => Promise<EvaluateResult<{ ok: boolean; href?: string; count: number }>>
    >(async () => ({
      result: { value: { ok: true, href: "https://chatgpt.com/c/abc", count: 3 } },
    }));
    const runtime = { evaluate } as unknown as ChromeClient["Runtime"];

    const ok = await openConversationFromSidebar(runtime, {
      conversationId: "abc",
      preferProjects: true,
    });

    expect(ok).toBe(true);
    const call = evaluate.mock.calls[0]?.[0] as EvaluateParams | undefined;
    expect(call?.expression).toContain('const conversationId = "abc"');
    expect(call?.expression).toContain("const preferProjects = true");
  });

  test("openConversationFromSidebar handles missing conversationId", async () => {
    const evaluate = vi.fn<
      (params: EvaluateParams) => Promise<EvaluateResult<{ ok: boolean; count: number }>>
    >(async () => ({
      result: { value: { ok: false, count: 0 } },
    }));
    const runtime = { evaluate } as unknown as ChromeClient["Runtime"];

    const ok = await openConversationFromSidebar(runtime, { preferProjects: false });

    expect(ok).toBe(false);
    const call = evaluate.mock.calls[0]?.[0] as EvaluateParams | undefined;
    expect(call?.expression).toContain("const conversationId = null");
    expect(call?.expression).toContain("const preferProjects = false");
  });
});

describe("manual-login cookie sync recovery", () => {
  test("invokes cookie sync while reopening an explicitly synchronized manual-login profile", async () => {
    const profileDir = await mkdtemp(path.join(os.tmpdir(), "oracle-reattach-cookie-sync-"));
    try {
      const expected = new Error("stop after cookie sync");
      const kill = vi.fn(async () => {});
      const close = vi.fn(async () => {});
      const launchChrome = vi.fn(async () => ({ port: 9222, kill }));
      const connectToChrome = vi.fn(async () => ({
        // biome-ignore lint/style/useNamingConvention: mirrors DevTools protocol domain names
        Network: {},
        // biome-ignore lint/style/useNamingConvention: mirrors DevTools protocol domain names
        Page: {},
        // biome-ignore lint/style/useNamingConvention: mirrors DevTools protocol domain names
        Runtime: { enable: vi.fn() },
        // biome-ignore lint/style/useNamingConvention: mirrors DevTools protocol domain names
        DOM: { enable: vi.fn() },
        // biome-ignore lint/style/useNamingConvention: mirrors DevTools protocol domain names
        Target: {},
        close,
      }));
      const syncCookies = vi.fn(async () => {
        throw expected;
      });
      const logger = vi.fn() as BrowserLogger;

      await expect(
        resumeBrowserSession(
          { tabUrl: "https://chatgpt.com/c/abc" },
          {
            manualLogin: true,
            manualLoginProfileDir: profileDir,
            cookieSync: true,
            manualLoginCookieSync: true,
          },
          logger,
          {
            launchChrome: launchChrome as never,
            connectToChrome: connectToChrome as never,
            syncCookies: syncCookies as never,
          },
        ),
      ).rejects.toBe(expected);

      expect(syncCookies).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
      expect(kill).toHaveBeenCalledOnce();
    } finally {
      await rm(profileDir, { recursive: true, force: true });
    }
  });
});
