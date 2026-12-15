import { FakeDocument, FakeElement, FakeInputElement } from "./domFixture.js";
import vm from "node:vm";
import { describe, expect, test, vi } from "vitest";
import {
  __test__ as promptComposer,
  buildAttachmentReadyExpressionForTest,
  buildChatListRateLimitExpressionForTest,
  clearPromptComposer,
  submitPrompt,
  warnIfChatListRateLimited,
} from "../../src/browser/actions/promptComposer.js";
import {
  CONVERSATION_TURN_CONTAINER_SELECTOR,
  CONVERSATION_TURN_SELECTOR,
} from "../../src/browser/constants.js";

const evaluateAttachmentReady = (expectedName: string, visibleName: string): boolean => {
  const document = new FakeDocument([
    new FakeElement("form", { "data-testid": "composer" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      new FakeElement("div", { "data-testid": "file-chip" }, [
        new FakeElement("span", {}, [], visibleName),
        new FakeElement("button", { "aria-label": `Remove file 1: ${visibleName}` }),
      ]),
      new FakeElement("button", { "data-testid": "send-button" }),
    ]),
  ]);
  return Boolean(
    new Function(
      "document",
      "HTMLElement",
      "HTMLInputElement",
      `return ${buildAttachmentReadyExpressionForTest([expectedName])};`,
    )(document, FakeElement, FakeInputElement),
  );
};

