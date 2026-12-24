import { createContext, Script } from "node:vm";
import { describe, expect, test, vi } from "vitest";
import {
  advanceCompletionAnnouncementGate,
  buildActiveThinkingStatusPredicateJsForTest,
  buildAnswerNowPlaceholderPredicateJs,
  buildAssistantSnapshotExpressionForTest,
  buildCompletionVisibilityExpressionForTest,
  buildCopyExpressionForTest,
  buildMarkdownFallbackExtractorForTest,
  buildResponseObserverExpressionForTest,
  buildStopButtonVisibilityExpressionForTest,
  classifyTurnTerminal,
  createTerminalGateState,
  isAnswerNowPlaceholderText,
  matchesThinkingStatusLabelForTest,
  type TerminalGateConfig,
  type TerminalSample,
} from "../../src/browser/actions/assistantResponse.js";
import {
  buildThinkingActivePredicateJs,
  buildThinkingActivityDetailsPredicateJs,
  readThinkingActivity,
} from "../../src/browser/actions/thinkingStatus.js";
import { STOP_BUTTON_SELECTORS } from "../../src/browser/constants.js";
import { FakeDocument, FakeElement } from "./domFixture.js";

// Completed-summary shapes the veto must treat as NOT active: bare, heading-prefixed
// (the GPT-5.6 DOM renders "Reasoning Thought for 12s"), worded non-numeric durations,
// and heading fragments that concatenate without whitespace (CSS-spaced siblings).
const COMPLETED_SUMMARY_LABELS = [
  "Thought for 12s",
  "Reasoning Thought for 12s",
  "Thought for a few seconds",
  "Reasoning Thought for a moment",
  "ReasoningThought for 12s",
  "Thought for 1m 5s",
  "Reasoning Thought for 12s Edit",
  "Pro thinking Thought for 3.5s Edit",
];

function evaluatePredicate(text: string, generating: boolean): boolean {
  const predicate = buildActiveThinkingStatusPredicateJsForTest("isActiveThinkingStatus");
  class FakeHtmlElement {
    getBoundingClientRect() {
      return { width: 120, height: 40 };
    }
  }
  const context = createContext({
    Array,
    Number,
    String,
    HTMLElement: FakeHtmlElement,
    document: {
      querySelectorAll: () => (generating ? [new FakeHtmlElement()] : []),
    },
    window: {
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    },
  });
  return new Script(
    `${predicate}\nisActiveThinkingStatus({ text: ${JSON.stringify(text)} });`,
  ).runInContext(context) as boolean;
}

describe("assistant thinking-status capture", () => {
  const statusLabels = [
    "Pro thinking",
    "Finalizing answer",
    "Thinking",
    "Reading",
    "Thought for 12s",
    "Pro thinking - planning",
  ];

  test.each(statusLabels)("suppresses active status label %j", (label) => {
    expect(matchesThinkingStatusLabelForTest(label)).toBe(true);
    expect(evaluatePredicate(label, true)).toBe(true);
  });

  test.each(statusLabels)("preserves completed exact answer %j", (label) => {
    expect(evaluatePredicate(label, false)).toBe(false);
  });

  test("does not suppress normal text while generation is active", () => {
    expect(evaluatePredicate("Thinking about the design, use Postgres.", true)).toBe(false);
  });

  test.each(["Reasoning Thought for 12s", "Thought for a few seconds"])(
    "recognizes prefixed/worded completed summary %s as status chrome, not an answer",
    (label) => {
      expect(matchesThinkingStatusLabelForTest(label)).toBe(true);
      expect(evaluatePredicate(label, true)).toBe(true);
    },
  );

  test("does not treat a real answer mentioning 'thought for' as status chrome", () => {
    // Longer than the 40-char status cap: must never be held back as a placeholder.
    const answer = "I thought for a while about this tradeoff and Postgres still wins.";
    expect(matchesThinkingStatusLabelForTest(answer)).toBe(false);
    expect(evaluatePredicate(answer, true)).toBe(false);
  });

  test("uses the active-status predicate in snapshot capture", () => {
    const expression = buildAssistantSnapshotExpressionForTest();
    expect(expression).toContain("isActiveThinkingStatus");
    expect(expression).toContain('data-testid=\\"stop-button\\"');
    expect(expression).toContain("const fallback = extractFallback();");
  });

  test("aria-label stop fallback is scoped to the composer and excludes non-generation stops", () => {
    // Post-merge review of #285: a document-wide button[aria-label*="stop"] match let ANY
    // visible stop control (read-aloud, voice/dictation) hold isStopButtonVisible() true and
    // stall completion until the response timeout. Pin the scoping + exclusions.
    const fallback = STOP_BUTTON_SELECTORS.find((s) => s.includes('aria-label*="stop"'));
    expect(fallback).toBeDefined();
    expect(fallback).toMatch(/^form /);
    expect(fallback).toContain(':not([aria-label*="dictat" i])');
    expect(fallback).toContain(':not([aria-label*="voice" i])');
    expect(fallback).toContain(':not([aria-label*="read" i])');
  });

  test("shares all stop-control selectors with completion capture", () => {
    let observedSelector = "";
    new Script(buildStopButtonVisibilityExpressionForTest()).runInContext(
      createContext({
        Array,
        Number,
        HTMLElement: class {},
        document: {
          querySelectorAll: (selector: string) => {
            observedSelector = selector;
            return [];
          },
        },
        window: { getComputedStyle: () => ({}) },
      }),
    );
    expect(observedSelector).toBe(STOP_BUTTON_SELECTORS.join(", "));
  });

  test.each([
    {
      width: 120,
      height: 40,
      display: "block",
      visibility: "visible",
      opacity: "1",
      expected: true,
    },
    {
      width: 0,
      height: 40,
      display: "block",
      visibility: "visible",
      opacity: "1",
      expected: false,
    },
    {
      width: 120,
      height: 40,
      display: "none",
      visibility: "visible",
      opacity: "1",
      expected: false,
    },
  ])("requires a visible stop control before blocking completion: %o", (fixture) => {
    class FakeHtmlElement {
      getBoundingClientRect() {
        return { width: fixture.width, height: fixture.height };
      }
    }
    const result = new Script(buildStopButtonVisibilityExpressionForTest()).runInContext(
      createContext({
        Array,
        Number,
        HTMLElement: FakeHtmlElement,
        document: { querySelectorAll: () => [new FakeHtmlElement()] },
        window: {
          getComputedStyle: () => ({
            display: fixture.display,
            visibility: fixture.visibility,
            opacity: fixture.opacity,
          }),
        },
      }),
    );
    expect(result).toBe(fixture.expected);
  });
});

