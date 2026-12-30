import { runInNewContext } from "node:vm";
import { FakeDocument, FakeElement as ElementFixture } from "./domFixture.js";
import { describe, expect, test } from "vitest";
import {
  buildAssistantExtractorForTest,
  buildAssistantSnapshotExpressionForTest,
  buildConversationDebugExpressionForTest,
  buildMarkdownFallbackExtractorForTest,
  buildCopyExpressionForTest,
  buildUserTurnAttachmentExpressionForTest,
  isAssistantTurnUiErrorText,
} from "../../src/browser/pageActions.ts";
import {
  CONVERSATION_TURN_CONTAINER_SELECTOR,
  CONVERSATION_TURN_SELECTOR,
  ASSISTANT_ROLE_SELECTOR,
  STOP_BUTTON_SELECTORS,
} from "../../src/browser/constants.ts";

describe("browser automation expressions", () => {
  test("recognizes a connection failure only with a visible Retry control", () => {
    const text = "No response from ChatGPT. Check your connection.";
    expect(isAssistantTurnUiErrorText(text, true)).toBe(true);
    expect(isAssistantTurnUiErrorText(text, false)).toBe(false);
    expect(isAssistantTurnUiErrorText(`The banner says "${text}"`, true)).toBe(false);
    expect(isAssistantTurnUiErrorText("Check your connection before continuing.", true)).toBe(
      false,
    );
  });

  test("classifies only a failed assistant turn with a visible Retry control", () => {
    expect(isAssistantTurnUiErrorText("Something went wrong.", true)).toBe(true);
    expect(isAssistantTurnUiErrorText("Something went wrong.", false)).toBe(false);
    expect(isAssistantTurnUiErrorText("Retry the calculation with another input.", true)).toBe(
      false,
    );
  });

  test.each([true, false])("recognizes terminal thinking failure with Retry=%s", (retry) => {
    expect(isAssistantTurnUiErrorText("Thinking failed", retry)).toBe(true);
    expect(
      isAssistantTurnUiErrorText("Thinking failed.\nIs this conversation helpful so far?", retry),
    ).toBe(true);
    expect(isAssistantTurnUiErrorText("Thinking failed\nRetry", retry)).toBe(true);
    expect(
      isAssistantTurnUiErrorText('The UI says "Thinking failed" when a request fails.', retry),
    ).toBe(false);
    expect(isAssistantTurnUiErrorText("Thinking failed to account for this case.", retry)).toBe(
      false,
    );
  });

  test("classifies the current generation failure wording only beside Retry", () => {
    const observed = "Hmm...something seems to have gone wrong.";
    expect(isAssistantTurnUiErrorText(observed, true)).toBe(true);
    expect(isAssistantTurnUiErrorText("Hmm…something seems to have gone wrong.", true)).toBe(true);
    expect(isAssistantTurnUiErrorText(observed, false)).toBe(false);
    expect(
      isAssistantTurnUiErrorText("The upload seems to have gone wrong; retry it later.", true),
    ).toBe(false);
  });

  describe("assistant extractor on a failed generation", () => {
    const OBSERVED_FAILURE = "Hmm...something seems to have gone wrong.";
    const USER_MESSAGE =
      "attachments-bundle.txt\nDocument\nRead the attached instructions for demo-label and answer its request.";
    const USER_SELECTOR =
      ':is([data-message-author-role="user"], [data-content-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":user"])';

    class FakeElement {
      readonly dataset: Record<string, string> = {};

      constructor(
        private readonly attributes: Record<string, string>,
        readonly innerText = "",
        private readonly parts: {
          assistant?: FakeElement[];
          user?: FakeElement;
          buttons?: FakeElement[];
          childNodes?: FakeElement[];
        } = {},
      ) {}

      get childNodes(): FakeElement[] {
        return this.parts.childNodes ?? [];
      }

      get textContent(): string {
        return this.innerText;
      }

      get innerHTML(): string {
        return this.innerText;
      }

      getAttribute(name: string): string | null {
        return this.attributes[name] ?? null;
      }

      getBoundingClientRect(): { left: number; width: number; height: number } {
        return { left: 0, width: 64, height: 32 };
      }

      matches(selector: string): boolean {
        return selector === USER_SELECTOR && this.attributes["data-message-author-role"] === "user";
      }

      querySelector(selector: string): FakeElement | null {
        if (selector === ASSISTANT_ROLE_SELECTOR) return this.parts.assistant?.[0] ?? null;
        if (selector === USER_SELECTOR) return this.parts.user ?? null;
        return null;
      }

      querySelectorAll(selector: string): FakeElement[] {
        if (selector === ASSISTANT_ROLE_SELECTOR) return this.parts.assistant ?? [];
        if (selector === 'button, [role="button"]') return this.parts.buttons ?? [];
        return [];
      }
    }

    function capture(
      turns: FakeElement[],
      generating = false,
    ): { text?: string; turnIndex?: number; uiError?: string } | null {
      const stopControl = new FakeElement({ "data-testid": "stop-button" }, "Stop");
      const document = {
        querySelectorAll: (selector: string) => {
          if (selector === CONVERSATION_TURN_CONTAINER_SELECTOR) return turns;
          if (selector === STOP_BUTTON_SELECTORS.join(", ")) return generating ? [stopControl] : [];
          return [];
        },
      };
      const window = {
        innerWidth: 1280,
        getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
      };
      return Function(
        "document",
        "HTMLElement",
        "window",
        `${buildAssistantExtractorForTest("capture")}; return capture();`,
      )(document, FakeElement, window) as {
        text?: string;
        turnIndex?: number;
        uiError?: string;
      } | null;
    }

    const retryButton = () => new FakeElement({}, "Retry");
    const earlierExchange = () => [
      new FakeElement({ "data-turn": "user" }, "Earlier question", {
        user: new FakeElement({ "data-message-author-role": "user" }, "Earlier question"),
      }),
      new FakeElement({ "data-turn": "assistant" }, "Earlier answer", {
        assistant: [new FakeElement({ "data-message-author-role": "assistant" }, "Earlier answer")],
      }),
    ];

    // The shape ChatGPT rendered on 9 October 2026: no assistant turn exists. The failure
    // message and Retry sit in the submitted turn, next to the user's own message.
    function submittedTurn(options: {
      userMessage?: string;
      trailing?: string;
      retry?: boolean;
      separator?: string;
    }): FakeElement {
      const separator = options.separator ?? "\n";
      const userMessage = (options.userMessage ?? USER_MESSAGE).split("\n").join(separator);
      const retry = options.retry !== false;
      const user = new FakeElement({ "data-message-author-role": "user" }, userMessage);
      const childNodes = [
        new FakeElement({}, "You said:"),
        user,
        ...(options.trailing === undefined ? [] : [new FakeElement({}, options.trailing)]),
        ...(retry ? [retryButton()] : []),
      ];
      const text = childNodes.map((node) => node.innerText).join(separator);
      return new FakeElement({ "data-turn-key": "turn-submitted" }, text, {
        user,
        buttons: retry ? [retryButton()] : [],
        childNodes,
      });
    }

    describe("rendered in the submitted turn without an assistant turn", () => {
      test("reports the observed failure as a terminal UI error", () => {
        expect(capture([submittedTurn({ trailing: OBSERVED_FAILURE })])).toMatchObject({
          text: "",
          turnIndex: 0,
          uiError: "temporary_unavailable",
        });
      });

      test("reports it when a background tab renders the text without line breaks", () => {
        expect(
          capture([submittedTurn({ trailing: OBSERVED_FAILURE, separator: "" })]),
        ).toMatchObject({ turnIndex: 0, uiError: "temporary_unavailable" });
      });

      test("reports it on the newest turn of a longer conversation", () => {
        expect(
          capture([...earlierExchange(), submittedTurn({ trailing: OBSERVED_FAILURE })]),
        ).toMatchObject({ turnIndex: 2, uiError: "temporary_unavailable" });
      });

      test("keeps waiting while generation controls are still active", () => {
        expect(capture([submittedTurn({ trailing: OBSERVED_FAILURE })], true)).toBeNull();
      });

      test("keeps waiting on a submitted turn that shows no Retry control", () => {
        expect(capture([submittedTurn({ trailing: OBSERVED_FAILURE, retry: false })])).toBeNull();
        expect(capture([submittedTurn({ retry: false })])).toBeNull();
      });

      test("does not read the failure wording out of the user's own prompt", () => {
        const quoting = `Why does the page say "${OBSERVED_FAILURE}" after an upload?`;
        expect(capture([submittedTurn({ userMessage: quoting })])).toBeNull();
      });

      test("reports the failure when the prompt is identical to it", () => {
        const failed = submittedTurn({ userMessage: OBSERVED_FAILURE, trailing: OBSERVED_FAILURE });
        expect(capture([failed])).toMatchObject({ text: "", uiError: "temporary_unavailable" });
        expect(capture([submittedTurn({ userMessage: OBSERVED_FAILURE })])).toBeNull();
      });

      test("ignores a failed earlier exchange once a newer turn exists", () => {
        const snapshot = capture([
          submittedTurn({ trailing: OBSERVED_FAILURE }),
          submittedTurn({ retry: false }),
        ]);
        expect(snapshot).toBeNull();
      });
    });

    describe("rendered as an assistant turn", () => {
      function assistantTurn(text: string, retry = true): FakeElement[] {
        return [
          new FakeElement({ "data-turn": "user" }, "prompt"),
          new FakeElement({ "data-turn": "assistant" }, text, {
            assistant: [new FakeElement({ "data-message-author-role": "assistant" }, text)],
            buttons: retry ? [retryButton()] : [],
          }),
        ];
      }

      test("reports the observed failure wording beside Retry as a terminal UI error", () => {
        expect(capture(assistantTurn(OBSERVED_FAILURE))).toMatchObject({
          text: OBSERVED_FAILURE,
          uiError: "temporary_unavailable",
        });
      });

      test("keeps waiting while generation controls are still active", () => {
        const snapshot = capture(assistantTurn(OBSERVED_FAILURE), true);
        expect(snapshot).toMatchObject({ text: OBSERVED_FAILURE });
        expect(snapshot?.uiError).toBeUndefined();
      });

      test("treats the wording without Retry as ordinary assistant text", () => {
        const snapshot = capture(assistantTurn(OBSERVED_FAILURE, false));
        expect(snapshot).toMatchObject({ text: OBSERVED_FAILURE });
        expect(snapshot?.uiError).toBeUndefined();
      });

      test("keeps a long answer beside an unrelated Retry control as an answer", () => {
        const answer = `${"Reasoned conclusion with supporting detail. ".repeat(40)}Retry the build after the fix.`;
        const snapshot = capture(assistantTurn(answer));
        expect(snapshot).toMatchObject({ text: answer });
        expect(snapshot?.uiError).toBeUndefined();
      });
    });
  });

  test("assistant extractor references constants", () => {
    const expression = buildAssistantExtractorForTest("capture");
    expect(expression).toContain(JSON.stringify(CONVERSATION_TURN_SELECTOR));
    expect(expression).toContain(JSON.stringify(ASSISTANT_ROLE_SELECTOR));
  });

  test("assistant extractor treats image-only ChatGPT turns as responses", () => {
    const expression = buildAssistantExtractorForTest("capture");
    expect(expression).toContain("/backend-api/estuary/content?id=file_");
    expect(expression).toContain("Generated image.");
    expect(expression).toContain("stopped thinking edit");
    expect(expression).toContain("thought for");
  });

  test("assistant extractor indexes top-level turns instead of nested role nodes", () => {
    class FakeElement {
      readonly dataset: Record<string, string> = {};

      constructor(
        private readonly attributes: Record<string, string>,
        readonly innerText = "",
        private readonly children: FakeElement[] = [],
      ) {}

      get textContent(): string {
        return this.innerText;
      }

      get innerHTML(): string {
        return this.innerText;
      }

      getAttribute(name: string): string | null {
        return this.attributes[name] ?? null;
      }

      matches(): boolean {
        return false;
      }

      querySelector(selector: string): FakeElement | null {
        if (selector === ASSISTANT_ROLE_SELECTOR) {
          return (
            this.children.find(
              (child) => child.getAttribute("data-message-author-role") === "assistant",
            ) ?? null
          );
        }
        return null;
      }

      querySelectorAll(): FakeElement[] {
        return [];
      }
    }

    const nestedUser = new FakeElement({ "data-message-author-role": "user" }, "old prompt");
    const nestedAssistant = new FakeElement(
      { "data-message-author-role": "assistant" },
      "old answer",
    );
    const userTurn = new FakeElement({ "data-testid": "conversation-turn-1" }, "old prompt", [
      nestedUser,
    ]);
    const assistantTurn = new FakeElement({ "data-testid": "conversation-turn-2" }, "old answer", [
      nestedAssistant,
    ]);
    const document = {
      querySelectorAll: (selector: string) => {
        if (selector === CONVERSATION_TURN_CONTAINER_SELECTOR) return [userTurn, assistantTurn];
        if (selector === CONVERSATION_TURN_SELECTOR) {
          return [userTurn, nestedUser, assistantTurn, nestedAssistant];
        }
        return [];
      },
    };
    const expression = buildAssistantExtractorForTest("capture");
    const result = Function(
      "document",
      "HTMLElement",
      `${expression}; return capture();`,
    )(document, FakeElement) as { text?: string; turnIndex?: number } | null;

    expect(result).toMatchObject({ text: "old answer", turnIndex: 1 });
  });

  test("conversation debug expression references conversation selector", () => {
    const expression = buildConversationDebugExpressionForTest();
    expect(expression).toContain(JSON.stringify(CONVERSATION_TURN_SELECTOR));
  });

  test("assistant snapshot expression guards against conversation drift", () => {
    const expression = buildAssistantSnapshotExpressionForTest(4, "conv-123");
    expect(expression).toContain('const EXPECTED_CONVERSATION_ID = "conv-123"');
    expect(expression).toContain("currentConversationId !== EXPECTED_CONVERSATION_ID");
    expect(expression).toContain("return null;");
  });

  test("markdown fallback respects user ownership, minimum turn and completion controls", () => {
    const turn = (index: number, role: string, text: string) =>
      new ElementFixture(
        "article",
        { "data-testid": `conversation-turn-${index}`, "data-turn": role },
        [
          new ElementFixture("div", { class: "markdown" }, [], text),
          new ElementFixture("button", { "data-testid": "copy-turn-action-button" }),
        ],
      );
    const main = new ElementFixture("main", {}, [
      turn(0, "assistant", "Old answer"),
      turn(1, "user", "Review the files"),
    ]);
    const document = new FakeDocument([main]);
    const extract = (min: number) =>
      runInNewContext(`${buildMarkdownFallbackExtractorForTest("MIN_TURN_INDEX")}()`, {
        document,
        MIN_TURN_INDEX: min,
      });
    expect(extract(1)).toBeNull();
    main.append(turn(2, "assistant", "Current answer"));
    expect(extract(2)).toMatchObject({
      text: "Current answer",
      turnIndex: 2,
      completionVisible: true,
    });
    expect(extract(3)).toBeNull();
  });

  test("copy expression scopes to assistant turn buttons", () => {
    const expression = buildCopyExpressionForTest({});
    expect(expression).toContain(JSON.stringify(CONVERSATION_TURN_SELECTOR));
    expect(expression).toContain(ASSISTANT_ROLE_SELECTOR);
    expect(expression).toContain("isAssistantTurn");
    expect(expression).toContain("copy-turn-action-button");
  });

  test.each([
    [
      "Follow up on `previous-session` before editing",
      "Follow up on previous-session before editing",
      true,
    ],
    [
      "### Title\nCheck **bold** and [reference](https://example.org).",
      "Title\nCheck bold and reference.",
      true,
    ],
    ["Check **one**", "Check **one**", true],
    [`Read \`${"x".repeat(90)}\` today`, `Read ${"x".repeat(90)} today`, true],
    ["Review _this_ and *that*", "Review this and that", true],
    [
      "Review ![diagram](https://example.org/a.png) against the spec.",
      "Review against the spec.",
      true,
    ],
    ["```ts\nconst value = 1;\n```\nReview it", "const value = 1;\nReview it", true],
    ["Review **this example**\n```md\n# Heading\n```", "Review this example\n# Heading", true],
    ["Keep `**literal**` beside **bold**", "Keep **literal** beside bold", true],
    ["| Key | Value |\n| --- | --- |\n| **Version** | 2 |", "Key\tValue\nVersion\t2", true],
    ["- [ ] Review\n- [x] Build", "Review\nBuild", true],
    ["Compare **R&amp;D** to `&amp;`", "Compare R&D to &amp;", true],
    ["Compare A&#39;s &#x26; B with `&#39;`", "Compare A's & B with &#39;", true],
    [
      `Review [the guide][guide]\n\n${"x".repeat(2200)}\n\n[guide]: https://example.org`,
      `Review the guide\n${"x".repeat(2200)}`,
      true,
    ],
    ["Check **one**", "Check two", false],
    ["Compare file_name to a*b", "Compare filename to ab", false],
    ["expected prompt text", "", false],
  ])(
    "matches attachment prompts against the rendered user turn (case %#)",
    (prompt, rendered, match) => {
      const expression = buildUserTurnAttachmentExpressionForTest({ expectedPromptPrefix: prompt });
      const turn = {
        innerText: rendered,
        getAttribute: () => "user",
        querySelectorAll: () => [],
      };
      const result = runInNewContext(expression, { document: { querySelectorAll: () => [turn] } });
      expect(result.promptMatches).toBe(match);
    },
  );
});