describe("promptComposer", () => {
  test("warns without blocking when ChatGPT's conversation list is loading after HTTP 429", async () => {
    const runtime = {
      evaluate: vi.fn().mockResolvedValue({ result: { value: true } }),
    };
    const logger = vi.fn();
    await expect(
      warnIfChatListRateLimited(runtime as never, logger as never),
    ).resolves.toBeUndefined();
    expect(logger).toHaveBeenCalledWith(
      expect.stringContaining("attempting the composer send anyway"),
    );
    const expression = buildChatListRateLimitExpressionForTest();
    const pageState = Function(
      "document",
      "performance",
      "location",
      `return ${expression};`,
    )(
      {
        readyState: "complete",
        querySelector: (selector: string) => (selector === "form" ? {} : null),
        querySelectorAll: () => [{ textContent: "Loading chats" }],
      },
      {
        getEntriesByType: () => [
          { name: "https://chatgpt.com/backend-api/conversations?offset=0", responseStatus: 429 },
          { name: "https://chatgpt.com/backend-api/conversations?offset=20", responseStatus: 429 },
          { name: "https://chatgpt.com/backend-api/conversations?offset=40", responseStatus: 200 },
        ],
      },
      { href: "https://chatgpt.com/" },
    );
    expect(pageState).toBe(true);
    const failedHistoryState = Function(
      "document",
      "performance",
      "location",
      `return ${expression};`,
    )(
      { querySelectorAll: () => [{ textContent: "Unable to load history Retry" }] },
      {
        getEntriesByType: () => [
          { name: "https://chatgpt.com/backend-api/conversations", responseStatus: 429 },
        ],
      },
      { href: "https://chatgpt.com/" },
    );
    expect(failedHistoryState).toBe(true);
    const resumedConversation = Function(
      "document",
      "performance",
      "location",
      `return ${expression};`,
    )(
      { querySelectorAll: () => [{ textContent: "Loading chats" }] },
      {
        getEntriesByType: () => [
          { name: "https://chatgpt.com/backend-api/conversations", responseStatus: 429 },
        ],
      },
      { href: "https://chatgpt.com/c/existing", pathname: "/c/existing" },
    );
    expect(resumedConversation).toBe(false);
    const loadedState = Function(
      "document",
      "performance",
      "location",
      `return ${expression};`,
    )(
      { querySelectorAll: () => [] },
      {
        getEntriesByType: () => [
          { name: "https://chatgpt.com/backend-api/conversations", responseStatus: 429 },
        ],
      },
      { href: "https://chatgpt.com/" },
    );
    expect(loadedState).toBe(false);
  });

  test.each([
    ["mcp.md", "mcp(7).md", true],
    ["mcp.md", "remove file 1: mcp(7).md", true],
    ["mcp.md", "mcp(7).jpg", false],
    ["mcp.md", "xmcp(7).md", false],
  ])("matches ready attachment %s against %s as %s", (expected, visible, matches) => {
    expect(evaluateAttachmentReady(expected, visible)).toBe(matches);
  });

  test("fails composer clearing when stale text remains", async () => {
    const runtime = {
      evaluate: vi.fn().mockResolvedValue({
        result: { value: { cleared: true, remaining: ["old draft"] } },
      }),
    } as unknown as {
      evaluate: (args: { expression: string; returnByValue?: boolean }) => Promise<unknown>;
    };
    const logger = Object.assign(vi.fn(), { verbose: false });

    await expect(clearPromptComposer(runtime as never, logger as never)).rejects.toThrow(
      /Failed to clear prompt composer/,
    );
  });

  describe("dialogs while waiting for the submitted prompt", () => {
    const prompt = "Reply exactly MINI_WRAPPER_OK.";
    const title = "Pro consumes usage faster";
    const button = (label: string) =>
      Object.assign(new FakeElement("button", {}, [], label), { click: vi.fn() });

    function setup() {
      const draft = new FakeElement("div", { class: "ProseMirror" }, [], prompt);
      const document = new FakeDocument([draft]);
      const logger = vi.fn();
      const runtime = {
        evaluate: async ({ expression }: { expression: string }) => ({
          result: {
            value: new vm.Script(expression).runInNewContext({
              document,
              HTMLTextAreaElement: FakeInputElement,
              getComputedStyle: () => ({ visibility: "visible", opacity: "1" }),
            }),
          },
        }),
      };
      const commit = () => {
        draft.remove();
        document.body.append(
          new FakeElement("article", { "data-message-author-role": "user" }, [], prompt),
        );
      };
      const wait = () =>
        promptComposer.verifyPromptCommitted(runtime as never, prompt, 1000, logger, 0);
      return { document, logger, commit, wait };
    }

    test("clicks only Got it once and waits for ChatGPT to send the pending prompt", async ({
      onTestFinished,
    }) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const { document, logger, commit, wait } = setup();
      const pending = wait();
      await vi.advanceTimersByTimeAsync(50);
      const hidden = button("Got it");
      const hiddenDialog = new FakeElement("div", { role: "dialog" }, [hidden], title);
      hiddenDialog.getBoundingClientRect = () => ({ width: 0, height: 0 });
      document.body.append(hiddenDialog);
      const adjust = button("Adjust effort");
      const gotIt = button("Got it");
      const close = button("Close dialog");
      const dialog = new FakeElement(
        "div",
        { role: "dialog" },
        [adjust, gotIt, close],
        `${title}\n${title}\n\nPro thinks more to help with challenging tasks, so you may reach your usage limit sooner.\n\n`,
      );
      document.body.append(dialog);
      await vi.advanceTimersByTimeAsync(200);
      expect(hidden.click).not.toHaveBeenCalled();
      expect(gotIt.click).toHaveBeenCalledTimes(1);
      expect(adjust.click).not.toHaveBeenCalled();
      expect(close.click).not.toHaveBeenCalled();
      expect(logger).toHaveBeenCalledExactlyOnceWith(
        "[nav] dismissed blocking UI (Pro consumes usage faster)",
      );
      dialog.remove();
      commit();
      await vi.advanceTimersByTimeAsync(100);
      await expect(pending).resolves.toBe(1);
    });

    test("reports a throttle without clicking its Got it button", async () => {
      const { document, wait } = setup();
      const gotIt = button("Got it");
      document.body.append(
        new FakeElement(
          "div",
          { role: "alertdialog" },
          [gotIt],
          "Too many requests\nPlease wait a few minutes.\n",
        ),
      );
      await expect(wait()).rejects.toMatchObject({ details: { stage: "chatgpt-throttled" } });
      expect(gotIt.click).not.toHaveBeenCalled();
    });

    test("accepts a normal send without a dialog", async () => {
      const { logger, commit, wait } = setup();
      commit();
      await expect(wait()).resolves.toBe(1);
      expect(logger).not.toHaveBeenCalled();
    });
  });

  test("does not treat historical assistant content as committed without a new turn", async () => {
    vi.useFakeTimers();
    try {
      const runtime = {
        evaluate: vi
          .fn()
          // Baseline read (turn count)
          .mockResolvedValueOnce({ result: { value: 10 } })
          // Polls (repeat)
          .mockResolvedValue({
            result: {
              value: {
                baseline: 10,
                turnsCount: 10,
                userMatched: false,
                prefixMatched: false,
                lastMatched: false,
                hasNewTurn: false,
                stopVisible: true,
                assistantVisible: true,
                composerCleared: true,
                inConversation: false,
              },
            },
          }),
      } as unknown as {
        evaluate: (args: { expression: string; returnByValue?: boolean }) => Promise<unknown>;
      };

      const promise = promptComposer.verifyPromptCommitted(runtime as never, "hello", 150);
      // Attach the rejection handler before timers advance to avoid unhandled-rejection warnings.
      const assertion = expect(promise).rejects.toThrow(/prompt did not appear/i);
      await vi.advanceTimersByTimeAsync(250);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  test("does not count nested broad-selector matches as new turns in a reused conversation", async () => {
    vi.useFakeTimers();
    try {
      const topLevelTurns = [{ innerText: "old user" }, { innerText: "old assistant" }];
      const nestedMatches = [
        topLevelTurns[0],
        { innerText: "old user" },
        topLevelTurns[1],
        { innerText: "old assistant" },
      ];
      const document = {
        querySelector: () => null,
        querySelectorAll: (selector: string) => {
          if (selector === CONVERSATION_TURN_CONTAINER_SELECTOR) return topLevelTurns;
          if (selector === CONVERSATION_TURN_SELECTOR) return nestedMatches;
          return [];
        },
      };
      class FakeTextArea {}
      const runtime = {
        evaluate: vi.fn(async ({ expression }: { expression: string }) => ({
          result: {
            value: Function(
              "document",
              "HTMLTextAreaElement",
              "location",
              `return ${expression};`,
            )(document, FakeTextArea, { href: "https://chatgpt.com/c/reused" }),
          },
        })),
      } as unknown as {
        evaluate: (args: { expression: string; returnByValue?: boolean }) => Promise<unknown>;
      };

      const promise = promptComposer.verifyPromptCommitted(
        runtime as never,
        "new prompt",
        150,
        undefined,
        2,
      );
      const assertion = expect(promise).rejects.toThrow(/prompt did not appear/i);
      await vi.advanceTimersByTimeAsync(250);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([5, 50_001])(
    "commit timeout at %i chars stays ambiguous, never too-large",
    async (length) => {
      vi.useFakeTimers();
      try {
        const probe = {
          baseline: 10,
          turnsCount: 10,
          userMatched: false,
          prefixMatched: false,
          lastMatched: false,
          hasNewTurn: false,
          stopVisible: false,
          assistantVisible: false,
          composerCleared: true,
          inConversation: false,
          editorValue: "",
          lastTurn: "previous turn text",
        };
        const runtime = {
          evaluate: vi
            .fn()
            // Baseline read (turn count)
            .mockResolvedValueOnce({ result: { value: 10 } })
            // Polls + final diagnostic probe
            .mockResolvedValue({ result: { value: probe } }),
        } as unknown as {
          evaluate: (args: { expression: string; returnByValue?: boolean }) => Promise<unknown>;
        };

        const promise = promptComposer.verifyPromptCommitted(
          runtime as never,
          "x".repeat(length),
          150,
        );
        const assertion = promise.then(
          () => {
            throw new Error("expected verifyPromptCommitted to reject");
          },
          (error: unknown) => error,
        );
        await vi.advanceTimersByTimeAsync(250);
        const error = (await assertion) as {
          name?: string;
          details?: Record<string, unknown>;
          message?: string;
        };
        expect(error.message).toMatch(/prompt did not appear/i);
        expect(error.name).toBe("BrowserAutomationError");
        expect(error.details).toMatchObject({
          stage: "submit-prompt",
          code: "prompt-commit-timeout",
          commitProbe: expect.objectContaining({
            hasNewTurn: false,
            composerCleared: true,
            turnsCount: 10,
            lastTurnLength: "previous turn text".length,
          }),
        });
        // Free text must not leak into the structured details.
        const commitProbe = error.details?.commitProbe as Record<string, unknown>;
        expect(commitProbe).not.toHaveProperty("lastTurn");
        expect(commitProbe).not.toHaveProperty("editorValue");
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test("allows prompt match even if baseline turn count cannot be read", async () => {
    const runtime = {
      evaluate: vi
        .fn()
        // Baseline read fails
        .mockRejectedValueOnce(new Error("turn read failed"))
        // First poll shows prompt match (baseline unknown)
        .mockResolvedValueOnce({
          result: {
            value: {
              baseline: -1,
              turnsCount: 1,
              userMatched: true,
              prefixMatched: false,
              lastMatched: true,
              hasNewTurn: false,
              stopVisible: false,
              assistantVisible: false,
              composerCleared: false,
              inConversation: true,
            },
          },
        }),
    } as unknown as {
      evaluate: (args: { expression: string; returnByValue?: boolean }) => Promise<unknown>;
    };

    await expect(
      promptComposer.verifyPromptCommitted(runtime as never, "hello", 150),
    ).resolves.toBe(1);
  });

  test("attachment sends time out instead of allowing Enter fallback", async () => {
    vi.useFakeTimers();
    try {
      const runtime = {
        evaluate: vi.fn(async ({ expression }: { expression: string }) => {
          if (expression.includes("dispatchClickSequence")) {
            return { result: { value: { status: "disabled" } } };
          }
          return { result: { value: true } };
        }),
      } as unknown as {
        evaluate: (args: { expression: string; returnByValue?: boolean }) => Promise<unknown>;
      };

      const promise = promptComposer.attemptSendButton(
        runtime as never,
        (() => undefined) as never,
        undefined,
        ["oracle-attach-verify.txt"],
        undefined,
        undefined,
        "https://chatgpt.com/",
      );
      const assertion = expect(promise).rejects.toThrow(/after 45s/i);
      await vi.advanceTimersByTimeAsync(46_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  describe("send-click activation", () => {
    // Page.bringToFront makes Chrome the frontmost macOS app; --browser-no-focus skips it
    // and relies on focus emulation, which still delivers the trusted click.
    const send = async (activateBeforeTrustedInput?: boolean) => {
      const events: string[] = [];
      const prompt = "Reply with the word ok.";
      const runtime = {
        evaluate: vi.fn(async ({ expression }: { expression: string }) => {
          if (expression.includes("status: 'settling'")) {
            return { result: { value: { status: "point", x: 30, y: 40 } } };
          }
          if (expression.includes("editorText")) {
            return {
              result: { value: { editorText: prompt, fallbackValue: "", activeValue: "" } },
            };
          }
          return { result: { value: { focused: true, ready: true, composer: true } } };
        }),
      };
      const input = {
        insertText: vi.fn(),
        dispatchKeyEvent: vi.fn(),
        dispatchMouseEvent: vi.fn(async ({ type }: { type: string }) => events.push(type)),
      };
      const page = { bringToFront: vi.fn(async () => events.push("bringToFront")) };
      vi.useFakeTimers();
      try {
        const outcome = submitPrompt(
          {
            runtime: runtime as never,
            input: input as never,
            page: page as never,
            activateBeforeTrustedInput,
            onPromptSubmitted: () => {
              throw new Error("stop-after-send");
            },
          },
          prompt,
          Object.assign(vi.fn(), { verbose: false }) as never,
        );
        const settled = expect(outcome).rejects.toThrow("stop-after-send");
        await vi.advanceTimersByTimeAsync(5_000);
        await settled;
      } finally {
        vi.useRealTimers();
      }
      return events;
    };

    test("brings the target to the front before the trusted click by default", async () => {
      expect(await send()).toEqual(["bringToFront", "mouseMoved", "mousePressed", "mouseReleased"]);
    });

    test("clicks without activating Chrome when activation is disabled", async () => {
      expect(await send(false)).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
    });
  });

  describe("prompt delivery into a contenteditable composer", () => {
    // ChatGPT's newer ProseMirror composer treats a typed newline as Enter: a multi-line prompt was
    // submitted after its first line and the rest silently dropped (#517). Multi-line text is pasted.
    const run = async (prompt: string) => {
      const calls: string[] = [];
      const runtime = {
        evaluate: vi.fn(async ({ expression }: { expression: string }) => {
          if (expression.includes("ClipboardEvent('paste'")) {
            calls.push("paste");
            return {
              result: {
                value: { used: true, complete: true, length: prompt.replace(/\s+/g, "").length },
              },
            };
          }
          if (expression.includes("editorText")) throw new Error("stop-after-insert");
          return { result: { value: { focused: true, ready: true, composer: true } } };
        }),
      };
      const input = {
        insertText: vi.fn(async () => calls.push("insertText")),
        dispatchKeyEvent: vi.fn(),
      };
      await expect(
        submitPrompt(
          { runtime: runtime as never, input: input as never },
          prompt,
          Object.assign(vi.fn(), { verbose: false }) as never,
        ),
      ).rejects.toThrow("stop-after-insert");
      return calls;
    };

    test("pastes a multi-line prompt instead of typing it", async () => {
      expect(await run("line one\n\nline two\n```\ncode\n```")).toEqual(["paste"]);
    });

    test("still types a single-line prompt", async () => {
      expect(await run("Reply with exactly one word: pong")).toEqual(["insertText"]);
    });
  });

  describe("chunked paste completeness", () => {
    const attempt = async (pasteValue: Record<string, unknown>) => {
      const runtime = {
        evaluate: vi.fn(async ({ expression }: { expression: string }) => {
          if (expression.includes("ClipboardEvent('paste'"))
            return { result: { value: pasteValue } };
          if (expression.includes("editorText")) throw new Error("stop-after-insert");
          return { result: { value: { focused: true, ready: true, composer: true } } };
        }),
      };
      const input = { insertText: vi.fn(), dispatchKeyEvent: vi.fn() };
      const outcome = submitPrompt(
        { runtime: runtime as never, input: input as never },
        "first line\n" + "x".repeat(30_000),
        Object.assign(vi.fn(), { verbose: false }) as never,
      );
      return { outcome, input };
    };

    test("stops (never types) when ChatGPT turns the paste into a file", async () => {
      const { outcome, input } = await attempt({
        used: true,
        length: 1,
        expected: 30_010,
        convertedToFile: true,
      });
      await expect(outcome).rejects.toMatchObject({ details: { code: "prompt-paste-incomplete" } });
      expect(input.insertText).not.toHaveBeenCalled();
    });

    test("stops when the pasted prompt landed incomplete", async () => {
      const { outcome } = await attempt({
        used: true,
        length: 12_000,
        expected: 30_010,
        convertedToFile: false,
      });
      await expect(outcome).rejects.toMatchObject({ details: { code: "prompt-paste-incomplete" } });
    });

    test.each(["line one\n\nline two", "  line one\nline two", "\nline one\nline two"])(
      "checks the pasted text after a Deep research app mention chip: %j",
      async (prompt) => {
        let pasteExpression = "";
        const runtime = {
          evaluate: vi.fn(async ({ expression }: { expression: string }) => {
            if (expression.includes("ClipboardEvent('paste'")) {
              pasteExpression = expression;
              throw new Error("captured");
            }
            return { result: { value: { focused: true, ready: true, composer: true } } };
          }),
        };
        await expect(
          submitPrompt(
            { runtime: runtime as never, input: { insertText: vi.fn() } as never },
            prompt,
            Object.assign(vi.fn(), { verbose: false }) as never,
          ),
        ).rejects.toThrow("captured");

        type Node = {
          nodeType: number;
          nodeName: string;
          nodeValue?: string;
          childNodes?: Node[];
          classList?: { contains: () => boolean };
          hasAttribute?: (name: string) => boolean;
        };
        const text = (value: string): Node => ({
          nodeType: 3,
          nodeName: "#text",
          nodeValue: value,
        });
        const element = (nodeName: string, childNodes: Node[], attrs: string[] = []): Node => ({
          nodeType: 1,
          nodeName,
          childNodes,
          classList: { contains: () => false },
          hasAttribute: (name: string) => attrs.includes(name),
        });
        const chip = element("SPAN", [text("Deep research")], ["app-mention-name"]);
        const lines: Node[] = [element("P", [chip, text(" ")])];
        const editor = {
          ...element("DIV", lines),
          isContentEditable: true,
          getBoundingClientRect: () => ({ width: 600, height: 40 }),
          focus() {},
          querySelector: (selector: string) => (selector === "[app-mention-name]" ? chip : null),
          // ProseMirror puts each pasted line in its own paragraph after the chip.
          dispatchEvent(event: { clipboardData: Map<string, string> }) {
            for (const line of String(event.clipboardData.get("text/plain")).split("\n")) {
              lines.push(element("P", line ? [text(line)] : []));
            }
            return true;
          },
        };
        class FakeDataTransfer extends Map<string, string> {
          setData(type: string, value: string) {
            this.set(type, value);
          }
        }
        const result = new vm.Script(pasteExpression).runInNewContext({
          document: {
            querySelector: () => editor,
            querySelectorAll: () => [],
            createElement: () => ({ style: {}, textContent: "", outerHTML: "<p></p>" }),
          },
          HTMLTextAreaElement: class {},
          DataTransfer: FakeDataTransfer,
          ClipboardEvent: class {
            readonly clipboardData: FakeDataTransfer;
            constructor(_type: string, init: { clipboardData: FakeDataTransfer }) {
              this.clipboardData = init.clipboardData;
            }
          },
        }) as { complete?: boolean };

        expect(result.complete).toBe(true);
      },
    );

    test("continues when the whole prompt landed", async () => {
      const { outcome, input } = await attempt({
        used: true,
        length: 30_010,
        complete: true,
        expected: 30_010,
        convertedToFile: false,
      });
      await expect(outcome).rejects.toThrow("stop-after-insert");
      expect(input.insertText).not.toHaveBeenCalled();
    });
  });

  test("only attachment sends get the longer send-button deadline", () => {
    expect(promptComposer.sendButtonTimeoutMs()).toBe(20_000);
    expect(promptComposer.sendButtonTimeoutMs([])).toBe(20_000);
    expect(promptComposer.sendButtonTimeoutMs(["oracle-attach-verify.txt"])).toBe(45_000);
    expect(promptComposer.sendButtonTimeoutMs(["oracle-attach-verify.txt"], 120_000)).toBe(120_000);
  });

  test("fails before staging an attachment prompt when the pre-upload page identity is missing", async () => {
    const runtime = { evaluate: vi.fn() };
    const input = { insertText: vi.fn(), dispatchKeyEvent: vi.fn() };

    await expect(
      submitPrompt(
        {
          runtime: runtime as never,
          input: input as never,
          attachmentNames: ["signed-in-image.png"],
        },
        "do not stage this prompt",
        Object.assign(vi.fn(), { verbose: false }) as never,
      ),
    ).rejects.toMatchObject({
      name: "BrowserAutomationError",
      details: expect.objectContaining({
        code: "attachment-navigation-identity-unavailable",
        stage: "submit-prompt",
      }),
    });
    expect(runtime.evaluate).not.toHaveBeenCalled();
    expect(input.insertText).not.toHaveBeenCalled();
    expect(input.dispatchKeyEvent).not.toHaveBeenCalled();
  });

  test("dismisses the attachment menu before keyboard-activating the exact send button", async () => {
    vi.useFakeTimers();
    try {
      const events: string[] = [];
      const runtime = {
        evaluate: vi.fn(async ({ expression }: { expression: string }) => {
          if (expression.includes("const summary =")) {
            return { result: { value: { sawKeyDown: true, blocked: null } } };
          }
          if (expression.includes("const navigation =")) {
            events.push("navigationGuard");
            return {
              result: {
                value: {
                  currentUrl: "https://chatgpt.com/",
                  workSelected: false,
                  focused: true,
                  attachmentsReady: true,
                },
              },
            };
          }
          if (expression.includes("const uploadEvidence")) {
            return { result: { value: true } };
          }
          if (
            expression.includes("composer-plus-btn") &&
            expression.includes("button.focus({ preventScroll: true })")
          ) {
            return { result: { value: { status: "open", focused: true } } };
          }
          if (expression.includes("return !selectors.some")) {
            return { result: { value: true } };
          }
          if (expression.includes("send-button") && expression.includes("const findButton =")) {
            events.push("focusSendButton");
            return { result: { value: { status: "focused" } } };
          }
          if (expression.includes("currentUrl: location.href")) {
            events.push("navigationGuard");
            return {
              result: {
                value: { currentUrl: "https://chatgpt.com/", workSelected: false },
              },
            };
          }
          if (expression.includes("dispatchClickSequence")) {
            events.push("measurePoint");
            return { result: { value: { status: "point", x: 30, y: 40 } } };
          }
          throw new Error(`unexpected expression: ${expression.slice(0, 80)}`);
        }),
      };
      const input = {
        dispatchKeyEvent: vi.fn(async ({ type, key }: { type: string; key: string }) => {
          events.push(`${type}:${key}`);
        }),
        dispatchMouseEvent: vi.fn(async ({ type }: { type: string }) => {
          events.push(type);
        }),
      };
      const page = {
        bringToFront: vi.fn(async () => {
          events.push("bringToFront");
        }),
      };
      const logger = Object.assign(vi.fn(), { verbose: false });

      const result = promptComposer.attemptSendButton(
        runtime as never,
        input as never,
        logger as never,
        ["signed-in-image.png"],
        5_000,
        page as never,
        "https://chatgpt.com/",
      );
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(result).resolves.toBe(true);
      expect(events).toEqual([
        "bringToFront",
        "keyDown:Escape",
        "keyUp:Escape",
        "focusSendButton",
        "navigationGuard",
        "keyDown:Enter",
        "keyUp:Enter",
      ]);
      expect(logger).toHaveBeenCalledWith("Closed attachment menu before send");
      expect(logger).toHaveBeenCalledWith("Activated exact attachment send button via keyboard");
      expect(input.dispatchMouseEvent).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test("rejects delayed Work navigation at the final attachment dispatch boundary", async () => {
    vi.useFakeTimers();
    try {
      const runtime = {
        evaluate: vi.fn(async ({ expression }: { expression: string }) => {
          if (expression.includes("const navigation =")) {
            return {
              result: {
                value: {
                  currentUrl: "https://chatgpt.com/c/WEB:delayed-work",
                  workSelected: false,
                  focused: true,
                  attachmentsReady: true,
                },
              },
            };
          }
          if (expression.includes("const uploadEvidence")) {
            return { result: { value: true } };
          }
          if (expression.includes("composer-plus-btn")) {
            return { result: { value: { status: "closed" } } };
          }
          if (expression.includes("send-button") && expression.includes("const findButton =")) {
            return { result: { value: { status: "focused" } } };
          }
          if (expression.includes("currentUrl: location.href")) {
            return {
              result: {
                value: {
                  currentUrl: "https://chatgpt.com/c/WEB:delayed-work",
                  workSelected: false,
                },
              },
            };
          }
          if (expression.includes("dispatchClickSequence")) {
            throw new Error("attachment flow must not reach coordinate fallback");
          }
          throw new Error(`unexpected expression: ${expression.slice(0, 80)}`);
        }),
      };
      const input = {
        dispatchKeyEvent: vi.fn(),
        dispatchMouseEvent: vi.fn(),
      };

      const result = promptComposer.attemptSendButton(
        runtime as never,
        input as never,
        undefined,
        ["signed-in-image.png"],
        1_000,
        undefined,
        "https://chatgpt.com/",
      );
      const assertion = expect(result).rejects.toMatchObject({
        name: "BrowserAutomationError",
        details: expect.objectContaining({
          code: "attachment-control-unexpected-navigation",
          stage: "upload-attachment",
        }),
      });
      await vi.advanceTimersByTimeAsync(500);

      await assertion;
      expect(input.dispatchKeyEvent).not.toHaveBeenCalled();
      expect(input.dispatchMouseEvent).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test("rejects a delayed switch between non-conversation landing contexts", async () => {
    vi.useFakeTimers();
    try {
      const runtime = {
        evaluate: vi.fn(async ({ expression }: { expression: string }) => {
          if (expression.includes("const navigation =")) {
            return {
              result: {
                value: {
                  currentUrl: "https://chatgpt.com/g/g-project-b/project",
                  workSelected: false,
                  focused: true,
                  attachmentsReady: true,
                },
              },
            };
          }
          if (expression.includes("const uploadEvidence")) {
            return { result: { value: true } };
          }
          if (expression.includes("composer-plus-btn")) {
            return { result: { value: { status: "closed" } } };
          }
          if (expression.includes("send-button") && expression.includes("const findButton =")) {
            return { result: { value: { status: "focused" } } };
          }
          if (expression.includes("currentUrl: location.href")) {
            return {
              result: {
                value: {
                  currentUrl: "https://chatgpt.com/g/g-project-b/project",
                  workSelected: false,
                },
              },
            };
          }
          if (expression.includes("dispatchClickSequence")) {
            throw new Error("attachment flow must not reach coordinate fallback");
          }
          throw new Error(`unexpected expression: ${expression.slice(0, 80)}`);
        }),
      };
      const input = {
        dispatchKeyEvent: vi.fn(),
        dispatchMouseEvent: vi.fn(),
      };

      const result = promptComposer.attemptSendButton(
        runtime as never,
        input as never,
        undefined,
        ["signed-in-image.png"],
        1_000,
        undefined,
        "https://chatgpt.com/g/g-project-a/project",
      );
      const assertion = expect(result).rejects.toMatchObject({
        name: "BrowserAutomationError",
        details: expect.objectContaining({
          code: "attachment-control-unexpected-navigation",
          stage: "upload-attachment",
          startUrl: "https://chatgpt.com/g/g-project-a/project",
          currentUrl: "https://chatgpt.com/g/g-project-b/project",
        }),
      });
      await vi.advanceTimersByTimeAsync(500);

      await assertion;
      expect(input.dispatchKeyEvent).not.toHaveBeenCalled();
      expect(input.dispatchMouseEvent).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test("never falls back to broad selectors or coordinates when the exact attachment send button is absent", async () => {
    vi.useFakeTimers();
    try {
      const runtime = {
        evaluate: vi.fn(async ({ expression }: { expression: string }) => {
          if (expression.includes("const uploadEvidence")) {
            return { result: { value: true } };
          }
          if (expression.includes("composer-plus-btn")) {
            return { result: { value: { status: "closed" } } };
          }
          if (expression.includes("send-button") && expression.includes("const findButton =")) {
            return { result: { value: { status: "absent" } } };
          }
          if (expression.includes("dispatchClickSequence")) {
            throw new Error("attachment flow must not reach coordinate fallback");
          }
          throw new Error(`unexpected expression: ${expression.slice(0, 80)}`);
        }),
      };
      const input = {
        dispatchKeyEvent: vi.fn(),
        dispatchMouseEvent: vi.fn(),
      };

      const result = promptComposer.attemptSendButton(
        runtime as never,
        input as never,
        undefined,
        ["signed-in-image.png"],
        500,
        undefined,
        "https://chatgpt.com/",
      );
      const assertion = expect(result).rejects.toMatchObject({
        name: "BrowserAutomationError",
        details: expect.objectContaining({
          code: "attachment-send-not-ready",
          stage: "submit-prompt",
        }),
      });
      await vi.runAllTimersAsync();

      await assertion;
      expect(input.dispatchKeyEvent).not.toHaveBeenCalled();
      expect(input.dispatchMouseEvent).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test("fails closed when an open attachment menu cannot receive trusted keys", async () => {
    const runtime = {
      evaluate: vi.fn().mockResolvedValue({
        result: { value: { status: "open", focused: true } },
      }),
    };

    await expect(
      promptComposer.dismissOpenComposerPlusMenu(runtime as never, {} as never),
    ).rejects.toMatchObject({
      name: "BrowserAutomationError",
      details: expect.objectContaining({
        code: "attachment-menu-dismiss-unavailable",
        stage: "submit-prompt",
      }),
    });
  });

  test("sends despite a rate-limited sidebar and marks prompt submitted", async () => {
    const onPromptSubmitted = vi.fn();
    const runtime = {
      evaluate: vi.fn(async ({ expression }: { expression: string }) => {
        if (expression.includes("document.readyState")) {
          return { result: { value: { ready: true, composer: true, fileInput: false } } };
        }
        if (expression.includes("focused: true")) {
          return { result: { value: { focused: true } } };
        }
        if (expression.includes("editorText")) {
          return {
            result: { value: { editorText: "hello", fallbackValue: "", activeValue: "hello" } },
          };
        }
        if (expression.includes("chatListUnavailable")) {
          return { result: { value: true } };
        }
        if (expression.includes("button.scrollIntoView")) {
          return { result: { value: { status: "clicked" } } };
        }
        return {
          result: {
            value: {
              baseline: 0,
              turnsCount: 1,
              userMatched: true,
              prefixMatched: false,
              lastMatched: true,
              hasNewTurn: true,
              stopVisible: true,
              assistantVisible: false,
              composerCleared: true,
              inConversation: true,
            },
          },
        };
      }),
    };
    const input = { insertText: vi.fn(), dispatchKeyEvent: vi.fn() };
    const logger = Object.assign(vi.fn(), { verbose: false });

    await submitPrompt(
      {
        runtime: runtime as never,
        input: input as never,
        baselineTurns: 0,
        onPromptSubmitted,
      },
      "hello",
      logger as never,
    );

    expect(onPromptSubmitted).toHaveBeenCalledTimes(1);
    expect(input.dispatchKeyEvent).not.toHaveBeenCalled();
    expect(logger).toHaveBeenCalledWith(
      expect.stringContaining("attempting the composer send anyway"),
    );
  });

  test("does not send Enter while a trusted click commits after the old fallback deadline", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);
      let clickedAt: number | null = null;
      const runtime = {
        evaluate: vi.fn(async ({ expression }: { expression: string }) => {
          if (expression.includes("document.readyState")) {
            return { result: { value: { ready: true, composer: true, fileInput: false } } };
          }
          if (expression.includes("focused: true")) {
            return { result: { value: { focused: true } } };
          }
          if (expression.includes("editorText")) {
            return {
              result: { value: { editorText: "hello", fallbackValue: "", activeValue: "hello" } },
            };
          }
          if (expression.includes("button.scrollIntoView")) {
            return { result: { value: { status: "point", x: 10, y: 20 } } };
          }
          if (expression.includes("oracle-post-click-composer-probe")) {
            const elapsed = clickedAt === null ? 0 : Date.now() - clickedAt;
            return { result: { value: elapsed < 2_500 } };
          }
          const committed = clickedAt !== null && Date.now() - clickedAt >= 2_500;
          return {
            result: {
              value: {
                baseline: 0,
                turnsCount: committed ? 1 : 0,
                userMatched: committed,
                prefixMatched: false,
                lastMatched: committed,
                hasNewTurn: committed,
                stopVisible: committed,
                assistantVisible: false,
                composerCleared: committed,
                inConversation: true,
              },
            },
          };
        }),
      };
      const input = {
        insertText: vi.fn(),
        dispatchKeyEvent: vi.fn(),
        dispatchMouseEvent: vi.fn(async ({ type }: { type: string }) => {
          if (type === "mouseReleased") clickedAt = Date.now();
        }),
      };
      const logger = Object.assign(vi.fn(), { verbose: false });

      const result = submitPrompt(
        {
          runtime: runtime as never,
          input: input as never,
          baselineTurns: 0,
        },
        "hello",
        logger as never,
      );
      await vi.advanceTimersByTimeAsync(3_500);

      await expect(result).resolves.toBe(1);
      expect(input.dispatchKeyEvent).not.toHaveBeenCalled();
      expect(input.dispatchMouseEvent).toHaveBeenCalledTimes(3);
      expect(input.dispatchMouseEvent).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ type: "mousePressed", button: "left" }),
      );
      expect(input.dispatchMouseEvent).toHaveBeenNthCalledWith(
        3,
        expect.objectContaining({ type: "mouseReleased", button: "left" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test("uses one Enter key sequence only when no send-button click was issued", async () => {
    vi.useFakeTimers();
    try {
      const runtime = {
        evaluate: vi.fn(async ({ expression }: { expression: string }) => {
          if (expression.includes("document.readyState")) {
            return { result: { value: { ready: true, composer: true, fileInput: false } } };
          }
          if (expression.includes("focused: true")) {
            return { result: { value: { focused: true } } };
          }
          if (expression.includes("editorText")) {
            return {
              result: { value: { editorText: "hello", fallbackValue: "", activeValue: "hello" } },
            };
          }
          if (expression.includes("button.scrollIntoView")) {
            return { result: { value: { status: "missing" } } };
          }
          return {
            result: {
              value: {
                baseline: 0,
                turnsCount: 1,
                userMatched: true,
                prefixMatched: false,
                lastMatched: true,
                hasNewTurn: true,
                stopVisible: true,
                assistantVisible: false,
                composerCleared: true,
                inConversation: true,
              },
            },
          };
        }),
      };
      const input = {
        insertText: vi.fn(),
        dispatchKeyEvent: vi.fn(),
        dispatchMouseEvent: vi.fn(),
      };
      const logger = Object.assign(vi.fn(), { verbose: false });

      const result = submitPrompt(
        {
          runtime: runtime as never,
          input: input as never,
          baselineTurns: 0,
        },
        "hello",
        logger as never,
      );
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(result).resolves.toBe(1);
      expect(input.dispatchKeyEvent).toHaveBeenCalledTimes(2);
      expect(input.dispatchKeyEvent).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ type: "keyDown", key: "Enter" }),
      );
      expect(input.dispatchKeyEvent).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ type: "keyUp", key: "Enter" }),
      );
      expect(input.dispatchMouseEvent).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test("waits for a delayed trusted click without issuing a second send", async () => {
    vi.useFakeTimers();
    try {
      const evaluate = vi.fn().mockResolvedValue({
        result: { value: { status: "point", x: 10, y: 20 } },
      });
      const input = {
        dispatchMouseEvent: vi.fn(async ({ type }: { type: string }) => {
          if (type === "mouseReleased") {
            await new Promise((resolve) => setTimeout(resolve, 1_000));
          }
        }),
      };

      const result = promptComposer.attemptSendButton(
        { evaluate } as never,
        input as never,
        undefined,
        undefined,
      );
      await vi.advanceTimersByTimeAsync(1_250);

      await expect(result).resolves.toBe(true);
      expect(evaluate).toHaveBeenCalledTimes(2);
      expect(input.dispatchMouseEvent).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  test("activates the target before measuring fresh trusted-click coordinates", async () => {
    vi.useFakeTimers();
    try {
      const events: string[] = [];
      let activated = false;
      const runtime = {
        evaluate: vi.fn(async () => {
          events.push("measurePoint");
          return {
            result: {
              value: activated
                ? { status: "point", x: 30, y: 40 }
                : { status: "point", x: 10, y: 20 },
            },
          };
        }),
      };
      const input = {
        dispatchMouseEvent: vi.fn(async ({ type }: { type: string }) => {
          events.push(type);
        }),
      };
      const page = {
        bringToFront: vi.fn(async () => {
          activated = true;
          events.push("bringToFront");
        }),
      };

      const result = promptComposer.attemptSendButton(
        runtime as never,
        input as never,
        undefined,
        undefined,
        undefined,
        page as never,
      );
      await vi.advanceTimersByTimeAsync(350);

      await expect(result).resolves.toBe(true);
      expect(events).toEqual([
        "bringToFront",
        "measurePoint",
        "measurePoint",
        "mouseMoved",
        "mousePressed",
        "mouseReleased",
      ]);
      expect(page.bringToFront).toHaveBeenCalledTimes(1);
      expect(input.dispatchMouseEvent).toHaveBeenNthCalledWith(1, {
        type: "mouseMoved",
        x: 30,
        y: 40,
      });
      expect(input.dispatchMouseEvent).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  test("waits through scrolling and a layout snap before issuing its only click", async () => {
    vi.useFakeTimers();
    try {
      const runtime = {
        evaluate: vi
          .fn()
          .mockResolvedValueOnce({ result: { value: { status: "settling" } } })
          .mockResolvedValueOnce({ result: { value: { status: "point", x: 10, y: 20 } } })
          .mockResolvedValue({ result: { value: { status: "point", x: 30, y: 40 } } }),
      };
      const input = { dispatchMouseEvent: vi.fn() };
      const result = promptComposer.attemptSendButton(runtime as never, input as never);
      await vi.advanceTimersByTimeAsync(500);
      await expect(result).resolves.toBe(true);
      expect(input.dispatchMouseEvent).toHaveBeenCalledTimes(3);
      expect(input.dispatchMouseEvent).toHaveBeenNthCalledWith(2, {
        type: "mousePressed",
        x: 30,
        y: 40,
        button: "left",
        clickCount: 1,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