describe("completion action correlation", () => {
  class FakeTurn {
    public dataset: Record<string, string> = {};
    constructor(
      private attrs: Record<string, string>,
      private finished: boolean,
    ) {}
    getAttribute(name: string): string | null {
      return this.attrs[name] ?? null;
    }
    matches(selector: string): boolean {
      return (
        this.attrs["data-turn"] === "assistant" && selector.includes('[data-turn="assistant"]')
      );
    }
    closest(): null {
      return null;
    }
    querySelector(selector: string): object | null {
      return this.querySelectorAll(selector)[0] ?? null;
    }
    querySelectorAll(selector: string): Array<{ closest: () => null }> {
      return this.finished && selector.includes("button") ? [{ closest: () => null }] : [];
    }
  }

  function evaluateCompletionVisibility(args: {
    messageId?: string;
    minTurnIndex?: number;
    turns: FakeTurn[];
    completionStatus?: string;
    allowPageStatus?: boolean;
  }): boolean {
    const expression = buildCompletionVisibilityExpressionForTest(
      { messageId: args.messageId },
      args.minTurnIndex,
      args.allowPageStatus,
    );
    const context = createContext({
      Array,
      Boolean,
      HTMLElement: FakeTurn,
      document: {
        querySelectorAll: (selector: string) =>
          selector.includes('[role="status"]')
            ? args.completionStatus
              ? [{ textContent: args.completionStatus }]
              : []
            : args.turns,
      },
    });
    return new Script(expression).runInContext(context) as boolean;
  }

  test("rejects a persistent action bar from before the new-turn baseline", () => {
    const oldTurn = new FakeTurn(
      { "data-turn": "assistant", "data-message-id": "old-message" },
      true,
    );
    expect(evaluateCompletionVisibility({ minTurnIndex: 1, turns: [oldTurn] })).toBe(false);
  });

  test("accepts controls correlated to the sampled message identity", () => {
    const currentTurn = new FakeTurn(
      { "data-turn": "assistant", "data-message-id": "current-message" },
      true,
    );
    expect(
      evaluateCompletionVisibility({ messageId: "current-message", turns: [currentTurn] }),
    ).toBe(true);
  });

  test("accepts the completed announcement for the current assistant turn", () => {
    const userTurn = new FakeTurn({ "data-turn": "user" }, false);
    const currentTurn = new FakeTurn({ "data-turn": "assistant" }, false);
    expect(
      evaluateCompletionVisibility({
        minTurnIndex: 1,
        turns: [userTurn, currentTurn],
        completionStatus: "Response complete",
        allowPageStatus: true,
      }),
    ).toBe(true);
    expect(
      evaluateCompletionVisibility({
        minTurnIndex: 2,
        turns: [userTurn, currentTurn],
        completionStatus: "Response complete",
        allowPageStatus: true,
      }),
    ).toBe(false);
  });

  test("rejects a stale page-wide completion announcement for a new turn", () => {
    const userTurn = new FakeTurn({ "data-turn": "user" }, false);
    const currentTurn = new FakeTurn({ "data-turn": "assistant" }, false);
    expect(
      evaluateCompletionVisibility({
        minTurnIndex: 1,
        turns: [userTurn, currentTurn],
        completionStatus: "Response complete",
      }),
    ).toBe(false);

    let gate = { turnKey: null as string | null, sawIncomplete: false };
    const stale = advanceCompletionAnnouncementGate(gate, "1:current", true);
    expect(stale.accept).toBe(false);
    gate = stale.state;
    const working = advanceCompletionAnnouncementGate(gate, "1:current", false);
    expect(working.accept).toBe(false);
    gate = working.state;
    const complete = advanceCompletionAnnouncementGate(gate, "1:current", true);
    expect(complete.accept).toBe(true);
    expect(advanceCompletionAnnouncementGate(complete.state, "2:next", true).accept).toBe(false);
  });

  test("rejects controls whose assistant identity differs from the sample", () => {
    const oldTurn = new FakeTurn(
      { "data-turn": "assistant", "data-message-id": "old-message" },
      true,
    );
    expect(evaluateCompletionVisibility({ messageId: "new-message", turns: [oldTurn] })).toBe(
      false,
    );
  });

  test("accepts completion after a keyed-only user turn", () => {
    const answer = {
      innerText: "Completed answer",
      textContent: "Completed answer",
      innerHTML: "<p>Completed answer</p>",
      closest: () => null,
      matches: () => true,
    };
    const user = {
      innerText: "Submitted prompt",
      textContent: "Submitted prompt",
      compareDocumentPosition: (node: unknown) => (node === answer ? 4 : 0),
      contains: () => false,
    };
    const assistant = { contains: (node: unknown) => node === answer };
    const status = { textContent: "Response complete" };
    const root = {
      querySelectorAll: (selector: string) => {
        if (selector.startsWith(':is([data-message-author-role="user"]')) return [user];
        if (selector.startsWith(".markdown")) return [answer];
        return [];
      },
      querySelector: () => null,
    };
    const document = {
      body: root,
      querySelector: (selector: string) => (selector === "main" ? root : null),
      querySelectorAll: (selector: string) => {
        if (selector.includes('[data-testid^="conversation-turn"]')) {
          return [user, assistant];
        }
        if (selector.startsWith(':is([data-message-author-role="user"]')) return [user];
        if (selector === '[role="status"][aria-live="polite"]') return [status];
        return [];
      },
    };
    const snapshot = Function(
      "document",
      `return ${buildMarkdownFallbackExtractorForTest("1")};`,
    )(document)();
    expect(snapshot).toMatchObject({
      text: "Completed answer",
      turnIndex: 1,
      completionVisible: false,
    });
  });
});

describe("current ChatGPT search-unit action bars", () => {
  class FakeButton extends FakeElement {
    constructor(
      label: string,
      private readonly copiedText?: string,
      attributes: Record<string, string> = {},
    ) {
      super("button", { "aria-label": label, ...attributes });
    }
    addEventListener() {}
    removeEventListener() {}
    scrollIntoView() {}
    dispatchEvent(event: {
      type: string;
      view: { navigator: { clipboard: { writeText(text: string): Promise<void> } } };
    }) {
      if (event.type === "click" && this.copiedText !== undefined) {
        void event.view.navigator.clipboard.writeText(this.copiedText);
      }
      return true;
    }
  }

  function exchange(index: number, answer: string, finished: boolean): FakeElement {
    const user = new FakeElement("div", {
      "data-content-search-unit-key": `fallback-turn-${index}:0:user`,
    });
    const assistant = new FakeElement(
      "div",
      { "data-content-search-unit-key": `fallback-turn-${index}:2:assistant` },
      [
        new FakeElement("div", { class: "MarkdownRoot" }, [
          new FakeElement("p", {}, [], answer),
          new FakeButton("Copy", "code block only"),
        ]),
      ],
    );
    const actions = new FakeElement("div", { class: "turn-action-controls" }, [
      new FakeButton("Copy", `## ${answer}`),
      new FakeButton("Share"),
    ]);
    return new FakeElement("div", { "data-content-search-turn-key": `fallback-turn-${index}` }, [
      user,
      assistant,
      ...(finished ? [actions] : []),
    ]);
  }

  const page = (...turns: FakeElement[]) =>
    new FakeDocument([
      new FakeElement("main", {}, [
        new FakeElement("div", { "data-testid": "app-shell-header" }, [new FakeButton("Share")]),
        ...turns,
      ]),
    ]);

  function localizedExchange(
    index: number,
    answer: string,
    finished: boolean,
    copyLabel = "复制",
  ): FakeElement {
    return new FakeElement("div", { "data-content-search-turn-key": `fallback-turn-${index}` }, [
      new FakeElement("div", { "data-talvt-turn-state": finished ? "complete" : "streaming" }, [
        new FakeElement(
          "div",
          { "data-content-search-unit-key": `fallback-turn-${index}:0:user` },
          [new FakeButton("复制消息", "user prompt")],
        ),
        new FakeElement(
          "div",
          { "data-content-search-unit-key": `fallback-turn-${index}:2:assistant` },
          [
            new FakeElement("div", { class: "MarkdownRoot" }, [
              new FakeElement("p", {}, [], answer),
              new FakeElement("pre", {}, [new FakeButton(copyLabel, "code block only")]),
            ]),
          ],
        ),
        ...(finished
          ? [new FakeElement("div", {}, [new FakeButton(copyLabel, `## ${answer}`)])]
          : []),
      ]),
    ]);
  }

  const completion = (document: FakeDocument, minTurnIndex: number) =>
    new Script(buildCompletionVisibilityExpressionForTest({}, minTurnIndex)).runInContext(
      createContext({ Array, Boolean, String, HTMLElement: FakeElement, document }),
    );

  async function copyMarkdown(document: FakeDocument): Promise<unknown> {
    vi.useFakeTimers();
    try {
      const navigator = {
        clipboard: { writeText: async (_text: string) => {}, write: async () => {} },
      };
      const context = createContext({
        Array,
        Boolean,
        Date,
        Number,
        Promise,
        String,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        HTMLElement: FakeElement,
        EventTarget: FakeElement,
        MouseEvent: class {
          readonly view: unknown;
          constructor(
            readonly type: string,
            init: { view?: unknown },
          ) {
            this.view = init.view;
          }
        },
        navigator,
        window: { navigator },
        document,
      });
      const result = new Script(buildCopyExpressionForTest({})).runInContext(context);
      await vi.advanceTimersByTimeAsync(11_000);
      return await result;
    } finally {
      vi.useRealTimers();
    }
  }

  test("a later mutation replaces the placeholder and settles on the current answer", async () => {
    vi.useFakeTimers();
    try {
      const current = exchange(1, "Pro thinking Answer now", false);
      const document = page(exchange(0, "Previous answer", true), current);
      const disconnect = vi.fn();
      let notify: (() => void) | undefined;
      const context = createContext({
        document,
        HTMLElement: FakeElement,
        window: { getComputedStyle: () => ({}) },
        Date,
        setTimeout,
        clearTimeout,
        MutationObserver: class {
          constructor(callback: () => void) {
            notify = callback;
          }
          observe() {}
          disconnect = disconnect;
        },
      });
      const pending = new Script(buildResponseObserverExpressionForTest(5_000, 2)).runInContext(
        context,
      );
      expect(notify).toBeDefined();
      current.remove();
      document.querySelector("main")?.append(exchange(1, "A complete answer", true));
      notify?.();
      await vi.advanceTimersByTimeAsync(500);
      await expect(pending).resolves.toMatchObject({ text: "A complete answer" });
      expect(disconnect).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  test("proves completion only from the current assistant's finished action bar", () => {
    expect(completion(page(exchange(0, "Finished answer", true)), 0)).toBe(true);
    expect(completion(page(exchange(0, "Streaming answer", false)), 0)).toBe(false);
    expect(
      completion(page(exchange(0, "Old answer", true), exchange(1, "New answer", false)), 2),
    ).toBe(false);
    expect(
      completion(page(exchange(0, "Old answer", true), exchange(1, "New answer", true)), 2),
    ).toBe(true);
  });

  test("copies markdown from the current assistant action bar, not a code block", async () => {
    await expect(copyMarkdown(page(exchange(0, "Finished answer", true)))).resolves.toMatchObject({
      success: true,
      markdown: "## Finished answer",
    });
  });

  test("does not copy an earlier answer when the new assistant has no action bar", async () => {
    await expect(
      copyMarkdown(page(exchange(0, "Old answer", true), exchange(1, "New answer", false))),
    ).resolves.toMatchObject({ success: false, status: "missing-button" });
  });

  test("keeps older role/testid completion and copy controls working", async () => {
    const legacyTurn = new FakeElement(
      "article",
      { "data-testid": "conversation-turn-2", "data-turn": "assistant" },
      [
        new FakeElement("div", { "data-message-author-role": "assistant" }, [
          new FakeElement("div", { class: "markdown" }, [], "Legacy answer"),
        ]),
        new FakeButton("Copy", "Legacy **answer**", {
          "data-testid": "copy-turn-action-button",
        }),
      ],
    );
    const document = page(legacyTurn);
    expect(completion(document, 0)).toBe(true);
    await expect(copyMarkdown(document)).resolves.toMatchObject({
      success: true,
      markdown: "Legacy **answer**",
    });
    const latest = new FakeElement(
      "article",
      {
        "data-testid": "conversation-turn-4",
        "data-turn": "assistant",
      },
      [new FakeElement("div", { "data-message-author-role": "assistant" }, [], "New reply")],
    );
    await expect(copyMarkdown(page(legacyTurn, latest))).resolves.toMatchObject({
      success: false,
      status: "missing-button",
    });
  });

  test.each(["复制", "Copy", "コピーする"])(
    "captures the %s action beside a search unit in the current turn-state wrapper",
    async (label) => {
      const document = page(localizedExchange(0, "Finished answer", true, label));
      expect(completion(document, 0)).toBe(true);
      await expect(copyMarkdown(document)).resolves.toMatchObject({
        success: true,
        markdown: "## Finished answer",
      });
    },
  );

  test("does not accept user/code copy controls or an older localized answer as completion", async () => {
    const document = page(
      localizedExchange(0, "Old answer", true),
      localizedExchange(1, "Streaming answer", false),
    );
    expect(completion(document, 2)).toBe(false);
    await expect(copyMarkdown(document)).resolves.toMatchObject({
      success: false,
      status: "missing-button",
    });
  });
});

describe("classifyTurnTerminal", () => {
  const config: TerminalGateConfig = {
    barConfirmCycles: 3,
    minStableMs: 200,
  };

  // Drive the pure classifier over a sequence of samples (each 400ms apart by default),
  // returning the per-sample terminal decisions.
  function runGate(
    samples: Array<Partial<TerminalSample> & { len: number }>,
    cfg: TerminalGateConfig = config,
    stepMs = 400,
  ): boolean[] {
    let now = 0;
    let state = createTerminalGateState(now);
    const out: boolean[] = [];
    for (const partial of samples) {
      const sample: TerminalSample = {
        now,
        len: partial.len,
        // Default fingerprint = the length, so a changing length reads as "still moving"; tests
        // that need an equal-length rewrite pass an explicit contentKey.
        contentKey: partial.contentKey ?? String(partial.len),
        stopVisible: partial.stopVisible ?? false,
        barVisible: partial.barVisible ?? false,
        strongThinkingActive: partial.strongThinkingActive ?? false,
        thinkingKnown: partial.thinkingKnown ?? true,
      };
      const result = classifyTurnTerminal(state, sample, cfg);
      state = result.state;
      out.push(result.terminal);
      now += stepMs;
    }
    return out;
  }

  test("never finalizes while the stop control is visible", () => {
    const out = runGate(Array.from({ length: 20 }, () => ({ len: 400, stopVisible: true })));
    expect(out.some(Boolean)).toBe(false);
  });

  test("holds a settled long preamble until the reasoning phase resolves", () => {
    // A 150-char preamble settles (stop gone, no bar), then thinking mounts for ~4s, then the
    // real answer streams and its action bar appears. It must NOT finalize the preamble.
    const samples: Array<Partial<TerminalSample> & { len: number }> = [];
    // preamble streaming
    for (let i = 0; i < 3; i++) samples.push({ len: 50 * (i + 1), stopVisible: true });
    // settle gap: stop gone, no bar, no thinking yet (the exact window the bug exploited)
    for (let i = 0; i < 2; i++) samples.push({ len: 150 });
    // thinking phase mounts (connector/reasoning)
    for (let i = 0; i < 10; i++) samples.push({ len: 150, strongThinkingActive: true });
    // real answer streams after thinking, bar appears and debounces
    samples.push({ len: 600, stopVisible: true });
    samples.push({ len: 900, stopVisible: true });
    for (let i = 0; i < 5; i++) samples.push({ len: 900, barVisible: true });
    const out = runGate(samples);
    // No terminal:true may occur before the real answer streamed (index of first len>150).
    const firstAnswerIdx = samples.findIndex((s) => s.len > 150);
    const finalizedEarly = out.slice(0, firstAnswerIdx).some(Boolean);
    expect(finalizedEarly).toBe(false);
    // It DOES finalize once the real answer's bar debounces.
    expect(out.some(Boolean)).toBe(true);
  });

  test("proofA: a debounced action bar finalizes (and bypasses the thinking veto)", () => {
    const out = runGate([
      { len: 800, stopVisible: true }, // streaming
      { len: 800, barVisible: true }, // grew stopped; bar appears (cycle 1)
      { len: 800, barVisible: true }, // cycle 2
      { len: 800, barVisible: true }, // cycle 3 -> barStableCycles reaches 3
      { len: 800, barVisible: true },
    ]);
    // First three post-stream cycles build the debounce; terminal by the time cycles>=3.
    expect(out.at(-1)).toBe(true);
  });

  test("proofA fires even if weak stale-sidecar evidence lingers", () => {
    const out = runGate([
      { len: 800, stopVisible: true },
      { len: 800, barVisible: true },
      { len: 800, barVisible: true },
      { len: 800, barVisible: true },
      { len: 800, barVisible: true },
    ]);
    // Weak activity can be a stale mounted sidecar; the debounced bar may override it.
    expect(out.at(-1)).toBe(true);
  });

  test("proofA cannot override strong live activity and rebuilds its debounce afterward", () => {
    const samples: Array<Partial<TerminalSample> & { len: number }> = [
      { len: 800, stopVisible: true },
    ];
    for (let i = 0; i < 5; i++) {
      samples.push({
        len: 800,
        barVisible: true,
        strongThinkingActive: true,
      });
    }
    samples.push({ len: 800, barVisible: true });
    samples.push({ len: 800, barVisible: true });
    samples.push({ len: 800, barVisible: true });
    const out = runGate(samples);
    expect(out.slice(0, 6).some(Boolean)).toBe(false);
    expect(out.at(-1)).toBe(true);
  });

  test("proofA does NOT finalize a transient bar while the answer is still rendering", () => {
    // Repo history: finished-action controls can surface while only the first tokens exist.
    // The bar is present the whole time, but the text keeps changing, so proofA must not fire.
    const out = runGate([
      { len: 4, barVisible: true },
      { len: 8, barVisible: true },
      { len: 12, barVisible: true },
      { len: 40, barVisible: true },
      { len: 90, barVisible: true },
    ]);
    expect(out.some(Boolean)).toBe(false);
  });

  test("any content change (even equal length) resets the stability clocks", () => {
    // An equal-length rewrite (preamble replaced by an answer of the same length) must reset:
    // length-only tracking would have treated it as stable and could finalize mid-rewrite.
    const out = runGate([
      { len: 200, barVisible: true, contentKey: "preamble-aaaaaaaaaaaaaaaaaaaa" },
      { len: 200, barVisible: true, contentKey: "answer-bbbbbbbbbbbbbbbbbbbbbb" }, // same len, new text
      { len: 200, barVisible: true, contentKey: "answer-bbbbbbbbbbbbbbbbbbbbbb" },
    ]);
    // The rewrite at sample 1 resets the debounce; only ~1 stable cycle follows -> not terminal.
    expect(out.some(Boolean)).toBe(false);
  });

  test("does not finalize stable text without correlated completion controls", () => {
    const samples: Array<Partial<TerminalSample> & { len: number }> = [
      { len: 800, stopVisible: true },
    ];
    for (let i = 0; i < 8; i++) samples.push({ len: 800 });
    const out = runGate(samples);
    expect(out.some(Boolean)).toBe(false);
  });

  test("an implausibly short capture still requires correlated completion controls", () => {
    const samples: Array<Partial<TerminalSample> & { len: number }> = [{ len: 1 }];
    for (let i = 0; i < 20; i++) samples.push({ len: 1 }); // stable "I", quiet, no bar/thinking
    const out = runGate(samples);
    expect(out.some(Boolean)).toBe(false);
  });

  test("a short answer still finalizes once its action bar debounces", () => {
    const out = runGate([
      { len: 4 },
      { len: 4, barVisible: true },
      { len: 4, barVisible: true },
      { len: 4, barVisible: true },
    ]);
    expect(out.at(-1)).toBe(true);
  });

  test("text growth resets the action-bar debounce", () => {
    const out = runGate([
      { len: 100, barVisible: true },
      { len: 100, barVisible: true },
      { len: 200, barVisible: true },
      { len: 200, barVisible: true },
    ]);
    expect(out.some(Boolean)).toBe(false);
  });

  test("an unknown thinking read does not debounce a visible action bar", () => {
    const unknown = { len: 800, barVisible: true, thinkingKnown: false };
    const out = runGate([
      { len: 800, stopVisible: true },
      ...Array.from({ length: 8 }, () => unknown),
      { len: 800, barVisible: true },
    ]);
    expect(out.some(Boolean)).toBe(false);
  });

  test("rebuilds the action-bar debounce after the thinking read recovers", () => {
    const out = runGate([
      { len: 800, barVisible: true, thinkingKnown: false },
      { len: 800, barVisible: true, thinkingKnown: false },
      { len: 800, barVisible: true },
      { len: 800, barVisible: true },
      { len: 800, barVisible: true },
    ]);
    expect(out.slice(0, 4).some(Boolean)).toBe(false);
    expect(out.at(-1)).toBe(true);
  });
});

describe("readThinkingActivity", () => {
  test("a failed page read is unknown rather than idle", async () => {
    const thrown = await readThinkingActivity({
      evaluate: async () => {
        throw new Error("cdp closed");
      },
    } as unknown as Parameters<typeof readThinkingActivity>[0]);
    expect(thrown).toEqual({ active: false, strong: false, known: false });

    const excepted = await readThinkingActivity({
      evaluate: async () => ({
        exceptionDetails: { text: "unavailable" },
        result: { value: null },
      }),
    } as unknown as Parameters<typeof readThinkingActivity>[0]);
    expect(excepted).toEqual({ active: false, strong: false, known: false });

    const missing = await readThinkingActivity({
      evaluate: async () => ({ result: { type: "undefined" } }),
    } as unknown as Parameters<typeof readThinkingActivity>[0]);
    expect(missing).toEqual({ active: false, strong: false, known: false });

    const idle = await readThinkingActivity({
      evaluate: async () => ({ result: { value: { active: false, strong: false } } }),
    } as unknown as Parameters<typeof readThinkingActivity>[0]);
    expect(idle).toEqual({ active: false, strong: false, known: true });
  });
});

describe("thinking-active completion veto", () => {
  class FakeEl {
    public rect = { left: 0, top: 0, width: 120, height: 40 };
    constructor(
      public textContent = "",
      private attrs: Record<string, string> = {},
    ) {}
    getBoundingClientRect() {
      return this.rect;
    }
    getAttribute(name: string): string | null {
      return this.attrs[name] ?? null;
    }
    querySelectorAll(selector: string) {
      const matches: FakeEl[] = [];
      if (selector.includes("progress"))
        matches.push(
          ...this.children.filter((child) => child.getAttribute("role") === "progressbar"),
        );
      if (selector.includes("loading-shimmer"))
        matches.push(
          ...this.children.filter((child) => child.getAttribute("data-kind") === "shimmer"),
        );
      if (selector.includes("aria-busy"))
        matches.push(
          ...this.children.filter((child) => child.getAttribute("aria-busy") === "true"),
        );
      return [...new Set(matches)];
    }
    public children: FakeEl[] = [];
  }

  interface ThinkingFixtureOptions {
    stop?: boolean;
    shimmer?: boolean;
    ariaBusy?: boolean;
    nestedRole?: boolean;
    statusText?: string;
    statusTestId?: string;
    progress?: boolean;
    progressNow?: number;
    progressMax?: number;
    unrelatedProgress?: boolean;
    unrelatedBusy?: boolean;
    panel?: FakeEl;
  }

  function createThinkingContext(opts: ThinkingFixtureOptions) {
    const statusNodes =
      opts.statusText != null
        ? [
            new FakeEl(
              opts.statusText,
              opts.statusTestId ? { "data-testid": opts.statusTestId } : {},
            ),
          ]
        : [];
    const progressAttrs: Record<string, string> =
      opts.progressNow != null
        ? {
            "aria-valuenow": String(opts.progressNow),
            "aria-valuemax": String(opts.progressMax ?? 100),
            role: "progressbar",
          }
        : { "aria-valuenow": "40", role: "progressbar" };
    const progressNodes =
      opts.progress || opts.progressNow != null ? [new FakeEl("", progressAttrs)] : [];
    // Progress is scoped to the CURRENT assistant turn (review P1): the harness models the
    // turn container; unrelatedProgress mounts a live bar OUTSIDE any turn, which must not veto.
    const turn = new FakeEl("turn");
    turn.children = [
      ...progressNodes,
      ...(opts.shimmer ? [new FakeEl("", { "data-kind": "shimmer" })] : []),
      ...(opts.ariaBusy ? [new FakeEl("", { "aria-busy": "true" })] : []),
    ];
    const turnNodes = [turn];
    const panelNodes = opts.panel ? [opts.panel] : [];
    return createContext({
      Array,
      Number,
      String,
      HTMLElement: FakeEl,
      HTMLProgressElement: class {},
      document: {
        querySelectorAll: (selector: string) => {
          if (selector.includes("stop") || selector.includes('aria-label*="stop"')) {
            return opts.stop ? [new FakeEl()] : [];
          }
          if (selector.includes("loading-shimmer")) return opts.unrelatedBusy ? [new FakeEl()] : [];
          if (selector.includes("aria-busy")) return opts.unrelatedBusy ? [new FakeEl()] : [];
          if (selector.includes("progressbar") || selector.includes("aria-valuenow")) {
            // Only an UNRELATED page-wide bar is ever visible at document level now; the
            // turn-scoped bars are reached through the turn node's own querySelectorAll.
            return opts.unrelatedProgress ? [new FakeEl("", progressAttrs)] : [];
          }
          if (selector.includes("conversation-turn") || selector.includes("data-turn")) {
            if (opts.nestedRole && selector.includes("data-message-author-role")) {
              return [...turnNodes, new FakeEl("nested message")];
            }
            return turnNodes;
          }
          // The panel selector carries "aside"/"complementary"/"sidecar"; the status selector
          // does not, so match panels first to disambiguate (both mention thinking/reasoning).
          if (
            selector.includes("aside") ||
            selector.includes("complementary") ||
            selector.includes("sidecar") ||
            selector.includes("sidebar")
          ) {
            return panelNodes;
          }
          if (
            selector.includes("thinking") ||
            selector.includes("reasoning") ||
            selector.includes("status") ||
            selector.includes("aria-live")
          ) {
            return statusNodes;
          }
          return [];
        },
      },
      window: {
        getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
        innerHeight: 900,
        innerWidth: 1440,
      },
    });
  }

  function evalThinkingActive(opts: ThinkingFixtureOptions): boolean {
    const predicate = buildThinkingActivePredicateJs("isThinkingActive");
    return new Script(`${predicate}\nisThinkingActive();`).runInContext(
      createThinkingContext(opts),
    ) as boolean;
  }

  function evalThinkingActivityDetails(opts: ThinkingFixtureOptions): {
    active: boolean;
    strong: boolean;
  } {
    const predicate = buildThinkingActivityDetailsPredicateJs("readThinkingActivity");
    return new Script(`${predicate}\nreadThinkingActivity();`).runInContext(
      createThinkingContext(opts),
    ) as { active: boolean; strong: boolean };
  }

  test("fires on a visible stop control", () => {
    expect(evalThinkingActive({ stop: true })).toBe(true);
  });

  test("fires on a visible loading-shimmer skeleton", () => {
    expect(evalThinkingActive({ shimmer: true })).toBe(true);
  });

  test("fires on aria-busy", () => {
    expect(evalThinkingActive({ ariaBusy: true })).toBe(true);
  });

  test("keeps activity beside a nested assistant message inside its turn", () => {
    expect(evalThinkingActivityDetails({ ariaBusy: true, nestedRole: true })).toEqual({
      active: true,
      strong: true,
    });
  });

  test.each(["Thinking", "Pro thinking", "Searching the web", "Reading", "Finalizing answer"])(
    "fires on active status label %j",
    (label) => {
      expect(evalThinkingActive({ statusText: label, statusTestId: "thinking-status" })).toBe(true);
    },
  );

  test("does NOT treat ordinary live-region answer prose as active thinking", () => {
    expect(
      evalThinkingActivityDetails({ statusText: "Thinking clearly requires practice." }),
    ).toEqual({
      active: false,
      strong: false,
    });
  });

  test("allows prefix matching only in verified thinking chrome", () => {
    expect(
      evalThinkingActivityDetails({
        statusText: "Thinking through the remaining cases",
        statusTestId: "reasoning-status",
      }),
    ).toEqual({ active: true, strong: true });
  });

  test.each(COMPLETED_SUMMARY_LABELS)(
    "does NOT fire on the persistent completed reasoning summary %s",
    (statusText) => {
      // The headline hang the design must avoid: this summary lingers in the DOM on every
      // finished Pro turn and on reattach. A presence-based veto would hang forever here.
      expect(evalThinkingActive({ statusText })).toBe(false);
    },
  );

  test("fires on a live progress bar inside the current assistant turn", () => {
    expect(evalThinkingActive({ progress: true })).toBe(true);
    expect(evalThinkingActivityDetails({ progress: true })).toEqual({ active: true, strong: true });
  });

  test("does NOT fire on a completed progress bar (value at max)", () => {
    // A finished connector bar must not veto completion forever.
    expect(evalThinkingActive({ progressNow: 100, progressMax: 100 })).toBe(false);
  });

  test("does NOT fire on an unrelated progress bar outside the assistant turn", () => {
    // Review P1: unrelated page UI can keep a visible progress bar mounted indefinitely; a
    // document-wide veto would then hold a completed response until the watchdog timeout.
    expect(evalThinkingActive({ unrelatedProgress: true })).toBe(false);
  });

  test("does NOT fire on unrelated page-wide busy indicators", () => {
    expect(evalThinkingActivityDetails({ unrelatedBusy: true })).toEqual({
      active: false,
      strong: false,
    });
  });

  test("fires on a right-side reasoning sidecar panel with no inline label", () => {
    const panel = new FakeEl("Reasoning");
    panel.rect = { left: 1000, top: 100, width: 380, height: 400 }; // right side, large
    expect(evalThinkingActive({ panel })).toBe(true);
    expect(evalThinkingActivityDetails({ panel })).toEqual({
      active: true,
      strong: false,
    });
  });

  test("does NOT treat progress in a generic panel as model activity", () => {
    const panel = new FakeEl("Upload");
    panel.rect = { left: 1000, top: 100, width: 380, height: 400 };
    panel.children = [new FakeEl("", { "aria-valuenow": "40", role: "progressbar" })];
    expect(evalThinkingActivityDetails({ panel })).toEqual({ active: false, strong: false });
  });

  test("treats progress in verified reasoning chrome as strong activity", () => {
    const panel = new FakeEl("", { "data-testid": "reasoning-panel" });
    panel.rect = { left: 1000, top: 100, width: 380, height: 400 };
    panel.children = [new FakeEl("", { "aria-valuenow": "40", role: "progressbar" })];
    expect(evalThinkingActivityDetails({ panel })).toEqual({ active: true, strong: true });
  });

  test.each(COMPLETED_SUMMARY_LABELS)("does NOT fire on completed sidecar summary %s", (text) => {
    const panel = new FakeEl(text);
    panel.rect = { left: 1000, top: 100, width: 380, height: 400 };
    expect(evalThinkingActive({ panel })).toBe(false);
  });

  test("still fires on a live sidecar trace that embeds a completed sub-step summary", () => {
    // A running trace accumulates sub-step summaries ("Thought for 2s") alongside live
    // reasoning text. Only a SHORT summary-only panel means the turn is done; a long trace
    // must keep vetoing completion even though it contains the completed phrase.
    const panel = new FakeEl(
      "Thought for 2s: Searching the web. Reasoning about the diff and enumerating candidate hunks to inspect next.",
    );
    panel.rect = { left: 1000, top: 100, width: 380, height: 400 };
    expect(evalThinkingActive({ panel })).toBe(true);
  });

  test("fires on a short live trace that begins with a completed sub-step", () => {
    const panel = new FakeEl("Thought for 2s: Searching the web");
    panel.rect = { left: 1000, top: 100, width: 380, height: 400 };
    expect(evalThinkingActive({ panel })).toBe(true);
  });

  test("does NOT fire on an idle DOM (finished, no controls)", () => {
    expect(evalThinkingActive({})).toBe(false);
  });
});

describe("answer-now placeholder detection", () => {
  const LONG_ANSWER_WITH_TRAILING_CHROME =
    "The answer continues. ".repeat(32) + "\nPro thinking\nAnswer now";

  const GENUINE_PLACEHOLDERS = [
    "ChatGPT said:",
    "ChatGPT said",
    "Pro thinking Answer now",
    "ChatGPT said: Answer now",
    "ChatGPT said: Pro thinking Answer now",
    "ChatGPT said: File upload request Pro thinking Answer now",
  ];

  test("node-side predicate keeps a long answer that merely ends with skip-ahead chrome", () => {
    expect(isAnswerNowPlaceholderText(LONG_ANSWER_WITH_TRAILING_CHROME)).toBe(false);
  });

  test.each(GENUINE_PLACEHOLDERS)("node-side predicate still discards %s", (text) => {
    expect(isAnswerNowPlaceholderText(text)).toBe(true);
  });

  test("short text that is chrome plus real content is not a placeholder", () => {
    expect(isAnswerNowPlaceholderText("Pro thinking Answer now: use a mutex")).toBe(false);
  });

  describe("in-page copies", () => {
    const predicateSource = buildAnswerNowPlaceholderPredicateJs("isPlaceholder");

    const runInPage = (text: string): boolean =>
      new Script(
        `${predicateSource}\nisPlaceholder({ text: ${JSON.stringify(text)} });`,
      ).runInContext(createContext({ String })) as boolean;

    test("the injected page source keeps a long answer with trailing chrome", () => {
      expect(runInPage(LONG_ANSWER_WITH_TRAILING_CHROME)).toBe(false);
    });

    test.each(GENUINE_PLACEHOLDERS)("the injected page source discards %s", (text) => {
      expect(runInPage(text)).toBe(true);
    });
  });
});
