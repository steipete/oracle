import { describe, expect, it } from "vitest";
import type { ThinkingTimeLevel } from "../../src/oracle/types.js";
import {
  ThinkingEffortRollbackError,
  ThinkingTierUnavailableError,
  buildThinkingTimeExpressionForTest,
  ensureThinkingTime,
  ensureThinkingTimeIfAvailable,
  inferThinkingTargetModelKindForTest,
} from "../../src/browser/actions/thinkingTime.js";
import { withRetries } from "../../src/browser/utils.js";

describe("browser thinking-time selection expression", () => {
  it("uses centralized menu selectors and normalized matching", () => {
    const expression = buildThinkingTimeExpressionForTest();
    expect(expression).toContain("const MENU_CONTAINER_SELECTOR");
    expect(expression).toContain("const MENU_ITEM_SELECTOR");
    expect(expression).toContain('role=\\"menu\\"');
    expect(expression).toContain("data-radix-collection-root");
    expect(expression).toContain('role=\\"menuitem\\"');
    expect(expression).toContain('role=\\"menuitemradio\\"');
    expect(expression).toContain("normalize");
    expect(expression).toContain("extended");
    expect(expression).toContain("standard");
  });

  it("targets the requested thinking time level", () => {
    const levels = ["light", "standard", "extended", "extra-high", "heavy"] as const;
    for (const level of levels) {
      const expression = buildThinkingTimeExpressionForTest(level);
      expect(expression).toContain("const TARGET_LEVEL");
      expect(expression).toContain(`"${level}"`);
    }
  });

  it("supports ChatGPT's model-menu thinking effort control", () => {
    const expression = buildThinkingTimeExpressionForTest("extended");
    expect(expression).toContain("MODEL_BUTTON_SELECTOR");
    expect(expression).toContain("data-model-picker-thinking-effort-action");
    expect(expression).toContain("data-model-picker-thinking-effort-row");
    expect(expression).toContain("aria-controls");
    expect(expression).toContain("LEVEL_TOKENS");
    expect(expression).toContain("return selectAndVerify(trailing");
  });

  const readLevelTokens = (level: ThinkingTimeLevel) => {
    const expression = buildThinkingTimeExpressionForTest(level);
    const tokens = expression.match(/const LEVEL_TOKENS = (\{[\s\S]*?\});/)?.[1];
    return JSON.parse(tokens ?? "{}") as Record<string, string[]>;
  };
  it("maps ChatGPT's new Intelligence labels onto existing thinking levels", () => {
    expect(readLevelTokens("light").light).toContain("instant");
    expect(readLevelTokens("standard").standard).toContain("medium");
    expect(readLevelTokens("extended").extended).toContain("high");
    expect(readLevelTokens("extra-high")["extra-high"]).toContain("extra high");
    expect(readLevelTokens("heavy").heavy).toContain("heavy");
    expect(readLevelTokens("heavy").heavy).not.toContain("extra high");
  });

  it("accepts standard selected-state markers when verifying effort", () => {
    const expression = buildThinkingTimeExpressionForTest("extended");
    expect(expression).toContain("aria-selected");
    expect(expression).toContain("aria-current");
    expect(expression).toContain("data-selected");
  });

  it("targets the selected model row before opening the effort menu", () => {
    const expression = buildThinkingTimeExpressionForTest("extended");
    expect(expression).toContain("const findEffortRow");
    expect(expression).toContain("const rowIsSelected");
    expect(expression).toContain("if (rowIsSelected(row)) return t;");
    expect(expression).toContain("modelKindFromTrailing");
    expect(expression).toContain("model-kind-not-found");
  });

  it("preserves Chinese and Japanese labels while normalizing", () => {
    const expression = buildThinkingTimeExpressionForTest("extra-high");
    expect(expression).toContain("\\u3040-\\u30ff");
    expect(expression).toContain("\\u4e00-\\u9fff");
    expect(expression).toContain("'极高'");
    expect(expression).toContain("'推論レベル'");
    expect(expression).toContain("'思考量'");
  });

  // Scope each inventory to its own list: "erweitert" belongs to both the
  // extended tier and the Advanced menu, so whole-expression checks miss removals.
  it("keeps every LEVEL_TOKENS locale word for every tier", () => {
    const levelWords: Record<Exclude<ThinkingTimeLevel, "pro">, string[]> = {
      light: ["light", "instant", "sofort", "leicht", "最速", "轻", "极速", "즉시"],
      standard: ["standard", "medium", "mittel", "中程度", "标准", "中", "중간"],
      extended: [
        "extended",
        "high",
        "hoch",
        "erweitert",
        "高い",
        "扩展",
        "深度",
        "加强",
        "高",
        "높음",
      ],
      "extra-high": ["extra high", "sehr hoch", "非常に高い", "极高", "매우 높음"],
      heavy: ["heavy", "schwer", "重度", "加重"],
      max: ["max"],
    };
    for (const [level, words] of Object.entries(levelWords)) {
      const tokens = readLevelTokens(level as ThinkingTimeLevel);
      expect(tokens[level]).toEqual(expect.arrayContaining(words));
    }
  });

  it("keeps every EFFORT_WORDS locale word", () => {
    const expression = buildThinkingTimeExpressionForTest();
    const effortWords = expression.match(/const EFFORT_WORDS = \[([\s\S]*?)\];/)?.[1];
    for (const word of [
      "effort",
      "aufwand",
      "强度",
      "努力",
      "推論レベル",
      "思考量",
      "추론 수준",
      "esfuerzo",
      "esforco",
      "sforzo",
      "inspanning",
      "wysilek",
    ]) {
      expect(effortWords, `EFFORT_WORDS should still list '${word}'`).toContain(`'${word}'`);
    }
  });

  it("keeps every ADVANCED_WORDS locale word", () => {
    const expression = buildThinkingTimeExpressionForTest();
    const advancedWords = expression.match(/const ADVANCED_WORDS = \[([\s\S]*?)\];/)?.[1];
    for (const word of [
      "advanced",
      "erweitert",
      "高级",
      "詳細設定",
      "詳細表示",
      "고급",
      "avanzado",
      "avancado",
      "avance",
    ]) {
      expect(advancedWords, `ADVANCED_WORDS should still list '${word}'`).toContain(`'${word}'`);
    }
  });

  it("infers target model kind with token matching", () => {
    expect(inferThinkingTargetModelKindForTest("gpt-5.5-pro")).toBe("pro");
    expect(inferThinkingTargetModelKindForTest("Thinking 5.5")).toBe("thinking");
    expect(inferThinkingTargetModelKindForTest("Instant")).toBe("instant");
    expect(inferThinkingTargetModelKindForTest("gpt-5.5")).toBeNull();
    expect(inferThinkingTargetModelKindForTest("profile")).toBeNull();
    expect(inferThinkingTargetModelKindForTest("prototype")).toBeNull();
    expect(inferThinkingTargetModelKindForTest("project")).toBeNull();
  });

  it("waits for the model button when current Pro effort rows render first", async () => {
    class FakeEventTarget {
      dispatchEvent(_event: unknown): boolean {
        return true;
      }
    }

    class FakeElement extends FakeEventTarget {
      constructor(
        public textContent: string,
        private readonly attributes: Readonly<Record<string, string>> = {},
        private readonly parent: FakeElement | null = null,
        private readonly onDispatch?: () => void,
      ) {
        super();
      }

      get parentElement(): FakeElement | null {
        return this.parent;
      }

      getAttribute(name: string): string | null {
        return this.attributes[name] ?? null;
      }

      querySelector(selector: string): FakeElement | null {
        if (selector.includes("data-model-picker-thinking-effort-menu-item")) {
          return this.attributes["aria-checked"] ? this : null;
        }
        return null;
      }

      querySelectorAll(_selector: string): FakeElement[] {
        return [];
      }

      closest(_selector: string): FakeElement | null {
        return this.parent;
      }

      matches(selector: string): boolean {
        return (
          selector.includes("__composer-pill") &&
          this.attributes.class?.includes("__composer-pill") === true
        );
      }

      getBoundingClientRect(): { width: number; height: number } {
        return { width: 24, height: 24 };
      }

      override dispatchEvent(event: unknown): boolean {
        this.onDispatch?.();
        return super.dispatchEvent(event);
      }
    }

    class FakeMouseEvent {
      constructor(
        public readonly type: string,
        public readonly init?: unknown,
      ) {}
    }

    let proClicks = 0;
    let thinkingClicks = 0;
    let now = 0;
    let modelButtonClicks = 0;
    let firstModelButtonClickAt: number | null = null;
    const modelButton = new FakeElement(
      "Extended",
      {
        "data-testid": "model-switcher-dropdown-button",
        "aria-expanded": "false",
      },
      null,
      () => {
        modelButtonClicks += 1;
        firstModelButtonClickAt ??= now;
      },
    );
    const unrelatedComposerPill = new FakeElement("Canvas", {
      class: "__composer-pill",
    });
    const thinkingRow = new FakeElement("", {
      "data-model-picker-thinking-effort-row": "true",
      "data-testid": "model-switcher-gpt-5-5-thinking-thinking-effort",
    });
    const thinkingTrailing = new FakeElement(
      "",
      {
        "data-model-picker-thinking-effort-action": "true",
        "data-testid": "model-switcher-gpt-5-5-thinking-thinking-effort",
      },
      thinkingRow,
      () => {
        thinkingClicks += 1;
      },
    );
    const proRow = new FakeElement("", {
      "data-model-picker-thinking-effort-row": "true",
      "data-testid": "model-switcher-gpt-5-5-pro-thinking-effort",
    });
    const proTrailing = new FakeElement(
      "",
      {
        "data-model-picker-thinking-effort-action": "true",
        "data-testid": "model-switcher-gpt-5-5-pro-thinking-effort",
      },
      proRow,
      () => {
        proClicks += 1;
      },
    );
    const documentStub = {
      body: new FakeElement(""),
      querySelector: (selector: string) =>
        selector.includes("model-switcher-dropdown-button") && now >= 1_000 ? modelButton : null,
      querySelectorAll: (selector: string) => {
        if (selector.includes("__composer-pill")) return [unrelatedComposerPill];
        return selector.includes("data-model-picker-thinking-effort-action")
          ? [thinkingTrailing, proTrailing]
          : [];
      },
      dispatchEvent: () => true,
    };
    const performanceStub = {
      now: () => {
        now += 500;
        return now;
      },
    };
    const expression = buildThinkingTimeExpressionForTest("extended", "gpt-5.5-pro");
    const windowStub = {
      PointerEvent: FakeMouseEvent,
      MouseEvent: FakeMouseEvent,
      Event: FakeMouseEvent,
    };
    const evaluate = new Function(
      "document",
      "performance",
      "setTimeout",
      "window",
      "EventTarget",
      "PointerEvent",
      "MouseEvent",
      "HTMLElement",
      `return ${expression};`,
    ) as (
      document: unknown,
      performance: unknown,
      setTimeout: unknown,
      window: unknown,
      EventTarget: unknown,
      PointerEvent: unknown,
      MouseEvent: unknown,
      HTMLElement: unknown,
    ) => Promise<unknown>;

    await expect(
      evaluate(
        documentStub,
        performanceStub,
        (callback: () => void) => callback(),
        windowStub,
        FakeEventTarget,
        FakeMouseEvent,
        FakeMouseEvent,
        FakeElement,
      ),
    ).resolves.toMatchObject({ status: "menu-not-found" });
    expect(modelButtonClicks).toBeGreaterThan(0);
    expect(firstModelButtonClickAt).not.toBeNull();
    expect(firstModelButtonClickAt ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(2_000);
    expect(proClicks).toBeGreaterThan(0);
    expect(thinkingClicks).toBe(0);
  });

  it("does not trust the model button label as Pro Extended effort proof", () => {
    const expression = buildThinkingTimeExpressionForTest("extended", "gpt-5.5-pro");
    expect(expression).not.toContain("const modelButtonLabel = normalize");
    expect(expression).not.toContain("hasToken(modelButtonLabel, 'extended')");
  });

  it("fails closed for any unconfirmed Pro Extended effort status", async () => {
    const statuses = [
      "chip-not-found",
      "menu-not-found",
      "option-not-found",
      "selection-unverified",
      "model-kind-not-found",
      "unknown-status",
      undefined,
    ] as const;

    for (const status of statuses) {
      const runtime = {
        evaluate: async () => ({
          result: {
            value:
              status === undefined
                ? undefined
                : status === "model-kind-not-found"
                  ? { status, modelKind: "pro" }
                  : { status },
          },
        }),
      };

      await expect(
        ensureThinkingTime(runtime as never, "extended", (() => {}) as never, "gpt-5.5-pro"),
      ).rejects.toThrow(/refusing to submit without confirmed Pro Extended/);
    }
  });

  it("fails closed when the current model is inferred as Pro", async () => {
    const runtime = {
      evaluate: async () => ({
        result: { value: { status: "selection-unverified", modelKind: "pro" } },
      }),
    };

    await expect(
      ensureThinkingTime(runtime as never, "extended", (() => {}) as never, null),
    ).rejects.toThrow(/refusing to submit without confirmed Pro Extended/);
  });

  it("keeps thinking effort best-effort when no target model kind is provided", async () => {
    const runtime = {
      evaluate: async () => ({
        result: { value: { status: "model-kind-not-found", modelKind: null } },
      }),
    };
    const logs: string[] = [];

    // Best-effort resolution still yields an evidence record, but one that
    // refuses to claim the tier was confirmed.
    await expect(
      ensureThinkingTime(
        runtime as never,
        "extended",
        ((message: string) => logs.push(message)) as never,
        null,
      ),
    ).resolves.toMatchObject({
      requestedLevel: "extended",
      status: "unverified",
      verified: false,
      strictFailClosed: false,
      source: "chatgpt-thinking-picker",
    });

    expect(logs.at(-1)).toContain("keeping the effort already selected in ChatGPT");
  });

  it("drives ChatGPT's new Intelligence effort picker for Pro Extended", () => {
    const expression = buildThinkingTimeExpressionForTest("extended", "gpt-5.5-pro");
    expect(expression).toContain("composer-intelligence-picker-content");
    expect(expression).toContain("matchesProExtended");
    expect(expression).toContain("INTELLIGENCE_WAIT_MS");
    expect(expression).toContain("menu?.querySelector?.(INTELLIGENCE_MENU_SELECTOR)");
    expect(expression).toContain("itemText === 'pro'");
    expect(expression).toContain("!document.querySelector(PRO_EFFORT_TRIGGER_SELECTOR)");
  });

  it("accepts checked Pro in GPT-5.6's wrapped Intelligence menu", async () => {
    class FakeEventTarget {
      dispatchEvent(_event: unknown): boolean {
        return true;
      }
    }
    class FakeElement extends FakeEventTarget {
      constructor(
        public textContent: string,
        private readonly attributes: Readonly<Record<string, string>> = {},
        private readonly children: FakeElement[] = [],
        private readonly nestedIntelligence: FakeElement | null = null,
        private readonly onDispatch?: () => void,
      ) {
        super();
      }
      getAttribute(name: string): string | null {
        return this.attributes[name] ?? null;
      }
      querySelector(selector: string): FakeElement | null {
        if (selector.includes("composer-intelligence-picker-content")) {
          return this.nestedIntelligence;
        }
        return null;
      }
      querySelectorAll(_selector: string): FakeElement[] {
        return this.children;
      }
      closest(_selector: string): FakeElement | null {
        return null;
      }
      matches(selector: string): boolean {
        return (
          selector.includes("__composer-pill") &&
          this.attributes.class?.includes("__composer-pill") === true
        );
      }
      focus(): void {}
      override dispatchEvent(event: unknown): boolean {
        this.onDispatch?.();
        return super.dispatchEvent(event);
      }
      getBoundingClientRect(): { width: number; height: number } {
        return { width: 144, height: 36 };
      }
    }
    class FakeMouseEvent {
      constructor(
        public readonly type: string,
        public readonly init?: unknown,
      ) {}
    }

    const proRadio = new FakeElement("Pro", {
      role: "menuitemradio",
      "aria-checked": "true",
      "data-state": "checked",
    });
    const effortItems = [
      new FakeElement("极速5.5", { role: "menuitemradio", "aria-checked": "false" }),
      new FakeElement("中", { role: "menuitemradio", "aria-checked": "false" }),
      new FakeElement("高", { role: "menuitemradio", "aria-checked": "false" }),
      new FakeElement("极高", { role: "menuitemradio", "aria-checked": "false" }),
      proRadio,
      new FakeElement("GPT-5.6 Sol", { role: "menuitem", "aria-haspopup": "menu" }),
    ];
    const intelligenceGroup = new FakeElement(
      "智能 极速5.5 中 高 极高 Pro GPT-5.6 Sol",
      { "data-testid": "composer-intelligence-picker-content", role: "group" },
      effortItems,
    );
    const outerMenu = new FakeElement(
      intelligenceGroup.textContent,
      { role: "menu" },
      effortItems,
      intelligenceGroup,
    );
    const modelButton = new FakeElement("Pro", {
      class: "__composer-pill",
      "aria-expanded": "true",
      "aria-haspopup": "menu",
    });
    const documentStub = {
      body: new FakeElement(""),
      querySelector: (selector: string) => {
        if (selector.includes("composer-intelligence-pro-thinking-effort-trigger")) return null;
        if (selector.includes("composer-intelligence-picker-content")) return intelligenceGroup;
        if (
          selector.includes("model-switcher-dropdown-button") ||
          selector.includes("__composer-pill")
        ) {
          return modelButton;
        }
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector.includes("__composer-pill")) return [modelButton];
        if (selector.includes('role="menu"') || selector.includes("data-radix")) {
          return [outerMenu];
        }
        return [];
      },
      dispatchEvent: () => true,
    };
    let now = 0;
    const performanceStub = { now: () => (now += 100) };
    const expression = buildThinkingTimeExpressionForTest("extended", "gpt-5.5-pro");
    const evaluate = new Function(
      "document",
      "performance",
      "setTimeout",
      "window",
      "EventTarget",
      "PointerEvent",
      "MouseEvent",
      "HTMLElement",
      `return ${expression};`,
    ) as (
      document: unknown,
      performance: unknown,
      setTimeout: unknown,
      window: unknown,
      EventTarget: unknown,
      PointerEvent: unknown,
      MouseEvent: unknown,
      HTMLElement: unknown,
    ) => Promise<unknown>;

    await expect(
      evaluate(
        documentStub,
        performanceStub,
        (callback: () => void) => callback(),
        { PointerEvent: FakeMouseEvent, MouseEvent: FakeMouseEvent, Event: FakeMouseEvent },
        FakeEventTarget,
        FakeMouseEvent,
        FakeMouseEvent,
        FakeElement,
      ),
    ).resolves.toEqual({ status: "already-selected", label: "Pro" });

    const solHeavyExpression = buildThinkingTimeExpressionForTest("heavy", "gpt-5.6-sol");
    const currentMenuItems = [
      new FakeElement("ModelGPT-5.6 Sol", { role: "menuitem", "aria-haspopup": "menu" }),
      new FakeElement("EffortPro", { role: "menuitem", "aria-haspopup": "menu" }),
    ];
    const currentIntelligenceGroup = new FakeElement(
      "ModelGPT-5.6 SolEffortPro",
      { "data-testid": "composer-intelligence-picker-content", role: "group" },
      currentMenuItems,
    );
    const currentOuterMenu = new FakeElement(
      currentIntelligenceGroup.textContent,
      { role: "menu" },
      currentMenuItems,
      currentIntelligenceGroup,
    );
    const proOnlyDocumentStub = {
      ...documentStub,
      querySelector: (selector: string) => {
        if (selector.includes("composer-intelligence-pro-thinking-effort-trigger")) return null;
        if (selector.includes("composer-intelligence-picker-content")) {
          return currentIntelligenceGroup;
        }
        if (
          selector.includes("model-switcher-dropdown-button") ||
          selector.includes("__composer-pill")
        ) {
          return modelButton;
        }
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector.includes("__composer-pill")) return [modelButton];
        if (selector.includes('role="menu"') || selector.includes("data-radix")) {
          return [currentOuterMenu];
        }
        return [];
      },
    };
    const evaluateSolHeavy = new Function(
      "document",
      "performance",
      "setTimeout",
      "window",
      "EventTarget",
      "PointerEvent",
      "MouseEvent",
      "HTMLElement",
      `return ${solHeavyExpression};`,
    ) as typeof evaluate;

    await expect(
      evaluateSolHeavy(
        proOnlyDocumentStub,
        performanceStub,
        (callback: () => void) => callback(),
        { PointerEvent: FakeMouseEvent, MouseEvent: FakeMouseEvent, Event: FakeMouseEvent },
        FakeEventTarget,
        FakeMouseEvent,
        FakeMouseEvent,
        FakeElement,
      ),
    ).resolves.toEqual({ status: "already-selected", label: "Pro" });

    const proAttributes: Record<string, string> = {
      role: "menuitemradio",
      "aria-checked": "false",
      "data-state": "unchecked",
    };
    const selectablePro = new FakeElement("Pro", proAttributes, [], null, () => {
      proAttributes["aria-checked"] = "true";
      proAttributes["data-state"] = "checked";
    });
    const selectableItems = [
      selectablePro,
      new FakeElement("GPT-5.6 Sol", { role: "menuitem", "aria-haspopup": "menu" }),
    ];
    const selectableGroup = new FakeElement(
      "Pro GPT-5.6 Sol",
      { "data-testid": "composer-intelligence-picker-content", role: "group" },
      selectableItems,
    );
    const selectableMenu = new FakeElement(
      selectableGroup.textContent,
      { role: "menu" },
      selectableItems,
      selectableGroup,
    );
    const solModelButton = new FakeElement("Extra High", {
      class: "__composer-pill",
      "aria-expanded": "true",
      "aria-haspopup": "menu",
    });
    const selectableDocumentStub = {
      ...documentStub,
      querySelector: (selector: string) => {
        if (selector.includes("composer-intelligence-pro-thinking-effort-trigger")) return null;
        if (selector.includes("composer-intelligence-picker-content")) return selectableGroup;
        if (
          selector.includes("model-switcher-dropdown-button") ||
          selector.includes("__composer-pill")
        ) {
          return solModelButton;
        }
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector.includes("__composer-pill")) return [solModelButton];
        if (selector.includes('role="menu"') || selector.includes("data-radix")) {
          return [selectableMenu];
        }
        return [];
      },
    };

    await expect(
      evaluateSolHeavy(
        selectableDocumentStub,
        performanceStub,
        (callback: () => void) => callback(),
        { PointerEvent: FakeMouseEvent, MouseEvent: FakeMouseEvent, Event: FakeMouseEvent },
        FakeEventTarget,
        FakeMouseEvent,
        FakeMouseEvent,
        FakeElement,
      ),
      // No heavy label in the menu: keep whatever is selected instead of switching to Pro.
    ).resolves.toMatchObject({ status: "option-not-found" });

    const competingProAttributes: Record<string, string> = {
      role: "menuitemradio",
      "aria-checked": "false",
      "data-state": "unchecked",
    };
    const competingPro = new FakeElement("Pro", competingProAttributes, [], null, () => {
      competingProAttributes["aria-checked"] = "true";
      competingProAttributes["data-state"] = "checked";
    });
    const competingItems = [
      new FakeElement("Extra High", {
        role: "menuitemradio",
        "aria-checked": "false",
        "data-state": "unchecked",
      }),
      competingPro,
      new FakeElement("GPT-5.6 Sol", { role: "menuitem", "aria-haspopup": "menu" }),
    ];
    const competingGroup = new FakeElement(
      "Extra High Pro GPT-5.6 Sol",
      { "data-testid": "composer-intelligence-picker-content", role: "group" },
      competingItems,
    );
    const competingMenu = new FakeElement(
      competingGroup.textContent,
      { role: "menu" },
      competingItems,
      competingGroup,
    );
    const competingDocumentStub = {
      ...selectableDocumentStub,
      querySelector: (selector: string) => {
        if (selector.includes("composer-intelligence-pro-thinking-effort-trigger")) return null;
        if (selector.includes("composer-intelligence-picker-content")) return competingGroup;
        if (
          selector.includes("model-switcher-dropdown-button") ||
          selector.includes("__composer-pill")
        ) {
          return solModelButton;
        }
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector.includes("__composer-pill")) return [solModelButton];
        if (selector.includes('role="menu"') || selector.includes("data-radix")) {
          return [competingMenu];
        }
        return [];
      },
    };

    await expect(
      evaluateSolHeavy(
        competingDocumentStub,
        performanceStub,
        (callback: () => void) => callback(),
        { PointerEvent: FakeMouseEvent, MouseEvent: FakeMouseEvent, Event: FakeMouseEvent },
        FakeEventTarget,
        FakeMouseEvent,
        FakeMouseEvent,
        FakeElement,
      ),
      // Extra High is not a heavy label either, so Pro must not be hijacked.
    ).resolves.toMatchObject({ status: "option-not-found" });

    const extraHighAttributes: Record<string, string> = {
      role: "menuitemradio",
      "aria-checked": "false",
      "data-state": "unchecked",
    };
    const selectableExtraHigh = new FakeElement("Extra High", extraHighAttributes, [], null, () => {
      extraHighAttributes["aria-checked"] = "true";
      extraHighAttributes["data-state"] = "checked";
    });
    const extraHighItems = [
      selectableExtraHigh,
      new FakeElement("Pro", {
        role: "menuitemradio",
        "aria-checked": "false",
        "data-state": "unchecked",
      }),
      new FakeElement("GPT-5.6 Sol", { role: "menuitem", "aria-haspopup": "menu" }),
    ];
    const extraHighGroup = new FakeElement(
      "Extra High Pro GPT-5.6 Sol",
      { "data-testid": "composer-intelligence-picker-content", role: "group" },
      extraHighItems,
    );
    const extraHighMenu = new FakeElement(
      extraHighGroup.textContent,
      { role: "menu" },
      extraHighItems,
      extraHighGroup,
    );
    const mediumPill = new FakeElement("High", {
      class: "__composer-pill",
      "aria-expanded": "true",
      "aria-haspopup": "menu",
    });
    const extraHighDocumentStub = {
      ...documentStub,
      querySelector: (selector: string) => {
        if (selector.includes("composer-intelligence-pro-thinking-effort-trigger")) return null;
        if (selector.includes("composer-intelligence-picker-content")) return extraHighGroup;
        if (
          selector.includes("model-switcher-dropdown-button") ||
          selector.includes("__composer-pill")
        ) {
          return mediumPill;
        }
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector.includes("__composer-pill")) return [mediumPill];
        if (selector.includes('role="menu"') || selector.includes("data-radix")) {
          return [extraHighMenu];
        }
        return [];
      },
    };
    const evaluateSolExtraHigh = new Function(
      "document",
      "performance",
      "setTimeout",
      "window",
      "EventTarget",
      "PointerEvent",
      "MouseEvent",
      "HTMLElement",
      `return ${buildThinkingTimeExpressionForTest("extra-high", "gpt-5.6-sol")};`,
    ) as typeof evaluate;

    await expect(
      evaluateSolExtraHigh(
        extraHighDocumentStub,
        performanceStub,
        (callback: () => void) => callback(),
        { PointerEvent: FakeMouseEvent, MouseEvent: FakeMouseEvent, Event: FakeMouseEvent },
        FakeEventTarget,
        FakeMouseEvent,
        FakeMouseEvent,
        FakeElement,
      ),
    ).resolves.toEqual({ status: "switched", label: "Extra High" });

    const alreadyExtraHighPill = new FakeElement("Extra High", {
      class: "__composer-pill",
      "aria-expanded": "false",
      "aria-haspopup": "menu",
    });
    const alreadyExtraHighItems = [
      new FakeElement("Extra High", {
        role: "menuitemradio",
        "aria-checked": "true",
        "data-state": "checked",
      }),
      new FakeElement("Pro", {
        role: "menuitemradio",
        "aria-checked": "false",
        "data-state": "unchecked",
      }),
      new FakeElement("GPT-5.6 Sol", { role: "menuitem", "aria-haspopup": "menu" }),
    ];
    const alreadyExtraHighGroup = new FakeElement(
      "Extra High Pro GPT-5.6 Sol",
      { "data-testid": "composer-intelligence-picker-content", role: "group" },
      alreadyExtraHighItems,
    );
    const alreadyExtraHighMenu = new FakeElement(
      alreadyExtraHighGroup.textContent,
      { role: "menu" },
      alreadyExtraHighItems,
      alreadyExtraHighGroup,
    );
    const alreadyExtraHighDocumentStub = {
      ...documentStub,
      querySelector: (selector: string) => {
        if (selector.includes("composer-intelligence-pro-thinking-effort-trigger")) return null;
        if (selector.includes("composer-intelligence-picker-content")) {
          return alreadyExtraHighGroup;
        }
        if (
          selector.includes("model-switcher-dropdown-button") ||
          selector.includes("__composer-pill")
        ) {
          return alreadyExtraHighPill;
        }
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector.includes("__composer-pill")) return [alreadyExtraHighPill];
        if (selector.includes('role="menu"') || selector.includes("data-radix")) {
          return [alreadyExtraHighMenu];
        }
        return [];
      },
    };

    await expect(
      evaluateSolExtraHigh(
        alreadyExtraHighDocumentStub,
        performanceStub,
        (callback: () => void) => callback(),
        { PointerEvent: FakeMouseEvent, MouseEvent: FakeMouseEvent, Event: FakeMouseEvent },
        FakeEventTarget,
        FakeMouseEvent,
        FakeMouseEvent,
        FakeElement,
      ),
    ).resolves.toEqual({ status: "already-selected", label: "Extra High" });
  });

  it("selects exact Chinese Intelligence tiers without prefix collisions", async () => {
    class FakeEventTarget {
      dispatchEvent(_event: unknown): boolean {
        return true;
      }
    }
    class FakeElement extends FakeEventTarget {
      constructor(
        public textContent: string,
        private readonly attributes: Record<string, string> = {},
        private readonly children: FakeElement[] = [],
        private readonly nestedIntelligence: FakeElement | null = null,
        private readonly onDispatch?: () => void,
      ) {
        super();
      }
      getAttribute(name: string): string | null {
        return this.attributes[name] ?? null;
      }
      setAttribute(name: string, value: string): void {
        this.attributes[name] = value;
      }
      querySelector(selector: string): FakeElement | null {
        if (selector.includes("composer-intelligence-picker-content")) {
          return this.nestedIntelligence;
        }
        return null;
      }
      querySelectorAll(_selector: string): FakeElement[] {
        return this.children;
      }
      closest(_selector: string): FakeElement | null {
        return null;
      }
      matches(selector: string): boolean {
        return (
          selector.includes("__composer-pill") &&
          this.attributes.class?.includes("__composer-pill") === true
        );
      }
      focus(): void {}
      getBoundingClientRect(): { width: number; height: number } {
        return { width: 144, height: 36 };
      }
      override dispatchEvent(event: unknown): boolean {
        this.onDispatch?.();
        return super.dispatchEvent(event);
      }
    }
    class FakeMouseEvent {
      constructor(
        public readonly type: string,
        public readonly init?: unknown,
      ) {}
    }

    const cases: Array<{
      level: "light" | "standard" | "extended" | "extra-high" | "heavy";
      label: string;
      reverseAmbiguousPair?: boolean;
      omitExtraHigh?: boolean;
    }> = [
      { level: "light", label: "极速5.5" },
      { level: "standard", label: "中" },
      { level: "extended", label: "高", reverseAmbiguousPair: true },
      { level: "extra-high", label: "极高" },
      { level: "extra-high", label: "极高", reverseAmbiguousPair: true },
      { level: "extra-high", label: "高", omitExtraHigh: true },
    ];

    for (const testCase of cases) {
      let clickedLabel: string | null = null;
      let unrelatedPillClicks = 0;
      const proRadio = new FakeElement("Pro 深度模式", {
        role: "menuitemradio",
        "aria-checked": "true",
        "data-state": "checked",
      });
      const makeRadio = (label: string) => {
        const radio = new FakeElement(
          label,
          { role: "menuitemradio", "aria-checked": "false", "data-state": "unchecked" },
          [],
          null,
          () => {
            clickedLabel = label;
            radio.setAttribute("aria-checked", "true");
            radio.setAttribute("data-state", "checked");
            proRadio.setAttribute("aria-checked", "false");
            proRadio.setAttribute("data-state", "unchecked");
          },
        );
        return radio;
      };
      const instant = makeRadio("极速5.5");
      const medium = makeRadio("中");
      const high = makeRadio("高");
      const extraHigh = makeRadio("极高");
      const ambiguousPair = testCase.omitExtraHigh
        ? [high]
        : testCase.reverseAmbiguousPair
          ? [extraHigh, high]
          : [high, extraHigh];
      const orderedEfforts = [instant, medium, ...ambiguousPair];
      const proEfforts = testCase.level === "heavy" ? [] : [proRadio];
      const effortItems = [
        ...orderedEfforts,
        ...proEfforts,
        new FakeElement("GPT-5.6 Sol", { role: "menuitem", "aria-haspopup": "menu" }),
      ];
      const intelligenceGroup = new FakeElement(
        `智能 ${orderedEfforts.map((item) => item.textContent).join(" ")} ${proEfforts.map((item) => item.textContent).join(" ")} GPT-5.6 Sol`,
        { "data-testid": "composer-intelligence-picker-content", role: "group" },
        effortItems,
      );
      const outerMenu = new FakeElement(
        intelligenceGroup.textContent,
        { role: "menu" },
        effortItems,
        intelligenceGroup,
      );
      const modelButton = new FakeElement("Pro", {
        class: "__composer-pill",
        "aria-expanded": "true",
        "aria-haspopup": "menu",
      });
      const unrelatedPill = new FakeElement(
        "Canvas",
        { class: "__composer-pill" },
        [],
        null,
        () => {
          unrelatedPillClicks += 1;
        },
      );
      const documentStub = {
        body: new FakeElement(""),
        querySelector: (selector: string) => {
          if (selector.includes("composer-intelligence-pro-thinking-effort-trigger")) return null;
          if (selector.includes("composer-intelligence-picker-content")) return intelligenceGroup;
          if (
            selector.includes("model-switcher-dropdown-button") ||
            selector.includes("__composer-pill")
          ) {
            return modelButton;
          }
          return null;
        },
        querySelectorAll: (selector: string) => {
          if (selector.includes("__composer-pill")) return [unrelatedPill, modelButton];
          if (selector.includes('role="menu"') || selector.includes("data-radix")) {
            return [outerMenu];
          }
          return [];
        },
        dispatchEvent: () => true,
      };
      let now = 0;
      const performanceStub = { now: () => (now += 100) };
      const expression = buildThinkingTimeExpressionForTest(testCase.level, "GPT-5.6 Sol");
      const evaluate = new Function(
        "document",
        "performance",
        "setTimeout",
        "window",
        "EventTarget",
        "PointerEvent",
        "MouseEvent",
        "HTMLElement",
        `return ${expression};`,
      ) as (
        document: unknown,
        performance: unknown,
        setTimeout: unknown,
        window: unknown,
        EventTarget: unknown,
        PointerEvent: unknown,
        MouseEvent: unknown,
        HTMLElement: unknown,
      ) => Promise<unknown>;

      await expect(
        evaluate(
          documentStub,
          performanceStub,
          (callback: () => void) => callback(),
          { PointerEvent: FakeMouseEvent, MouseEvent: FakeMouseEvent, Event: FakeMouseEvent },
          FakeEventTarget,
          FakeMouseEvent,
          FakeMouseEvent,
          FakeElement,
        ),
      ).resolves.toEqual({ status: "switched", label: testCase.label });
      expect(clickedLabel).toBe(testCase.label);
      expect(unrelatedPillClicks).toBe(0);
    }
  });

  it("selects German Intelligence tiers and keeps Hoch distinct from Sehr hoch", async () => {
    class FakeEventTarget {
      dispatchEvent(_event: unknown): boolean {
        return true;
      }
    }
    class FakeElement extends FakeEventTarget {
      constructor(
        public textContent: string,
        private readonly attributes: Record<string, string> = {},
        private readonly children: FakeElement[] = [],
        private readonly nestedIntelligence: FakeElement | null = null,
        private readonly onDispatch?: () => void,
      ) {
        super();
      }
      getAttribute(name: string): string | null {
        return this.attributes[name] ?? null;
      }
      setAttribute(name: string, value: string): void {
        this.attributes[name] = value;
      }
      querySelector(selector: string): FakeElement | null {
        return selector.includes("composer-intelligence-picker-content")
          ? this.nestedIntelligence
          : null;
      }
      querySelectorAll(_selector: string): FakeElement[] {
        return this.children;
      }
      closest(_selector: string): FakeElement | null {
        return null;
      }
      matches(selector: string): boolean {
        return (
          selector.includes("__composer-pill") &&
          this.attributes.class?.includes("__composer-pill") === true
        );
      }
      focus(): void {}
      getBoundingClientRect(): { width: number; height: number } {
        return { width: 144, height: 36 };
      }
      override dispatchEvent(event: unknown): boolean {
        this.onDispatch?.();
        return super.dispatchEvent(event);
      }
    }
    class FakeMouseEvent {
      constructor(
        public readonly type: string,
        public readonly init?: unknown,
      ) {}
    }

    const GERMAN_TIERS = ["Sofort", "Mittel", "Hoch", "Sehr hoch"];
    const cases: Array<{ level: ThinkingTimeLevel; label: string | null; tiers: string[] }> = [
      { level: "light", label: "Sofort", tiers: GERMAN_TIERS },
      { level: "standard", label: "Mittel", tiers: GERMAN_TIERS },
      { level: "extended", label: "Hoch", tiers: GERMAN_TIERS },
      { level: "extra-high", label: "Sehr hoch", tiers: GERMAN_TIERS },
      // Sehr hoch must never satisfy `extended`, even when it is the only high tier.
      { level: "extended", label: null, tiers: ["Sofort", "Mittel", "Sehr hoch"] },
      // ...nor may Hoch satisfy `extra-high` when Sehr hoch is absent.
      { level: "extra-high", label: null, tiers: ["Sofort", "Mittel", "Hoch"] },
      // Row descriptions must not decide the tier: "sehr" inside Hoch's description
      // may not disqualify it, and "Hochladen" may not stand in for Hoch.
      {
        level: "extended",
        label: "Hoch – für sehr komplexe Aufgaben",
        tiers: ["Sofort", "Mittel", "Hoch – für sehr komplexe Aufgaben", "Sehr hoch"],
      },
      { level: "extended", label: null, tiers: ["Sofort", "Mittel", "Hochladen"] },
      {
        level: "standard",
        label: "Mittel – ausgewogene Denkdauer",
        tiers: ["Sofort", "Mittel – ausgewogene Denkdauer", "Hoch", "Sehr hoch"],
      },
      { level: "standard", label: null, tiers: ["Sofort", "Ermitteln", "Hoch"] },
    ];

    for (const testCase of cases) {
      let clickedLabel: string | null = null;
      const makeRadio = (label: string) => {
        const radio = new FakeElement(
          label,
          { role: "menuitemradio", "aria-checked": "false", "data-state": "unchecked" },
          [],
          null,
          () => {
            clickedLabel = label;
            radio.setAttribute("aria-checked", "true");
            radio.setAttribute("data-state", "checked");
          },
        );
        return radio;
      };
      const effortItems = [
        ...testCase.tiers.map(makeRadio),
        new FakeElement("Pro", {
          role: "menuitemradio",
          "aria-checked": "false",
          "data-state": "unchecked",
        }),
        new FakeElement("GPT-5.6", { role: "menuitem", "aria-haspopup": "menu" }),
      ];
      const intelligenceGroup = new FakeElement(
        `Intelligenz ${effortItems.map((item) => item.textContent).join(" ")}`,
        { "data-testid": "composer-intelligence-picker-content", role: "group" },
        effortItems,
      );
      const outerMenu = new FakeElement(
        intelligenceGroup.textContent,
        { role: "menu" },
        effortItems,
        intelligenceGroup,
      );
      const modelButton = new FakeElement("Hoch", {
        class: "__composer-pill",
        "aria-expanded": "true",
        "aria-haspopup": "menu",
      });
      const documentStub = {
        body: new FakeElement(""),
        querySelector: (selector: string) => {
          if (selector.includes("composer-intelligence-pro-thinking-effort-trigger")) return null;
          if (selector.includes("composer-intelligence-picker-content")) return intelligenceGroup;
          if (
            selector.includes("model-switcher-dropdown-button") ||
            selector.includes("__composer-pill")
          ) {
            return modelButton;
          }
          return null;
        },
        querySelectorAll: (selector: string) => {
          if (selector.includes("__composer-pill")) return [modelButton];
          if (selector.includes('role="menu"') || selector.includes("data-radix")) {
            return [outerMenu];
          }
          return [];
        },
        dispatchEvent: () => true,
      };
      let now = 0;
      const performanceStub = { now: () => (now += 100) };
      const evaluate = new Function(
        "document",
        "performance",
        "setTimeout",
        "window",
        "EventTarget",
        "PointerEvent",
        "MouseEvent",
        "HTMLElement",
        `return ${buildThinkingTimeExpressionForTest(testCase.level, "GPT-5.6")};`,
      ) as (...args: unknown[]) => Promise<unknown>;

      const result = (await evaluate(
        documentStub,
        performanceStub,
        (callback: () => void) => callback(),
        { PointerEvent: FakeMouseEvent, MouseEvent: FakeMouseEvent, Event: FakeMouseEvent },
        FakeEventTarget,
        FakeMouseEvent,
        FakeMouseEvent,
        FakeElement,
      )) as { status: string; label?: string | null };
      if (testCase.label === null) {
        expect(result.status).toBe("option-not-found");
        expect(clickedLabel).toBeNull();
      } else {
        expect(result.status).toBe("switched");
        expect(result.label).toBe(testCase.label);
        expect(clickedLabel).toBe(testCase.label);
      }
    }
  });

  it("selects Extended from the current standalone Pro composer pill", async () => {
    class FakeEventTarget {
      dispatchEvent(_event: unknown): boolean {
        return true;
      }
    }
    class FakeElement extends FakeEventTarget {
      constructor(
        public textContent: string,
        private readonly attributes: Record<string, string> = {},
        private readonly children: FakeElement[] = [],
        private readonly onDispatch?: () => void,
      ) {
        super();
      }
      getAttribute(name: string): string | null {
        return this.attributes[name] ?? null;
      }
      setAttribute(name: string, value: string): void {
        this.attributes[name] = value;
      }
      querySelector(_selector: string): FakeElement | null {
        return null;
      }
      querySelectorAll(selector: string): FakeElement[] {
        return selector.includes("menuitem") || selector === "button" ? this.children : [];
      }
      closest(_selector: string): FakeElement | null {
        return null;
      }
      matches(selector: string): boolean {
        return selector === "button.__composer-pill" && this.attributes.class === "__composer-pill";
      }
      contains(_node: unknown): boolean {
        return false;
      }
      getBoundingClientRect(): { width: number; height: number } {
        return { width: 144, height: 36 };
      }
      override dispatchEvent(event: unknown): boolean {
        this.onDispatch?.();
        return super.dispatchEvent(event);
      }
    }
    class FakeMouseEvent {
      constructor(
        public readonly type: string,
        public readonly init?: unknown,
      ) {}
    }

    const proPill = new FakeElement(
      "Pro",
      {
        class: "__composer-pill",
        "aria-controls": "pro-effort-menu",
        "aria-expanded": "false",
        "aria-haspopup": "menu",
      },
      [],
      () => proPill.setAttribute("aria-expanded", "true"),
    );
    const standard = new FakeElement("Standard", {
      role: "menuitemradio",
      "aria-checked": "true",
      "data-state": "checked",
    });
    const extended = new FakeElement(
      "Extended",
      {
        role: "menuitemradio",
        "aria-checked": "false",
        "data-state": "unchecked",
      },
      [],
      () => {
        standard.setAttribute("aria-checked", "false");
        standard.setAttribute("data-state", "unchecked");
        extended.setAttribute("aria-checked", "true");
        extended.setAttribute("data-state", "checked");
        proPill.setAttribute("aria-expanded", "false");
      },
    );
    const effortMenu = new FakeElement(
      "Pro thinking effort Standard Extended",
      { role: "menu", "data-state": "open" },
      [standard, extended],
    );
    const documentStub = {
      body: new FakeElement(""),
      querySelector: (_selector: string) => null,
      querySelectorAll: (selector: string) => {
        if (selector.includes("form button.__composer-pill")) return [proPill];
        if (selector.includes("composer-footer-actions")) return [proPill];
        if (selector.includes("__composer-pill-composite")) return [proPill];
        if (selector.includes('[role="menu"]')) {
          return proPill.getAttribute("aria-expanded") === "true" ? [effortMenu] : [];
        }
        return [];
      },
      getElementById: (id: string) =>
        id === "pro-effort-menu" && proPill.getAttribute("aria-expanded") === "true"
          ? effortMenu
          : null,
      dispatchEvent: () => true,
    };
    let now = 0;
    const expression = buildThinkingTimeExpressionForTest("extended", "gpt-5.5-pro");
    const evaluate = new Function(
      "document",
      "performance",
      "setTimeout",
      "window",
      "EventTarget",
      "PointerEvent",
      "MouseEvent",
      "HTMLElement",
      `return ${expression};`,
    ) as (
      document: unknown,
      performance: unknown,
      setTimeout: unknown,
      window: unknown,
      EventTarget: unknown,
      PointerEvent: unknown,
      MouseEvent: unknown,
      HTMLElement: unknown,
    ) => Promise<unknown>;

    await expect(
      evaluate(
        documentStub,
        { now: () => (now += 100) },
        (callback: () => void) => callback(),
        { PointerEvent: FakeMouseEvent, MouseEvent: FakeMouseEvent, Event: FakeMouseEvent },
        FakeEventTarget,
        FakeMouseEvent,
        FakeMouseEvent,
        FakeElement,
      ),
    ).resolves.toEqual({ status: "switched", label: "Extended" });
    expect(extended.getAttribute("aria-checked")).toBe("true");
  });

  it("selects Standard from the current standalone Pro composer pill", async () => {
    class FakeEventTarget {
      dispatchEvent(_event: unknown): boolean {
        return true;
      }
    }
    class FakeElement extends FakeEventTarget {
      constructor(
        public textContent: string,
        private readonly attributes: Record<string, string> = {},
        private readonly children: FakeElement[] = [],
        private readonly onDispatch?: () => void,
      ) {
        super();
      }
      getAttribute(name: string): string | null {
        return this.attributes[name] ?? null;
      }
      setAttribute(name: string, value: string): void {
        this.attributes[name] = value;
      }
      querySelector(_selector: string): FakeElement | null {
        return null;
      }
      querySelectorAll(selector: string): FakeElement[] {
        return selector.includes("menuitem") || selector === "button" ? this.children : [];
      }
      closest(_selector: string): FakeElement | null {
        return null;
      }
      matches(selector: string): boolean {
        return selector === "button.__composer-pill" && this.attributes.class === "__composer-pill";
      }
      contains(_node: unknown): boolean {
        return false;
      }
      getBoundingClientRect(): { width: number; height: number } {
        return { width: 144, height: 36 };
      }
      override dispatchEvent(event: unknown): boolean {
        this.onDispatch?.();
        return super.dispatchEvent(event);
      }
    }
    class FakeMouseEvent {
      constructor(
        public readonly type: string,
        public readonly init?: unknown,
      ) {}
    }

    const proPill = new FakeElement(
      "Pro",
      {
        class: "__composer-pill",
        "aria-controls": "pro-effort-menu",
        "aria-expanded": "false",
        "aria-haspopup": "menu",
      },
      [],
      () => proPill.setAttribute("aria-expanded", "true"),
    );
    const standard = new FakeElement(
      "Standard",
      {
        role: "menuitemradio",
        "aria-checked": "false",
        "data-state": "unchecked",
      },
      [],
      () => {
        standard.setAttribute("aria-checked", "true");
        standard.setAttribute("data-state", "checked");
        extended.setAttribute("aria-checked", "false");
        extended.setAttribute("data-state", "unchecked");
        proPill.setAttribute("aria-expanded", "false");
      },
    );
    const extended = new FakeElement("Extended", {
      role: "menuitemradio",
      "aria-checked": "true",
      "data-state": "checked",
    });
    const effortMenu = new FakeElement(
      "Pro thinking effort Standard Extended",
      { role: "menu", "data-state": "open" },
      [standard, extended],
    );
    const documentStub = {
      body: new FakeElement(""),
      querySelector: (_selector: string) => null,
      querySelectorAll: (selector: string) => {
        if (selector.includes("form button.__composer-pill")) return [proPill];
        if (selector.includes("composer-footer-actions")) return [proPill];
        if (selector.includes("__composer-pill-composite")) return [proPill];
        if (selector.includes('[role="menu"]')) {
          return proPill.getAttribute("aria-expanded") === "true" ? [effortMenu] : [];
        }
        return [];
      },
      getElementById: (id: string) =>
        id === "pro-effort-menu" && proPill.getAttribute("aria-expanded") === "true"
          ? effortMenu
          : null,
      dispatchEvent: () => true,
    };
    let now = 0;
    const expression = buildThinkingTimeExpressionForTest("standard", "gpt-5.5-pro");
    const evaluate = new Function(
      "document",
      "performance",
      "setTimeout",
      "window",
      "EventTarget",
      "PointerEvent",
      "MouseEvent",
      "HTMLElement",
      `return ${expression};`,
    ) as (
      document: unknown,
      performance: unknown,
      setTimeout: unknown,
      window: unknown,
      EventTarget: unknown,
      PointerEvent: unknown,
      MouseEvent: unknown,
      HTMLElement: unknown,
    ) => Promise<unknown>;

    await expect(
      evaluate(
        documentStub,
        { now: () => (now += 100) },
        (callback: () => void) => callback(),
        { PointerEvent: FakeMouseEvent, MouseEvent: FakeMouseEvent, Event: FakeMouseEvent },
        FakeEventTarget,
        FakeMouseEvent,
        FakeMouseEvent,
        FakeElement,
      ),
    ).resolves.toEqual({ status: "switched", label: "Standard" });
    expect(standard.getAttribute("aria-checked")).toBe("true");
  });

  it("waits for a delayed Intelligence pill when its model button and menu appear first", async () => {
    class FakeEventTarget {
      dispatchEvent(_event: unknown): boolean {
        return true;
      }
    }
    class FakeElement extends FakeEventTarget {
      constructor(
        public textContent: string,
        private readonly attributes: Record<string, string> = {},
        private readonly children: FakeElement[] = [],
        private readonly onDispatch?: () => void,
      ) {
        super();
      }
      getAttribute(name: string): string | null {
        return this.attributes[name] ?? null;
      }
      setAttribute(name: string, value: string): void {
        this.attributes[name] = value;
      }
      querySelector(_selector: string): FakeElement | null {
        return null;
      }
      querySelectorAll(selector: string): FakeElement[] {
        return selector.includes("menuitem") || selector === "button" ? this.children : [];
      }
      closest(_selector: string): FakeElement | null {
        return null;
      }
      matches(selector: string): boolean {
        return selector.includes("__composer-pill") && this.attributes.class === "__composer-pill";
      }
      contains(_node: unknown): boolean {
        return false;
      }
      getBoundingClientRect(): { width: number; height: number } {
        return { width: 144, height: 36 };
      }
      override dispatchEvent(event: unknown): boolean {
        this.onDispatch?.();
        return super.dispatchEvent(event);
      }
    }
    class FakeMouseEvent {
      constructor(
        public readonly type: string,
        public readonly init?: unknown,
      ) {}
    }

    let pillVisible = false;
    let modelButtonClicks = 0;
    const modelButton = new FakeElement(
      "Thinking",
      {
        "data-testid": "model-switcher-dropdown-button",
        "aria-expanded": "false",
        "aria-haspopup": "menu",
      },
      [],
      () => {
        modelButtonClicks += 1;
      },
    );
    const intelligencePill = new FakeElement(
      "Medium",
      {
        class: "__composer-pill",
        "aria-controls": "intelligence-menu",
        "aria-expanded": "false",
        "aria-haspopup": "menu",
      },
      [],
      () => intelligencePill.setAttribute("aria-expanded", "true"),
    );
    const medium = new FakeElement("Medium", {
      role: "menuitemradio",
      "aria-checked": "true",
      "data-state": "checked",
    });
    const extraHigh = new FakeElement(
      "Extra High",
      {
        role: "menuitemradio",
        "aria-checked": "false",
        "data-state": "unchecked",
      },
      [],
      () => {
        medium.setAttribute("aria-checked", "false");
        medium.setAttribute("data-state", "unchecked");
        extraHigh.setAttribute("aria-checked", "true");
        extraHigh.setAttribute("data-state", "checked");
        intelligencePill.textContent = "Extra High";
        intelligencePill.setAttribute("aria-expanded", "false");
      },
    );
    const effortMenu = new FakeElement(
      "Intelligence Instant Medium High Extra High",
      { role: "menu", "data-state": "open" },
      [
        new FakeElement("Instant", { role: "menuitemradio", "aria-checked": "false" }),
        medium,
        new FakeElement("High", { role: "menuitemradio", "aria-checked": "false" }),
        extraHigh,
      ],
    );
    const documentStub = {
      body: new FakeElement(""),
      querySelector: (selector: string) => {
        if (selector.includes("model-switcher-dropdown-button")) return modelButton;
        if (selector === '[data-testid="composer-intelligence-picker-content"]') return effortMenu;
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (
          selector.includes("form button.__composer-pill") ||
          selector.includes("composer-footer-actions") ||
          selector.includes("__composer-pill-composite")
        ) {
          return pillVisible ? [intelligencePill] : [];
        }
        if (selector.includes('[role="menu"]')) {
          return intelligencePill.getAttribute("aria-expanded") === "true" ? [effortMenu] : [];
        }
        return [];
      },
      getElementById: (id: string) =>
        id === "intelligence-menu" && intelligencePill.getAttribute("aria-expanded") === "true"
          ? effortMenu
          : null,
      dispatchEvent: () => true,
    };
    for (const targetModel of [null, "gpt-5.5"] as const) {
      pillVisible = false;
      modelButtonClicks = 0;
      intelligencePill.textContent = "Medium";
      intelligencePill.setAttribute("aria-expanded", "false");
      medium.setAttribute("aria-checked", "true");
      medium.setAttribute("data-state", "checked");
      extraHigh.setAttribute("aria-checked", "false");
      extraHigh.setAttribute("data-state", "unchecked");
      let now = 0;
      let timers = 0;
      const expression = buildThinkingTimeExpressionForTest("extra-high", targetModel);
      const evaluate = new Function(
        "document",
        "performance",
        "setTimeout",
        "window",
        "EventTarget",
        "PointerEvent",
        "MouseEvent",
        "HTMLElement",
        `return ${expression};`,
      ) as (
        document: unknown,
        performance: unknown,
        setTimeout: unknown,
        window: unknown,
        EventTarget: unknown,
        PointerEvent: unknown,
        MouseEvent: unknown,
        HTMLElement: unknown,
      ) => Promise<unknown>;

      await expect(
        evaluate(
          documentStub,
          { now: () => (now += 100) },
          (callback: () => void) => {
            timers += 1;
            if (timers >= 40) pillVisible = true;
            callback();
          },
          { PointerEvent: FakeMouseEvent, MouseEvent: FakeMouseEvent, Event: FakeMouseEvent },
          FakeEventTarget,
          FakeMouseEvent,
          FakeMouseEvent,
          FakeElement,
        ),
      ).resolves.toEqual({ status: "switched", label: "Extra High" });
      expect(intelligencePill.textContent).toBe("Extra High");
      expect(modelButtonClicks).toBeGreaterThan(0);
    }
  });

  it("captures a model-picker diagnostic on failure outcomes", () => {
    const expression = buildThinkingTimeExpressionForTest("extended", "gpt-5.5-pro");
    expect(expression).toContain("collectPickerDiagnostic");
    expect(expression).toContain("describeMenu");
    expect(expression).toContain("diagnostic: collectPickerDiagnostic()");
  });

  it("bounds and redacts model-picker diagnostic text", async () => {
    class FakeEventTarget {
      dispatchEvent(_event: unknown): boolean {
        return true;
      }
    }
    class FakeElement extends FakeEventTarget {
      constructor(
        public textContent: string,
        private readonly attributes: Readonly<Record<string, string>> = {},
        private readonly children: FakeElement[] = [],
      ) {
        super();
      }
      getAttribute(name: string): string | null {
        return this.attributes[name] ?? null;
      }
      querySelector(_selector: string): FakeElement | null {
        return null;
      }
      querySelectorAll(_selector: string): FakeElement[] {
        return this.children;
      }
      closest(_selector: string): FakeElement | null {
        return null;
      }
      matches(_selector: string): boolean {
        return false;
      }
      getBoundingClientRect(): { width: number; height: number } {
        return { width: 120, height: 30 };
      }
    }
    class FakeMouseEvent {
      constructor(
        public readonly type: string,
        public readonly init?: unknown,
      ) {}
    }

    const secret = "abcdefghijklmnopqrstuvwxyz0123456789TOKEN";
    const item = new FakeElement(`Pro user@example.com ${secret}`, {
      role: "menuitemradio",
      "aria-label": `user@example.com ${secret}`,
    });
    const menu = new FakeElement(`Pro user@example.com ${secret}`, { role: "menu" }, [item]);
    const composerButton = new FakeElement(`user@example.com ${secret}`, {
      "aria-haspopup": "menu",
    });
    const documentStub = {
      body: new FakeElement(""),
      querySelector: (_selector: string) => null,
      querySelectorAll: (selector: string) => {
        if (selector.includes("__composer-pill")) return [];
        if (selector.includes("composer-footer-actions")) return [];
        if (selector.includes("data-model-picker-thinking-effort")) return [];
        if (selector.includes('data-testid*="model-switcher"')) return [];
        if (selector.includes("form button[aria-haspopup")) return [composerButton];
        if (selector.includes('[role="menu"]')) return [menu];
        return [];
      },
      dispatchEvent: () => true,
    };
    const expression = buildThinkingTimeExpressionForTest("extended", "gpt-5.5-pro");
    const evaluate = new Function(
      "document",
      "performance",
      "setTimeout",
      "window",
      "EventTarget",
      "PointerEvent",
      "MouseEvent",
      "HTMLElement",
      `return ${expression};`,
    ) as (
      document: unknown,
      performance: unknown,
      setTimeout: unknown,
      window: unknown,
      EventTarget: unknown,
      PointerEvent: unknown,
      MouseEvent: unknown,
      HTMLElement: unknown,
    ) => Promise<unknown>;

    let now = 0;
    const result = await evaluate(
      documentStub,
      { now: () => (now += 500) },
      (callback: () => void) => callback(),
      { PointerEvent: FakeMouseEvent, MouseEvent: FakeMouseEvent, Event: FakeMouseEvent },
      FakeEventTarget,
      FakeMouseEvent,
      FakeMouseEvent,
      FakeElement,
    );
    const serialized = JSON.stringify(result);
    expect(serialized).toContain("[redacted-email]");
    expect(serialized).toContain("[redacted]");
    expect(serialized).not.toContain("user@example.com");
    expect(serialized).not.toContain(secret);
  });

  it("preserves current Pro Extended when no target model kind is supplied", async () => {
    class FakeEventTarget {
      dispatchEvent(_event: unknown): boolean {
        return true;
      }
    }
    class FakeElement extends FakeEventTarget {
      constructor(
        public textContent: string,
        private readonly attributes: Readonly<Record<string, string>> = {},
        private readonly children: FakeElement[] = [],
      ) {
        super();
      }
      getAttribute(name: string): string | null {
        return this.attributes[name] ?? null;
      }
      querySelector(_selector: string): FakeElement | null {
        return null;
      }
      querySelectorAll(_selector: string): FakeElement[] {
        return this.children;
      }
      closest(_selector: string): FakeElement | null {
        return null;
      }
      matches(selector: string): boolean {
        return (
          selector.includes("__composer-pill") &&
          this.attributes.class?.includes("__composer-pill") === true
        );
      }
      getBoundingClientRect(): { width: number; height: number } {
        return { width: 144, height: 36 };
      }
    }
    class FakeMouseEvent {
      constructor(
        public readonly type: string,
        public readonly init?: unknown,
      ) {}
    }

    const highRadio = new FakeElement("High", {
      role: "menuitemradio",
      "aria-checked": "false",
    });
    const proExtendedRadio = new FakeElement("Pro Extended", {
      role: "menuitemradio",
      "aria-checked": "true",
    });
    const intelligenceMenu = new FakeElement(
      "InstantMediumHighExtra HighPro Extended",
      { "data-testid": "composer-intelligence-picker-content", role: "menu" },
      [highRadio, proExtendedRadio],
    );
    const modelButton = new FakeElement("Pro Extended", {
      class: "__composer-pill",
      "aria-expanded": "true",
    });
    const documentStub = {
      body: new FakeElement(""),
      querySelector: (selector: string) => {
        if (selector.includes("composer-intelligence-picker-content")) return intelligenceMenu;
        if (selector.includes("model-switcher-dropdown-button")) return null;
        if (selector.includes("__composer-pill") && !selector.includes("aria-haspopup")) {
          return modelButton;
        }
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector.includes("__composer-pill")) {
          return selector.includes("aria-haspopup") ? [] : [modelButton];
        }
        if (selector.includes('role="menu"') || selector.includes("data-radix")) {
          return [intelligenceMenu];
        }
        return [];
      },
      dispatchEvent: () => true,
    };
    let now = 0;
    const performanceStub = { now: () => (now += 100) };
    const expression = buildThinkingTimeExpressionForTest("extended", null);
    const evaluate = new Function(
      "document",
      "performance",
      "setTimeout",
      "window",
      "EventTarget",
      "PointerEvent",
      "MouseEvent",
      "HTMLElement",
      `return ${expression};`,
    ) as (
      document: unknown,
      performance: unknown,
      setTimeout: unknown,
      window: unknown,
      EventTarget: unknown,
      PointerEvent: unknown,
      MouseEvent: unknown,
      HTMLElement: unknown,
    ) => Promise<unknown>;

    await expect(
      evaluate(
        documentStub,
        performanceStub,
        (callback: () => void) => callback(),
        { PointerEvent: FakeMouseEvent, MouseEvent: FakeMouseEvent, Event: FakeMouseEvent },
        FakeEventTarget,
        FakeMouseEvent,
        FakeMouseEvent,
        FakeElement,
      ),
    ).resolves.toEqual({ status: "already-selected", label: "Pro Extended" });

    const genericOnlyMenu = new FakeElement(
      "IntelligenceInstantMediumHighExtra High",
      { "data-testid": "composer-intelligence-picker-content", role: "menu" },
      [highRadio],
    );
    const genericOnlyDocument = {
      ...documentStub,
      querySelector: (selector: string) => {
        if (selector.includes("composer-intelligence-picker-content")) return genericOnlyMenu;
        if (
          selector.includes("model-switcher-dropdown-button") ||
          selector.includes("__composer-pill")
        ) {
          return modelButton;
        }
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector.includes("__composer-pill")) return [modelButton];
        if (selector.includes('role="menu"') || selector.includes("data-radix")) {
          return [genericOnlyMenu];
        }
        return [];
      },
    };

    await expect(
      evaluate(
        genericOnlyDocument,
        performanceStub,
        (callback: () => void) => callback(),
        { PointerEvent: FakeMouseEvent, MouseEvent: FakeMouseEvent, Event: FakeMouseEvent },
        FakeEventTarget,
        FakeMouseEvent,
        FakeMouseEvent,
        FakeElement,
      ),
    ).resolves.toMatchObject({ status: "option-not-found", modelKind: "pro" });
  });

  it("opens the Pro effort submenu before selecting Pro Standard", async () => {
    class FakeEventTarget {
      dispatchEvent(_event: unknown): boolean {
        return true;
      }
    }
    class FakeElement extends FakeEventTarget {
      constructor(
        public textContent: string,
        private readonly attributes: Record<string, string> = {},
        private readonly children: FakeElement[] = [],
        private readonly onDispatch?: () => void,
      ) {
        super();
      }
      getAttribute(name: string): string | null {
        return this.attributes[name] ?? null;
      }
      setAttribute(name: string, value: string): void {
        this.attributes[name] = value;
      }
      querySelector(selector: string): FakeElement | null {
        if (selector.includes("menu-label")) {
          return new FakeElement("Intelligence");
        }
        return null;
      }
      querySelectorAll(_selector: string): FakeElement[] {
        return this.children;
      }
      closest(_selector: string): FakeElement | null {
        return null;
      }
      matches(selector: string): boolean {
        return (
          selector.includes("__composer-pill") &&
          this.attributes.class?.includes("__composer-pill") === true
        );
      }
      focus(): void {}
      getBoundingClientRect(): { width: number; height: number } {
        return { width: 144, height: 36 };
      }
      override dispatchEvent(event: unknown): boolean {
        this.onDispatch?.();
        return super.dispatchEvent(event);
      }
    }
    class FakeMouseEvent {
      constructor(
        public readonly type: string,
        public readonly init?: unknown,
      ) {}
    }

    let proSubmenuOpen = false;
    const mediumRadio = new FakeElement("Medium", {
      role: "menuitemradio",
      "aria-checked": "false",
      "data-state": "unchecked",
    });
    const proTrigger = new FakeElement(
      "",
      {
        role: "menuitem",
        "aria-haspopup": "menu",
        "aria-expanded": "false",
        "data-state": "closed",
        "data-testid": "composer-intelligence-pro-thinking-effort-trigger",
      },
      [],
      () => {
        proSubmenuOpen = true;
        proTrigger.setAttribute("aria-expanded", "true");
        proTrigger.setAttribute("data-state", "open");
      },
    );
    const intelligenceMenu = new FakeElement(
      "IntelligenceInstantMediumHighExtra HighPro ExtendedGPT-5.5",
      { "data-testid": "composer-intelligence-picker-content", role: "menu" },
      [
        new FakeElement("Instant", { role: "menuitemradio", "aria-checked": "false" }),
        mediumRadio,
        new FakeElement("High", { role: "menuitemradio", "aria-checked": "false" }),
        new FakeElement("Extra High", { role: "menuitemradio", "aria-checked": "false" }),
        new FakeElement("Pro Extended", { role: "menuitemradio", "aria-checked": "true" }),
        proTrigger,
        new FakeElement("GPT-5.5", { role: "menuitem", "aria-haspopup": "menu" }),
      ],
    );
    const proStandardRadio = new FakeElement(
      "Pro Standard",
      {
        role: "menuitemradio",
        "aria-checked": "false",
        "data-state": "unchecked",
      },
      [],
      () => {
        proStandardRadio.setAttribute("aria-checked", "true");
        proStandardRadio.setAttribute("data-state", "checked");
        mediumRadio.setAttribute("aria-checked", "false");
        mediumRadio.setAttribute("data-state", "unchecked");
      },
    );
    const proSubmenu = new FakeElement("Pro StandardPro Extended", { role: "menu" }, [
      proStandardRadio,
      new FakeElement("Pro Extended", {
        role: "menuitemradio",
        "aria-checked": "false",
        "data-state": "unchecked",
      }),
    ]);
    const modelButton = new FakeElement("Pro Extended", {
      class: "__composer-pill",
      "aria-expanded": "true",
      "aria-haspopup": "menu",
    });
    const documentStub = {
      body: new FakeElement(""),
      querySelector: (selector: string) => {
        if (selector.includes("composer-intelligence-pro-thinking-effort-trigger")) {
          return proTrigger;
        }
        if (selector.includes("composer-intelligence-picker-content")) return intelligenceMenu;
        if (
          selector.includes("model-switcher-dropdown-button") ||
          selector.includes("__composer-pill")
        ) {
          return modelButton;
        }
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector.includes("__composer-pill")) return [modelButton];
        if (selector.includes('role="menu"') || selector.includes("data-radix")) {
          return proSubmenuOpen ? [intelligenceMenu, proSubmenu] : [intelligenceMenu];
        }
        return [];
      },
      dispatchEvent: () => true,
    };
    let now = 0;
    const performanceStub = { now: () => (now += 100) };
    const expression = buildThinkingTimeExpressionForTest("standard", "gpt-5.5-pro");
    const evaluate = new Function(
      "document",
      "performance",
      "setTimeout",
      "window",
      "EventTarget",
      "PointerEvent",
      "MouseEvent",
      "HTMLElement",
      `return ${expression};`,
    ) as (
      document: unknown,
      performance: unknown,
      setTimeout: unknown,
      window: unknown,
      EventTarget: unknown,
      PointerEvent: unknown,
      MouseEvent: unknown,
      HTMLElement: unknown,
    ) => Promise<unknown>;

    await expect(
      evaluate(
        documentStub,
        performanceStub,
        (callback: () => void) => callback(),
        { PointerEvent: FakeMouseEvent, MouseEvent: FakeMouseEvent, Event: FakeMouseEvent },
        FakeEventTarget,
        FakeMouseEvent,
        FakeMouseEvent,
        FakeElement,
      ),
    ).resolves.toEqual({ status: "switched", label: "Pro Standard" });
  });

  it("verifies Pro Extended when the submenu closes after selection", async () => {
    class FakeEventTarget {
      dispatchEvent(_event: unknown): boolean {
        return true;
      }
    }
    class FakeElement extends FakeEventTarget {
      constructor(
        public textContent: string,
        private readonly attributes: Record<string, string> = {},
        private readonly children: FakeElement[] = [],
        private readonly onDispatch?: () => void,
      ) {
        super();
      }
      getAttribute(name: string): string | null {
        return this.attributes[name] ?? null;
      }
      setAttribute(name: string, value: string): void {
        this.attributes[name] = value;
      }
      querySelector(selector: string): FakeElement | null {
        if (selector.includes("menu-label")) {
          return new FakeElement("Intelligence");
        }
        return null;
      }
      querySelectorAll(_selector: string): FakeElement[] {
        return this.children;
      }
      closest(_selector: string): FakeElement | null {
        return null;
      }
      matches(selector: string): boolean {
        return (
          selector.includes("__composer-pill") &&
          this.attributes.class?.includes("__composer-pill") === true
        );
      }
      focus(): void {}
      getBoundingClientRect(): { width: number; height: number } {
        return { width: 144, height: 36 };
      }
      override dispatchEvent(event: unknown): boolean {
        this.onDispatch?.();
        return super.dispatchEvent(event);
      }
    }
    class FakeMouseEvent {
      constructor(
        public readonly type: string,
        public readonly init?: unknown,
      ) {}
    }

    let intelligenceMenuOpen = true;
    let proSubmenuOpen = false;
    const proTrigger = new FakeElement(
      "",
      {
        role: "menuitem",
        "aria-haspopup": "menu",
        "aria-expanded": "false",
        "data-state": "closed",
        "data-testid": "composer-intelligence-pro-thinking-effort-trigger",
      },
      [],
      () => {
        proSubmenuOpen = true;
        proTrigger.setAttribute("aria-expanded", "true");
        proTrigger.setAttribute("data-state", "open");
      },
    );
    const intelligenceMenu = new FakeElement(
      "IntelligenceInstantMediumHighExtra HighProGPT-5.5",
      { "data-testid": "composer-intelligence-picker-content", role: "menu" },
      [
        new FakeElement("Instant", { role: "menuitemradio", "aria-checked": "false" }),
        new FakeElement("Medium", { role: "menuitemradio", "aria-checked": "false" }),
        new FakeElement("High", { role: "menuitemradio", "aria-checked": "false" }),
        new FakeElement("Extra High", { role: "menuitemradio", "aria-checked": "false" }),
        new FakeElement("Pro", { role: "menuitemradio", "aria-checked": "true" }),
        proTrigger,
        new FakeElement("GPT-5.5", { role: "menuitem", "aria-haspopup": "menu" }),
      ],
    );
    const modelButton = new FakeElement("Pro", {
      class: "__composer-pill",
      "aria-expanded": "true",
      "aria-haspopup": "menu",
    });
    const proExtendedRadio = new FakeElement(
      "Pro Extended",
      {
        role: "menuitemradio",
        "aria-checked": "false",
        "data-state": "unchecked",
      },
      [],
      () => {
        modelButton.textContent = "Pro Extended";
        modelButton.setAttribute("aria-expanded", "false");
        intelligenceMenuOpen = false;
        proSubmenuOpen = false;
      },
    );
    const proSubmenu = new FakeElement("Pro StandardPro Extended", { role: "menu" }, [
      new FakeElement("Pro Standard", {
        role: "menuitemradio",
        "aria-checked": "true",
        "data-state": "checked",
      }),
      proExtendedRadio,
    ]);
    const documentStub = {
      body: new FakeElement(""),
      querySelector: (selector: string) => {
        if (selector.includes("composer-intelligence-pro-thinking-effort-trigger")) {
          return intelligenceMenuOpen ? proTrigger : null;
        }
        if (selector.includes("composer-intelligence-picker-content")) {
          return intelligenceMenuOpen ? intelligenceMenu : null;
        }
        if (
          selector.includes("model-switcher-dropdown-button") ||
          selector.includes("__composer-pill")
        ) {
          return modelButton;
        }
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector.includes("__composer-pill")) return [modelButton];
        if (selector.includes('role="menu"') || selector.includes("data-radix")) {
          if (!intelligenceMenuOpen) return [];
          return proSubmenuOpen ? [intelligenceMenu, proSubmenu] : [intelligenceMenu];
        }
        return [];
      },
      dispatchEvent: () => true,
    };
    let now = 0;
    const performanceStub = { now: () => (now += 100) };
    const expression = buildThinkingTimeExpressionForTest("extended", "gpt-5.5-pro");
    const evaluate = new Function(
      "document",
      "performance",
      "setTimeout",
      "window",
      "EventTarget",
      "PointerEvent",
      "MouseEvent",
      "HTMLElement",
      `return ${expression};`,
    ) as (
      document: unknown,
      performance: unknown,
      setTimeout: unknown,
      window: unknown,
      EventTarget: unknown,
      PointerEvent: unknown,
      MouseEvent: unknown,
      HTMLElement: unknown,
    ) => Promise<unknown>;

    await expect(
      evaluate(
        documentStub,
        performanceStub,
        (callback: () => void) => callback(),
        { PointerEvent: FakeMouseEvent, MouseEvent: FakeMouseEvent, Event: FakeMouseEvent },
        FakeEventTarget,
        FakeMouseEvent,
        FakeMouseEvent,
        FakeElement,
      ),
    ).resolves.toEqual({ status: "switched", label: "Pro Extended" });
  });

  it("confirms Extra High from an effort-only pill without aria-haspopup", async () => {
    class FakeEventTarget {
      dispatchEvent(_event: unknown): boolean {
        return true;
      }
    }
    class FakeElement extends FakeEventTarget {
      constructor(
        public textContent: string,
        private readonly attributes: Readonly<Record<string, string>> = {},
        private readonly children: FakeElement[] = [],
      ) {
        super();
      }
      getAttribute(name: string): string | null {
        return this.attributes[name] ?? null;
      }
      querySelector(selector: string): FakeElement | null {
        if (selector.includes("menu-label")) {
          return new FakeElement("Intelligence");
        }
        return null;
      }
      querySelectorAll(_selector: string): FakeElement[] {
        return this.children;
      }
      closest(_selector: string): FakeElement | null {
        return null;
      }
      matches(selector: string): boolean {
        return (
          selector.includes("__composer-pill") &&
          this.attributes.class?.includes("__composer-pill") === true
        );
      }
      getBoundingClientRect(): { width: number; height: number } {
        return { width: 144, height: 36 };
      }
    }
    class FakeMouseEvent {
      constructor(
        public readonly type: string,
        public readonly init?: unknown,
      ) {}
    }

    const extraHighRadio = new FakeElement("Extra High", {
      role: "menuitemradio",
      "aria-checked": "true",
    });
    const intelligenceMenu = new FakeElement(
      "IntelligenceInstantMediumHighExtra HighPro ExtendedGPT-5.5",
      { "data-testid": "composer-intelligence-picker-content", role: "menu" },
      [
        new FakeElement("Instant", { role: "menuitemradio", "aria-checked": "false" }),
        new FakeElement("Medium", { role: "menuitemradio", "aria-checked": "false" }),
        new FakeElement("High", { role: "menuitemradio", "aria-checked": "false" }),
        extraHighRadio,
        new FakeElement("Pro Extended", { role: "menuitemradio", "aria-checked": "false" }),
      ],
    );
    const modelButton = new FakeElement("Extra High", {
      class: "__composer-pill",
      "aria-expanded": "true",
    });
    const documentStub = {
      body: new FakeElement(""),
      querySelector: (selector: string) => {
        if (selector.includes("composer-intelligence-picker-content")) return intelligenceMenu;
        if (selector.includes("model-switcher-dropdown-button")) return null;
        if (selector.includes("__composer-pill") && !selector.includes("aria-haspopup")) {
          return modelButton;
        }
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector.includes("__composer-pill")) {
          return selector.includes("aria-haspopup") ? [] : [modelButton];
        }
        if (selector.includes('role="menu"') || selector.includes("data-radix")) {
          return [intelligenceMenu];
        }
        return [];
      },
      dispatchEvent: () => true,
    };
    let now = 0;
    const performanceStub = { now: () => (now += 100) };
    const expression = buildThinkingTimeExpressionForTest("extra-high", "Thinking 5.5");
    const evaluate = new Function(
      "document",
      "performance",
      "setTimeout",
      "window",
      "EventTarget",
      "PointerEvent",
      "MouseEvent",
      "HTMLElement",
      `return ${expression};`,
    ) as (
      document: unknown,
      performance: unknown,
      setTimeout: unknown,
      window: unknown,
      EventTarget: unknown,
      PointerEvent: unknown,
      MouseEvent: unknown,
      HTMLElement: unknown,
    ) => Promise<unknown>;

    await expect(
      evaluate(
        documentStub,
        performanceStub,
        (callback: () => void) => callback(),
        { PointerEvent: FakeMouseEvent, MouseEvent: FakeMouseEvent, Event: FakeMouseEvent },
        FakeEventTarget,
        FakeMouseEvent,
        FakeMouseEvent,
        FakeElement,
      ),
    ).resolves.toEqual({ status: "already-selected", label: "Extra High" });
  });

  it("selects High for Thinking extended without matching Extra High", async () => {
    class FakeEventTarget {
      dispatchEvent(_event: unknown): boolean {
        return true;
      }
    }
    class FakeElement extends FakeEventTarget {
      constructor(
        public textContent: string,
        private readonly attributes: Record<string, string> = {},
        private readonly children: FakeElement[] = [],
        private readonly onDispatch?: () => void,
      ) {
        super();
      }
      getAttribute(name: string): string | null {
        return this.attributes[name] ?? null;
      }
      setAttribute(name: string, value: string): void {
        this.attributes[name] = value;
      }
      querySelector(selector: string): FakeElement | null {
        if (selector.includes("menu-label")) {
          return new FakeElement("Intelligence");
        }
        return null;
      }
      querySelectorAll(_selector: string): FakeElement[] {
        return this.children;
      }
      closest(_selector: string): FakeElement | null {
        return null;
      }
      matches(selector: string): boolean {
        return (
          selector.includes("__composer-pill") &&
          this.attributes.class?.includes("__composer-pill") === true
        );
      }
      getBoundingClientRect(): { width: number; height: number } {
        return { width: 144, height: 36 };
      }
      override dispatchEvent(event: unknown): boolean {
        this.onDispatch?.();
        return super.dispatchEvent(event);
      }
    }
    class FakeMouseEvent {
      constructor(
        public readonly type: string,
        public readonly init?: unknown,
      ) {}
    }

    const highRadio = new FakeElement(
      "High",
      { role: "menuitemradio", "aria-checked": "false", "data-state": "unchecked" },
      [],
      () => {
        highRadio.setAttribute("aria-checked", "true");
        highRadio.setAttribute("data-state", "checked");
      },
    );
    const intelligenceMenu = new FakeElement(
      "IntelligenceInstantMediumExtra HighHighPro ExtendedGPT-5.5",
      { "data-testid": "composer-intelligence-picker-content", role: "menu" },
      [
        new FakeElement("Instant", { role: "menuitemradio", "aria-checked": "false" }),
        new FakeElement("Medium", { role: "menuitemradio", "aria-checked": "false" }),
        new FakeElement("Extra High", { role: "menuitemradio", "aria-checked": "false" }),
        highRadio,
        new FakeElement("Pro Extended", { role: "menuitemradio", "aria-checked": "false" }),
      ],
    );
    const modelButton = new FakeElement("Extra High", {
      class: "__composer-pill",
      "aria-expanded": "true",
    });
    const documentStub = {
      body: new FakeElement(""),
      querySelector: (selector: string) => {
        if (selector.includes("composer-intelligence-picker-content")) return intelligenceMenu;
        if (selector.includes("model-switcher-dropdown-button")) return null;
        if (selector.includes("__composer-pill") && !selector.includes("aria-haspopup")) {
          return modelButton;
        }
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector.includes("__composer-pill")) {
          return selector.includes("aria-haspopup") ? [] : [modelButton];
        }
        if (selector.includes('role="menu"') || selector.includes("data-radix")) {
          return [intelligenceMenu];
        }
        return [];
      },
      dispatchEvent: () => true,
    };
    let now = 0;
    const performanceStub = { now: () => (now += 100) };
    const expression = buildThinkingTimeExpressionForTest("extended", "Thinking 5.5");
    const evaluate = new Function(
      "document",
      "performance",
      "setTimeout",
      "window",
      "EventTarget",
      "PointerEvent",
      "MouseEvent",
      "HTMLElement",
      `return ${expression};`,
    ) as (
      document: unknown,
      performance: unknown,
      setTimeout: unknown,
      window: unknown,
      EventTarget: unknown,
      PointerEvent: unknown,
      MouseEvent: unknown,
      HTMLElement: unknown,
    ) => Promise<unknown>;

    await expect(
      evaluate(
        documentStub,
        performanceStub,
        (callback: () => void) => callback(),
        { PointerEvent: FakeMouseEvent, MouseEvent: FakeMouseEvent, Event: FakeMouseEvent },
        FakeEventTarget,
        FakeMouseEvent,
        FakeMouseEvent,
        FakeElement,
      ),
    ).resolves.toEqual({ status: "switched", label: "High" });
  });

  it("verifies non-Pro Intelligence selection from a replacement pill when the menu closes", async () => {
    class FakeEventTarget {
      dispatchEvent(_event: unknown): boolean {
        return true;
      }
    }
    class FakeElement extends FakeEventTarget {
      public isConnected = true;

      constructor(
        public textContent: string,
        private readonly attributes: Record<string, string> = {},
        private readonly children: FakeElement[] = [],
        private readonly onDispatch?: () => void,
      ) {
        super();
      }
      getAttribute(name: string): string | null {
        return this.attributes[name] ?? null;
      }
      setAttribute(name: string, value: string): void {
        this.attributes[name] = value;
      }
      querySelector(selector: string): FakeElement | null {
        if (selector.includes("menu-label")) {
          return new FakeElement("Intelligence");
        }
        return null;
      }
      querySelectorAll(_selector: string): FakeElement[] {
        return this.children;
      }
      closest(_selector: string): FakeElement | null {
        return null;
      }
      matches(selector: string): boolean {
        return (
          selector.includes("__composer-pill") &&
          this.attributes.class?.includes("__composer-pill") === true
        );
      }
      getBoundingClientRect(): { width: number; height: number } {
        return { width: 144, height: 36 };
      }
      override dispatchEvent(event: unknown): boolean {
        this.onDispatch?.();
        return super.dispatchEvent(event);
      }
    }
    class FakeMouseEvent {
      constructor(
        public readonly type: string,
        public readonly init?: unknown,
      ) {}
    }

    let intelligenceMenuOpen = true;
    let modelButton = new FakeElement("Extra High", {
      class: "__composer-pill",
      "aria-expanded": "true",
    });
    const instantRadio = new FakeElement(
      "Instant",
      { role: "menuitemradio", "aria-checked": "false", "data-state": "unchecked" },
      [],
      () => {
        if (!intelligenceMenuOpen) return;
        modelButton.isConnected = false;
        modelButton = new FakeElement("Instant", {
          class: "__composer-pill",
          "aria-expanded": "false",
        });
        intelligenceMenuOpen = false;
      },
    );
    const intelligenceMenu = new FakeElement(
      "IntelligenceInstantMediumHighExtra HighPro ExtendedGPT-5.5",
      { "data-testid": "composer-intelligence-picker-content", role: "menu" },
      [
        instantRadio,
        new FakeElement("Medium", { role: "menuitemradio", "aria-checked": "false" }),
        new FakeElement("High", { role: "menuitemradio", "aria-checked": "false" }),
        new FakeElement("Extra High", { role: "menuitemradio", "aria-checked": "true" }),
        new FakeElement("Pro Extended", { role: "menuitemradio", "aria-checked": "false" }),
      ],
    );
    const documentStub = {
      body: new FakeElement(""),
      querySelector: (selector: string) => {
        if (selector.includes("composer-intelligence-picker-content")) {
          return intelligenceMenuOpen ? intelligenceMenu : null;
        }
        if (selector.includes("model-switcher-dropdown-button")) return null;
        if (selector.includes("__composer-pill") && !selector.includes("aria-haspopup")) {
          return modelButton;
        }
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector.includes("__composer-pill")) {
          return selector.includes("aria-haspopup") ? [] : [modelButton];
        }
        if (selector.includes('role="menu"') || selector.includes("data-radix")) {
          return intelligenceMenuOpen ? [intelligenceMenu] : [];
        }
        return [];
      },
      dispatchEvent: () => true,
    };
    let now = 0;
    const performanceStub = { now: () => (now += 100) };
    const expression = buildThinkingTimeExpressionForTest("light", "Thinking 5.5");
    const evaluate = new Function(
      "document",
      "performance",
      "setTimeout",
      "window",
      "EventTarget",
      "PointerEvent",
      "MouseEvent",
      "HTMLElement",
      `return ${expression};`,
    ) as (
      document: unknown,
      performance: unknown,
      setTimeout: unknown,
      window: unknown,
      EventTarget: unknown,
      PointerEvent: unknown,
      MouseEvent: unknown,
      HTMLElement: unknown,
    ) => Promise<unknown>;

    await expect(
      evaluate(
        documentStub,
        performanceStub,
        (callback: () => void) => callback(),
        { PointerEvent: FakeMouseEvent, MouseEvent: FakeMouseEvent, Event: FakeMouseEvent },
        FakeEventTarget,
        FakeMouseEvent,
        FakeMouseEvent,
        FakeElement,
      ),
    ).resolves.toEqual({ status: "switched", label: "Instant" });
  });
});

describe("unified Intelligence picker with Advanced -> Effort submenu", () => {
  // Mirrors the ChatGPT layout observed 2026-08-07: a "power" slider in the simple
  // view, with the effort tiers reachable only through Advanced -> Effort.
  class FakeEventTarget {
    dispatchEvent(_event: unknown): boolean {
      return true;
    }
  }

  class Node extends FakeEventTarget {
    public readonly children: Node[];
    private readonly attrs: Record<string, string>;
    public clicks = 0;

    constructor(
      public textContent: string,
      attrs: Record<string, string> = {},
      children: Node[] = [],
      private readonly onClick?: (self: Node) => void,
    ) {
      super();
      this.attrs = { ...attrs };
      this.children = children;
    }

    get parentElement(): Node | null {
      return null;
    }

    getAttribute(name: string): string | null {
      return this.attrs[name] ?? null;
    }

    get id(): string {
      return this.attrs.id ?? "";
    }

    setAttribute(name: string, value: string): void {
      this.attrs[name] = value;
    }

    private matchesSelector(selector: string): boolean {
      if (selector.includes(",")) {
        return selector.split(",").some((part) => this.matchesSelector(part.trim()));
      }
      const role = this.attrs.role ?? "";
      const testid = this.attrs["data-testid"] ?? "";
      if (selector === '[data-model-selection-view="true"]') {
        return this.attrs["data-model-selection-view"] === "true";
      }
      if (selector === '[data-model-picker-view="simple"]') {
        return this.attrs["data-model-picker-view"] === "simple";
      }
      if (selector === "[data-model-picker-power-slider]") {
        return this.attrs["data-model-picker-power-slider"] !== undefined;
      }
      if (selector.includes('[data-model-picker-view="simple"] [data-reasoning-slider="true"]')) {
        return this.attrs["data-reasoning-slider"] === "true";
      }
      if (selector.startsWith("[data-model-picker-view] ")) return false;
      if (selector === "[data-model-reasoning-effort-slider]") {
        return this.attrs["data-model-reasoning-effort-slider"] !== undefined;
      }
      if (selector === "[data-reasoning-slider]")
        return this.attrs["data-reasoning-slider"] !== undefined;
      if (selector === '[data-reasoning-slider="true"]') {
        return this.attrs["data-reasoning-slider"] === "true";
      }
      if (selector === '[data-reasoning-slider] [role="slider"]') {
        return (
          this.attrs["data-reasoning-slider"] !== undefined &&
          this.querySelector('[role="slider"]') !== null
        );
      }
      if (selector.includes("composer-model-picker-slider-simple-view")) {
        return testid === "composer-model-picker-slider-simple-view";
      }
      if (selector === '[role="slider"]') return role === "slider";
      if (selector.includes('[role="menuitem"][aria-haspopup="menu"]')) {
        return role === "menuitem" && this.attrs["aria-haspopup"] === "menu";
      }
      if (selector.includes("composer-model-picker-slider-advanced-view")) {
        return testid === "composer-model-picker-slider-advanced-view";
      }
      if (selector.includes("composer-intelligence-picker-content")) {
        return testid === "composer-intelligence-picker-content";
      }
      if (selector.includes('role="menuitemradio"') && role === "menuitemradio") return true;
      if (selector.includes('role="menuitem"'))
        return role === "menuitem" || role === "menuitemradio";
      if (selector.includes('role="menu"')) return role === "menu";
      return false;
    }

    private descendants(): Node[] {
      return this.children.flatMap((child) => [child, ...child.descendants()]);
    }

    querySelector(selector: string): Node | null {
      return this.descendants().find((node) => node.matchesSelector(selector)) ?? null;
    }

    querySelectorAll(selector: string): Node[] {
      return this.descendants().filter((node) => node.matchesSelector(selector));
    }

    closest(selector: string): Node | null {
      return this.matchesSelector(selector) ? this : null;
    }

    matches(selector: string): boolean {
      if (selector.includes("data-codex-intelligence-trigger")) {
        return this.attrs["data-codex-intelligence-trigger"] === "true";
      }
      if (selector.includes("__composer-pill")) {
        return (this.attrs.class ?? "").includes("__composer-pill");
      }
      return this.matchesSelector(selector);
    }

    contains(node: unknown): boolean {
      return this.descendants().includes(node as Node);
    }

    getBoundingClientRect(): { width: number; height: number } {
      return { width: 40, height: 20 };
    }

    override dispatchEvent(event: unknown): boolean {
      if (String((event as { type?: string }).type) === "click") {
        this.clicks += 1;
        this.onClick?.(this);
      }
      return super.dispatchEvent(event);
    }
  }

  class FakeMouseEvent {
    constructor(
      public readonly type: string,
      public readonly init?: unknown,
    ) {}
  }

  // The probe closes menus with a real KeyboardEvent, so the harness must provide
  // one: without it the constructor throws inside the probe's try/catch and no
  // Escape is ever observable, which is what let the tooltip-layer bug hide.
  class FakeKeyboardEvent {
    public readonly key: string;
    constructor(
      public readonly type: string,
      init: { key?: string } = {},
    ) {
      this.key = init.key ?? "";
    }
  }

  function buildDom(currentTier: string) {
    const tierNames = ["Instant", "Medium", "High", "Extra High", "Pro"];
    let selectedTier = currentTier;
    const tierRows = tierNames.map(
      (name) =>
        new Node(
          name,
          { role: "menuitemradio", "aria-checked": name === selectedTier ? "true" : "false" },
          [],
          (self) => {
            selectedTier = name;
            for (const row of tierRows) {
              row.setAttribute("aria-checked", row === self ? "true" : "false");
            }
          },
        ),
    );
    const submenu = new Node(
      "InstantMediumHighExtra HighPro",
      { role: "menu", id: "effort-submenu" },
      tierRows,
    );

    // The submenu is portalled in only once its opener is activated, so a descent
    // that never really opens it cannot quietly pass by reading it up front.
    let submenuOpen = false;
    const effortOpener = new Node(
      `Effort${selectedTier}`,
      {
        role: "menuitem",
        "aria-haspopup": "menu",
        "aria-controls": "effort-submenu",
        "data-state": "closed",
      },
      [],
      (self) => {
        submenuOpen = true;
        self.setAttribute("aria-expanded", "true");
      },
    );
    const modelOpener = new Node("ModelGPT-5.6 Sol", {
      role: "menuitem",
      "aria-haspopup": "menu",
      "data-state": "closed",
    });
    const advancedView = new Node(
      "ModelGPT-5.6 SolEffortHigh",
      { "data-testid": "composer-model-picker-slider-advanced-view" },
      [modelOpener, effortOpener],
    );
    const advancedToggle = new Node("Advanced", {
      role: "menuitem",
      "aria-label": "Show advanced options",
      "aria-expanded": "false",
    });
    const slider = new Node("", { role: "menuitem", "aria-label": "Power" });
    const pickerContent = new Node(
      "High, 3 of 5.AdvancedFasterSmarter",
      { "data-testid": "composer-intelligence-picker-content", role: "group" },
      [slider, advancedToggle, advancedView],
    );
    const topMenu = new Node("High, 3 of 5.Advanced", { role: "menu" }, [pickerContent]);
    const pill = new Node(currentTier, {
      class: "__composer-pill",
      "aria-expanded": "true",
      "aria-haspopup": "menu",
    });

    const documentStub = {
      body: new Node(""),
      getElementById: (id: string) => (id === "effort-submenu" && submenuOpen ? submenu : null),
      querySelector: (selector: string) => {
        if (selector.includes("composer-intelligence-pro-thinking-effort-trigger")) return null;
        if (selector.includes("composer-intelligence-picker-content")) return pickerContent;
        if (selector.includes("__composer-pill")) return pill;
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector.includes("__composer-pill")) return [pill];
        if (selector.includes('role="menu"') || selector.includes("data-radix")) {
          return submenuOpen ? [topMenu, submenu] : [topMenu];
        }
        if (selector.includes('role="menuitem"'))
          return [advancedToggle, modelOpener, effortOpener];
        return [];
      },
      dispatchEvent: () => true,
    };
    return {
      documentStub,
      pickerContent,
      pill,
      advancedToggle,
      effortOpener,
      modelOpener,
      tierRows,
      getSelectedTier: () => selectedTier,
    };
  }

  function run(
    documentStub: unknown,
    level: string,
    model: string | null = "gpt-5.6-sol",
    verifiedModel?: string,
  ) {
    let now = 0;
    const performanceStub = {
      now: () => {
        now += 50;
        return now;
      },
    };
    const evaluate = new Function(
      "document",
      "performance",
      "setTimeout",
      "window",
      "EventTarget",
      "PointerEvent",
      "MouseEvent",
      "HTMLElement",
      "KeyboardEvent",
      `return ${buildThinkingTimeExpressionForTest(level as ThinkingTimeLevel, model, verifiedModel)};`,
    ) as (...args: unknown[]) => Promise<{ status: string; label: string | null }>;
    return evaluate(
      documentStub,
      performanceStub,
      (callback: () => void) => callback(),
      { PointerEvent: FakeMouseEvent, MouseEvent: FakeMouseEvent, Event: FakeMouseEvent },
      FakeEventTarget,
      FakeMouseEvent,
      FakeMouseEvent,
      Node,
      FakeKeyboardEvent,
    );
  }

  function buildDirectSlider(
    currentIndex: number,
    labels = ["Instant", "Medium", "High", "Extra High", "Pro"],
    maximum = 4,
  ) {
    const dom = buildDom(labels[currentIndex]!);
    const announcement = new Node(
      `${labels[currentIndex]}, ${currentIndex + 1} of ${maximum + 1}.`,
    );
    const thumb = new Node("", {
      role: "slider",
      "aria-hidden": "true",
      "aria-valuemin": "0",
      "aria-valuemax": String(maximum),
      "aria-valuenow": String(currentIndex),
    });
    const slider = new Node("", { "data-model-reasoning-effort-slider": "" }, [thumb]);
    const control = new Node(
      "",
      {
        role: "menuitem",
        "aria-label": "Power",
        "aria-describedby": "slider-announcement",
      },
      [slider],
    );
    slider.closest = () => control;
    const keys: string[] = [];
    control.dispatchEvent = (event: unknown) => {
      const key = (event as { key?: string }).key;
      if (key !== "ArrowLeft" && key !== "ArrowRight") return true;
      keys.push(key);
      currentIndex = Math.max(0, Math.min(maximum, currentIndex + (key === "ArrowRight" ? 1 : -1)));
      thumb.setAttribute("aria-valuenow", String(currentIndex));
      announcement.textContent = `${labels[currentIndex]}, ${currentIndex + 1} of ${maximum + 1}.`;
      return true;
    };
    const simple = new Node(
      "",
      { "data-testid": "composer-model-picker-slider-simple-view", "data-active": "true" },
      [control],
    );
    const directView = new Node("", { "data-model-selection-view": "true" }, [simple]);
    dom.pickerContent.children.splice(0, dom.pickerContent.children.length, directView);
    dom.documentStub.getElementById = (id: string) =>
      id === "slider-announcement" ? announcement : null;
    return { ...dom, thumb, announcement, control, simple, keys };
  }

  function buildCurrentAstraPicker(
    currentIndex: number,
    checkedModel = "GPT-6",
    modelLabel = "GPT-6",
  ) {
    const dom = buildDirectSlider(currentIndex);
    const trigger = new Node("Thinking effortThinking effort", {
      id: "current-model-trigger",
      "data-codex-intelligence-trigger": "true",
      "aria-haspopup": "menu",
      "aria-expanded": "true",
    });
    const simple = new Node("", { "data-model-picker-view": "simple" }, [dom.control]);
    const astra = new Node(modelLabel, {
      role: "menuitemradio",
      "aria-checked": checkedModel === modelLabel ? "true" : "false",
    });
    const sol = new Node("GPT-5.6 Sol", {
      role: "menuitemradio",
      "aria-checked": checkedModel === "GPT-5.6 Sol" ? "true" : "false",
    });
    const menu = new Node("6 Pro", { role: "menu", "aria-labelledby": trigger.id }, [
      simple,
      astra,
      sol,
    ]);
    const documentStub = {
      body: new Node(""),
      getElementById: (id: string) => (id === "slider-announcement" ? dom.announcement : null),
      querySelector: (selector: string) =>
        selector.includes("data-codex-intelligence-trigger") ? trigger : null,
      querySelectorAll: (selector: string) =>
        selector.includes('role="menu"') || selector.includes("data-radix") ? [menu] : [],
      dispatchEvent: () => true,
    };
    // Current ChatGPT names its slider container differently from the older
    // direct-slider layout while keeping the same numeric thumb proof.
    dom.control.setAttribute("data-reasoning-slider", "true");
    dom.control.children.splice(0, dom.control.children.length);
    const currentSlider = new Node("", { "data-model-picker-power-slider": "" }, [dom.thumb]);
    currentSlider.closest = () => dom.control;
    dom.control.children.push(currentSlider);
    return { ...dom, documentStub, trigger, menu };
  }

  it("verifies the current GPT-6 Pro picker from GPT-6 radio and Pro slider", async () => {
    const dom = buildCurrentAstraPicker(4);
    await expect(run(dom.documentStub, "pro", "GPT-6")).resolves.toEqual({
      status: "already-selected",
      label: "Pro",
    });
    expect(dom.thumb.getAttribute("aria-valuenow")).toBe("4");
    expect(dom.keys).toHaveLength(0);
  });

  it("moves the current GPT-6 slider to Pro and rejects a checked Sol radio", async () => {
    const medium = buildCurrentAstraPicker(1);
    await expect(run(medium.documentStub, "pro", "GPT-6")).resolves.toEqual({
      status: "switched",
      label: "Pro",
    });
    expect(medium.thumb.getAttribute("aria-valuenow")).toBe("4");
    expect(medium.keys).toContain("ArrowRight");

    const wrongModel = buildCurrentAstraPicker(4, "GPT-5.6 Sol");
    await expect(run(wrongModel.documentStub, "pro", "GPT-6")).resolves.toMatchObject({
      status: "selection-unverified",
    });
    expect(wrongModel.keys).toHaveLength(0);
  });

  it.each(["Latest", "最新", "최신", "최신".normalize("NFD")])(
    "verifies Pro with the legacy %s radio",
    async (label) => {
      const dom = buildCurrentAstraPicker(4, label, label);
      await expect(run(dom.documentStub, "pro", "GPT-6")).resolves.toEqual({
        status: "already-selected",
        label: "Pro",
      });
      expect(dom.keys).toHaveLength(0);
    },
  );

  it("preserves a saved Latest target with the GPT-6 radio", async () => {
    const dom = buildCurrentAstraPicker(4);
    await expect(run(dom.documentStub, "pro", "Latest")).resolves.toEqual({
      status: "already-selected",
      label: "Pro",
    });
  });

  function buildNestedPowerRowPicker(currentIndex: number) {
    // ChatGPT now wraps the Power menuitem in the power-slider container, so the
    // container is the row's ancestor instead of its descendant.
    const dom = buildCurrentAstraPicker(currentIndex);
    const simple = dom.menu.children[0]!;
    dom.control.children.splice(0, dom.control.children.length, dom.thumb);
    const wrapper = new Node("", { "data-model-picker-power-slider": "" }, [dom.control]);
    simple.children.splice(0, simple.children.length, wrapper);
    return dom;
  }

  function reportedPowerPicker(description: string) {
    const dom = buildNestedPowerRowPicker(4);
    dom.trigger.textContent = "Thinking effort";
    dom.trigger.setAttribute("aria-label", "Select ChatGPT model");
    const queryAll = dom.documentStub.querySelectorAll;
    dom.documentStub.querySelectorAll = (selector) =>
      selector.includes("Select ChatGPT model") ? [dom.trigger] : queryAll(selector);
    dom.announcement.textContent = description;
    const simple = dom.menu.children[0]!;
    simple.children.unshift(new Node("6Pro", { role: "menuitem", "aria-label": "Select model" }));
    dom.menu.children.splice(
      1,
      dom.menu.children.length - 1,
      ...["Latest", "GPT-6.2", "GPT-6", "GPT-5.6"].map(
        (label) =>
          new Node(label, { role: "menuitemradio", "aria-checked": String(label === "Latest") }),
      ),
    );
    return dom;
  }

  it("distinguishes the same six picker rows by their Power announcement (#649)", async () => {
    const pro = reportedPowerPicker("Pro, 5 of 5.");
    await expect(run(pro.documentStub, "pro", null)).resolves.toMatchObject({
      status: "already-selected",
      label: "Pro",
    });
    expect(pro.keys).toEqual([]);

    const missing = reportedPowerPicker("");
    const result = await run(missing.documentStub, "pro", null);
    expect(result).toMatchObject({ status: "selection-unverified" });
    expect(missing.keys).toEqual([]);
    expect(result).toMatchObject({
      diagnostic: {
        menus: [
          {
            itemCount: 6,
            items: [
              { text: "6Pro" },
              { ariaLabel: "Power", text: "" },
              { text: "Latest", ariaChecked: "true" },
              { text: "GPT-6.2", ariaChecked: "false" },
              { text: "GPT-6", ariaChecked: "false" },
              { text: "GPT-5.6", ariaChecked: "false" },
            ],
            sliders: [
              {
                ariaValueMin: "0",
                ariaValueMax: "4",
                ariaValueNow: "4",
                controlVisible: true,
                thumbVisible: false,
                descriptions: [""],
              },
            ],
          },
        ],
      },
    });
  });

  it("reports conflicting slider evidence and bounds both description sources", async () => {
    const dom = reportedPowerPicker("Pro, 5 of 5.");
    dom.thumb.setAttribute("aria-valuenow", "3");
    dom.thumb.setAttribute("aria-hidden", "false");
    dom.thumb.setAttribute("aria-describedby", "note missing private excess");
    const lookup = dom.documentStub.getElementById;
    dom.documentStub.getElementById = (id) => {
      if (id === "note") return new Node("Pro, person@example.com");
      if (id === "private") return new Node("private conversation " + "x".repeat(300));
      return lookup(id);
    };
    const result = await run(dom.documentStub, "pro", null);
    expect(result).toMatchObject({
      status: "selection-unverified",
      diagnostic: {
        menus: [
          {
            sliders: [
              {
                thumbVisible: true,
                thumbPresent: true,
                ariaValueNow: "3",
                descriptions: ["Pro, 5 of 5."],
                thumbDescriptions: ["Pro [redacted]", null, "[redacted]"],
              },
            ],
          },
        ],
      },
    });
    expect(JSON.stringify(result)).not.toMatch(
      /example\.com|private conversation|xxxx|slider-announcement/,
    );
    expect(dom.keys).toEqual([]);
  });

  it("captures a sibling thumb and distinguishes inherited and CSS hiding", async () => {
    const dom = reportedPowerPicker("");
    const container = dom.menu.children[0]!.children[1]!;
    dom.control.children.pop();
    container.children.push(dom.thumb);
    dom.thumb.setAttribute("aria-hidden", "false");
    dom.control.closest = (selector) =>
      selector.includes("data-model-picker-power-slider") ? container : null;
    dom.thumb.closest = (selector) => (selector.includes("aria-hidden") ? container : null);
    Object.assign(dom.control, { checkVisibility: () => false });
    expect(await run(dom.documentStub, "pro", null)).toMatchObject({
      status: "selection-unverified",
      diagnostic: {
        menus: [
          {
            sliders: [
              {
                controlVisible: false,
                thumbPresent: true,
                thumbVisible: false,
                ariaValueNow: "4",
              },
            ],
          },
        ],
      },
    });
  });

  it("keeps the thumb evidence while the keyboard owner is missing", async () => {
    const dom = reportedPowerPicker("");
    const container = dom.menu.children[0]!.children[1]!;
    container.children.splice(0, 1, dom.thumb);
    expect(await run(dom.documentStub, "pro", null)).toMatchObject({
      status: "menu-not-found",
      diagnostic: {
        menus: [
          {
            sliders: [
              {
                controlPresent: false,
                controlVisible: false,
                thumbPresent: true,
                ariaValueNow: "4",
              },
            ],
          },
        ],
      },
    });
  });

  it("records missing and hidden controls without trusting numeric position", async () => {
    const dom = reportedPowerPicker("Pro, 5 of 5.");
    dom.control.setAttribute("aria-hidden", "true");
    dom.thumb.setAttribute("aria-valuemax", "unexpected private text");
    const hidden = await run(dom.documentStub, "pro", null);
    expect(hidden).toMatchObject({
      status: "selection-unverified",
      diagnostic: {
        menus: [
          {
            sliders: [
              {
                controlVisible: false,
                thumbPresent: true,
                ariaValueMax: "[invalid]",
              },
            ],
          },
        ],
      },
    });
    expect(JSON.stringify(hidden)).not.toContain("unexpected private text");
    dom.control.children.splice(0);
    expect(await run(dom.documentStub, "pro", null)).toMatchObject({
      status: "selection-unverified",
      diagnostic: {
        menus: [
          {
            sliders: [
              {
                thumbPresent: false,
                thumbVisible: false,
                ariaValueNow: null,
              },
            ],
          },
        ],
      },
    });
    expect(dom.keys).toEqual([]);
  });

  it("finds the Power row nested inside the power-slider container", async () => {
    const pro = buildNestedPowerRowPicker(4);
    await expect(run(pro.documentStub, "pro", "GPT-6")).resolves.toEqual({
      status: "already-selected",
      label: "Pro",
    });
    expect(pro.keys).toHaveLength(0);

    const medium = buildNestedPowerRowPicker(1);
    await expect(run(medium.documentStub, "pro", "GPT-6")).resolves.toEqual({
      status: "switched",
      label: "Pro",
    });
    expect(medium.thumb.getAttribute("aria-valuenow")).toBe("4");
    expect(medium.keys).toContain("ArrowRight");
  });

  it.each([true, false])(
    "verifies GPT-6 after crossing intermediate slider slots (returns to target: %s)",
    async (returnsToTarget) => {
      const dom = buildCurrentAstraPicker(0);
      const labels = ["Instant", "Medium", "High", "Medium", "High", "Pro"];
      dom.thumb.setAttribute("aria-valuemax", "5");
      dom.announcement.textContent = "Instant, 1 of 6.";
      let index = 0;
      dom.control.dispatchEvent = (event) => {
        if ((event as { key?: string }).key === "ArrowRight") {
          index++;
          dom.thumb.setAttribute("aria-valuenow", String(index));
          dom.announcement.textContent = labels[index] + ", " + (index + 1) + " of 6.";
          dom.menu.children[1]!.textContent =
            index >= 3 && returnsToTarget ? "GPT-6" : "GPT-5.6 Sol";
        }
        return true;
      };
      expect(await run(dom.documentStub, "pro", "GPT-6")).toMatchObject(
        returnsToTarget
          ? { status: "switched", label: "Pro" }
          : { status: "selection-unverified", modelUnverified: true },
      );
      expect(index).toBe(5);
    },
  );

  it("verifies Extra High already selected on the four-tier slider", async () => {
    const dom = buildDirectSlider(3, undefined, 3);
    dom.announcement.textContent = "Extra High, 4 of 4";
    await expect(run(dom.documentStub, "extra-high", "GPT-6")).resolves.toEqual({
      status: "already-selected",
      label: "Extra High",
    });
    expect(dom.keys).toEqual([]);
  });

  it("refuses a changed model at the legacy slider destination", async () => {
    const dom = buildDirectSlider(3);
    const checked = new Node("GPT-6", { role: "menuitemradio", "aria-checked": "true" });
    dom.simple.children.push(checked);
    const dispatch = dom.control.dispatchEvent;
    dom.control.dispatchEvent = (event) => {
      checked.textContent = "GPT-5.6 Sol";
      return dispatch(event);
    };
    expect(await run(dom.documentStub, "pro", "GPT-6")).toMatchObject({
      status: "selection-unverified",
      modelUnverified: true,
    });
    expect(dom.keys).toEqual(["ArrowRight"]);
  });
  it.each([true, false])(
    "checks version-only Astra evidence after moving (fixed=%s)",
    async (fixed) => {
      const dom = buildDirectSlider(
        1,
        fixed
          ? ["軽", "中程度", "高い", "超高", "最大", "Pro"]
          : ["Light", "Medium", "High", "Medium", "High", "Pro"],
        5,
      );
      dom.pill.textContent = "6.3";
      const result = await run(dom.documentStub, "pro", "GPT-6.3 Astra", "GPT-6.3 Astra");
      expect(dom.keys).toEqual([...Array(4).fill(RIGHT), ...(fixed ? [] : Array(4).fill(LEFT))]);
      expect(dom.thumb.getAttribute("aria-valuenow")).toBe(fixed ? "5" : "1");
      expect(result).toMatchObject(
        fixed
          ? { status: "switched", label: "Pro" }
          : { status: "selection-unverified", modelUnverified: true },
      );
    },
  );
  it("moves from Medium to Max with a version-only badge on the fixed slider", async () => {
    const dom = buildDirectSlider(1, ["軽", "中程度", "高い", "超高", "最大", "Pro"], 5);
    dom.pill.textContent = "6.3";
    await expect(
      run(dom.documentStub, "max", "GPT-6.3 Astra", "GPT-6.3 Astra"),
    ).resolves.toMatchObject({ status: "switched", label: "最大" });
    expect(dom.keys).toEqual(Array(3).fill(RIGHT));
  });
  it("tracks the fixed slider from Pro through Max to Standard", async () => {
    const dom = buildDirectSlider(5, ["軽", "中程度", "高い", "超高", "最大", "Pro"], 5);
    dom.pill.textContent = "6.3";
    await expect(
      run(dom.documentStub, "standard", "GPT-6.3 Astra", "GPT-6.3 Astra"),
    ).resolves.toMatchObject({ status: "switched", label: "中程度" });
    expect(dom.keys).toEqual(Array(4).fill("ArrowLeft"));
  });
  it.each([
    ["standard", "中程度", 1],
    ["extended", "高い", 2],
  ] as const)("moves from Light to %s on the fixed slider", async (level, label, count) => {
    const dom = buildDirectSlider(0, ["軽", "中程度", "高い", "超高", "最大", "Pro"], 5);
    dom.pill.textContent = "6.3 Astra";
    await expect(
      run(dom.documentStub, level, "GPT-6.3 Astra", "GPT-6.3 Astra"),
    ).resolves.toMatchObject({ status: "switched", label });
    expect(dom.keys).toEqual(Array(count).fill(RIGHT));
  });
  it.each(["standard", "extended"])(
    "accepts the common first three slots for %s with a version-only badge",
    async (level) => {
      const dom = buildDirectSlider(0, ["軽", "中程度", "高い", "超高", "最大", "Pro"], 5);
      dom.pill.textContent = "6.3";
      await expect(
        run(dom.documentStub, level, "GPT-6.3 Astra", "GPT-6.3 Astra"),
      ).resolves.toMatchObject({ status: "switched" });
    },
  );
  it("reads the fixed slider for Pro without a requested model", async () => {
    const dom = buildDirectSlider(1, ["軽", "中程度", "高い", "超高", "最大", "Pro"], 5);
    dom.pill.textContent = "6.3 Astra";
    await expect(run(dom.documentStub, "pro", null)).resolves.toMatchObject({
      status: "switched",
      label: "Pro",
    });
    expect(dom.keys).toEqual(Array(4).fill(RIGHT));
  });
  it.each([
    [4, "max", "最大", "already-selected"],
    [5, "standard", "中程度", "switched"],
  ] as const)(
    "keeps the current model for %s to %s on the fixed slider",
    async (index, level, label, status) => {
      const dom = buildDirectSlider(index, ["軽", "中程度", "高い", "超高", "最大", "Pro"], 5);
      dom.pill.textContent = "6.3 Astra";
      await expect(run(dom.documentStub, level, null)).resolves.toMatchObject({ status, label });
    },
  );
  it.each([
    [0, "standard"],
    [0, "extended"],
    [1, "max"],
    [2, "extra-high"],
  ] as const)("does not guess the current family at slot %i for %s", async (index, level) => {
    for (const labels of [
      ["軽", "中程度", "高い", "超高", "最大", "Pro"],
      ["Light", "Medium", "High", "Medium", "High", "Pro"],
    ]) {
      const dom = buildDirectSlider(index, labels, 5);
      dom.pill.textContent = "6.3";
      await expect(run(dom.documentStub, level, null)).resolves.toMatchObject({
        status: "selection-unverified",
      });
      expect(dom.keys).toEqual([]);
    }
  });
  it("verifies Max on the fixed six-position slider", async () => {
    const dom = buildDirectSlider(4, ["軽", "中程度", "高い", "超高", "最大", "Pro"], 5);
    dom.pill.textContent = "6.3 Astra";
    await expect(
      run(dom.documentStub, "max", "GPT-6.3 Astra", "GPT-6.3 Astra"),
    ).resolves.toMatchObject({ status: "already-selected", label: "最大" });
    expect(dom.keys).toEqual([]);
  });
  it("moves Japanese Astra 6.3 from Medium through Extra High and Max to Pro", async () => {
    const dom = buildDirectSlider(1, ["軽", "中程度", "高い", "超高", "最大", "Pro"], 5);
    dom.pill.textContent = "6.3 Astra";
    dom.simple.children.push(
      new Node("GPT-6.3 Astra", { role: "menuitemradio", "aria-checked": "true" }),
    );
    await expect(run(dom.documentStub, "pro", "GPT-6.3 Astra")).resolves.toEqual({
      status: "switched",
      label: "Pro",
    });
    expect(dom.keys).toEqual(Array(4).fill(RIGHT));
  });
  it("refuses a changed named model after moving the slider", async () => {
    const dom = buildCurrentAstraPicker(3, "GPT-6.2 Astra", "GPT-6.2 Astra");
    const all = dom.documentStub.querySelectorAll;
    dom.documentStub.querySelectorAll = (selector) =>
      selector.includes('form button[data-codex-intelligence-trigger="true"]')
        ? [dom.trigger]
        : all(selector);
    const dispatch = dom.control.dispatchEvent;
    dom.control.dispatchEvent = (event) => {
      dom.menu.children[1]!.textContent = "GPT-6.2 Sol";
      return dispatch(event);
    };
    expect(await run(dom.documentStub, "pro", "GPT-6.2 Astra")).toMatchObject({
      status: "selection-unverified",
      modelUnverified: true,
    });
  });
  it("refuses a conflicting version on the legacy composer pill", async () => {
    const dom = buildDirectSlider(4);
    dom.pill.textContent = "5.6 Pro";
    dom.pill.setAttribute("data-codex-intelligence-trigger", "true");
    expect(await run(dom.documentStub, "pro", "GPT-6")).toMatchObject({
      status: "selection-unverified",
      modelUnverified: true,
    });
    expect(dom.keys).toEqual([]);
  });

  function useSemanticSlider(dom: ReturnType<typeof buildDirectSlider>) {
    // The Chat/Work menu owns the slider directly, without the legacy view/test ids.
    dom.control.setAttribute("data-reasoning-slider", "");
    dom.control.children.splice(0, dom.control.children.length, dom.thumb);
    dom.control.closest = () => dom.control;
    const wrapper = new Node("", {}, [dom.control]);
    Object.defineProperty(dom.control, "parentElement", { get: () => wrapper });
    dom.pickerContent.children.splice(0, dom.pickerContent.children.length, wrapper);
    dom.pill.setAttribute("aria-label", "Select ChatGPT model");
    dom.pill.closest = () => new Node("", { "data-chatgpt-composer": "" });
    const querySelectorAll = dom.documentStub.querySelectorAll;
    dom.documentStub.querySelectorAll = (selector: string) =>
      selector.includes("Select ChatGPT model") ? [dom.pill] : querySelectorAll(selector);
    return dom;
  }

  it("selects Pro on the semantic Chat/Work reasoning slider", async () => {
    const dom = useSemanticSlider(buildDirectSlider(1));
    await expect(run(dom.documentStub, "pro", "GPT-6")).resolves.toEqual({
      status: "switched",
      label: "Pro",
    });
    expect(dom.keys).toEqual(["ArrowRight", "ArrowRight", "ArrowRight"]);
  });

  it("verifies already-selected Pro on the semantic five-tier slider", async () => {
    const dom = useSemanticSlider(buildDirectSlider(4));
    await expect(run(dom.documentStub, "pro", "GPT-6")).resolves.toEqual({
      status: "already-selected",
      label: "Pro",
    });
    expect(dom.keys).toEqual([]);
  });

  function useLocalizedSemanticTrigger(dom: ReturnType<typeof buildDirectSlider>) {
    // ja-JP Chat/Work layout observed 2026-10-03: the composer trigger keeps
    // data-codex-intelligence-trigger but localizes its aria-label and has no
    // __composer-pill class, so only the stable data attribute identifies it.
    useSemanticSlider(dom);
    dom.pill.setAttribute("aria-label", "ChatGPT モデルを選択");
    dom.pill.setAttribute("data-codex-intelligence-trigger", "true");
    dom.pill.setAttribute("class", "");
    dom.pill.textContent = "思考量思考量";
    const querySelectorAll = dom.documentStub.querySelectorAll;
    dom.documentStub.querySelectorAll = (selector: string) => {
      // Only the locale-independent attribute matches; the English aria-label does not.
      if (selector.includes("data-codex-intelligence-trigger")) return [dom.pill];
      if (selector.includes("Select ChatGPT model")) return [];
      if (selector.includes("__composer-pill")) return [];
      return querySelectorAll(selector);
    };
    return dom;
  }

  it.each([
    [1, ["ArrowRight", "ArrowRight", "ArrowRight"], "switched"],
    [4, [], "already-selected"],
  ] as const)(
    "selects Pro on the ja-JP Chat/Work slider from index %s",
    async (index, expectedKeys, status) => {
      const dom = useLocalizedSemanticTrigger(buildDirectSlider(index));
      const labels = ["Instant", "Medium", "High", "Extra High", "Pro"];
      dom.announcement.textContent = `${labels[index]}、5 件中 ${index + 1} 番目。`;
      await expect(run(dom.documentStub, "pro", "gpt-5.6-sol")).resolves.toEqual({
        status,
        label: "Pro",
      });
      expect(dom.keys).toEqual(expectedKeys);
    },
  );

  function useNavigationTargetTrigger(dom: ReturnType<typeof buildDirectSlider>) {
    // ja-JP composer observed 2026-11-02: data-codex-intelligence-trigger is gone; the
    // trigger only carries a localized aria-label plus data-composer-navigation-target.
    useSemanticSlider(dom);
    dom.pill.setAttribute("aria-label", "ChatGPT モデルを選択");
    dom.pill.setAttribute("data-composer-navigation-target", "reasoning");
    dom.pill.setAttribute("data-selected-reasoning-effort", "medium");
    dom.pill.setAttribute("class", "");
    dom.pill.textContent = "思考量Pro";
    const querySelectorAll = dom.documentStub.querySelectorAll;
    dom.documentStub.querySelectorAll = (selector: string) => {
      if (selector.includes('data-composer-navigation-target="reasoning"')) return [dom.pill];
      if (selector.includes("data-codex-intelligence-trigger")) return [];
      if (selector.includes("Select ChatGPT model")) return [];
      if (selector.includes("__composer-pill")) return [];
      return querySelectorAll(selector);
    };
    return dom;
  }

  it.each([
    [1, ["ArrowRight", "ArrowRight", "ArrowRight"], "switched"],
    [4, [], "already-selected"],
  ] as const)(
    "selects Pro on the ja-JP composer without the intelligence attribute from index %s",
    async (index, expectedKeys, status) => {
      const dom = useNavigationTargetTrigger(buildDirectSlider(index));
      const labels = ["Instant", "Medium", "High", "Extra High", "Pro"];
      dom.announcement.textContent = `${labels[index]}、5 件中 ${index + 1} 番目。`;
      await expect(run(dom.documentStub, "pro", "GPT-6")).resolves.toEqual({
        status,
        label: "Pro",
      });
      expect(dom.keys).toEqual(expectedKeys);
    },
  );

  it("does not promote semantic four-tier Extra High to Pro", async () => {
    const dom = useSemanticSlider(buildDirectSlider(3, undefined, 3));
    dom.announcement.textContent = "Extra High, 4 of 4";
    await expect(run(dom.documentStub, "pro", "GPT-6")).resolves.toMatchObject({
      status: "option-disabled",
      label: "Pro",
    });
    expect(dom.keys).toEqual([]);
  });

  it("moves to Extra High on the four-tier slider", async () => {
    const dom = buildDirectSlider(1, undefined, 3);
    await expect(run(dom.documentStub, "extra-high", "GPT-6")).resolves.toEqual({
      status: "switched",
      label: "Extra High",
    });
    expect(dom.keys).toEqual(["ArrowRight", "ArrowRight"]);
  });

  it("recognizes the current three-tier reasoning slider", async () => {
    const dom = buildDirectSlider(1, ["Instant", "Medium", "High"], 2);
    dom.announcement.textContent = "Medium, 2 of 3.";
    const currentControl = new Node(
      "",
      {
        role: "menuitem",
        "aria-label": "Power",
        "aria-describedby": "slider-announcement",
        "data-reasoning-slider": "true",
      },
      [dom.thumb],
    );
    currentControl.dispatchEvent = dom.control.dispatchEvent;
    dom.pickerContent.children.splice(0, dom.pickerContent.children.length, currentControl);

    await expect(run(dom.documentStub, "extended", "gpt-5.6-sol")).resolves.toEqual({
      status: "switched",
      label: "High",
    });
    expect(dom.keys).toEqual(["ArrowRight"]);
  });

  it("rejects unavailable Pro without input on the four-tier slider", async () => {
    const dom = buildDirectSlider(3, undefined, 3);
    await expect(run(dom.documentStub, "pro", "GPT-6")).resolves.toMatchObject({
      status: "option-disabled",
      label: "Pro",
      notice: expect.stringContaining("four-tier"),
    });
    expect(dom.keys).toEqual([]);
  });

  const FOUR_TIER_PRO = ["Instant", "Medium", "High", "Pro"];
  const FOUR_TIER_EXTRA_HIGH = ["Instant", "Medium", "High", "Extra High"];
  const SIX_TIER_DEFAULT = ["Instant", "Medium", "High", "Medium", "High", "Pro"];
  it("refuses to move a six-stop slider without version evidence", async () => {
    const dom = useSemanticSlider(buildDirectSlider(0, SIX_TIER_DEFAULT, 5));
    expect(await run(dom.documentStub, "pro", "GPT-6")).toMatchObject({
      status: "selection-unverified",
      modelUnverified: true,
    });
    expect(dom.keys).toEqual([]);
  });
  const SLIDER_LABELS = {
    "4-tier Pro": FOUR_TIER_PRO,
    "4-tier Extra High": FOUR_TIER_EXTRA_HIGH,
    "6-tier Default": SIX_TIER_DEFAULT,
    "6-tier Light": ["Instant", "Medium", "High", "Light", "Medium", "Pro"],
  };
  const RIGHT = "ArrowRight";
  const LEFT = "ArrowLeft";
  type SliderCase = [
    layout: keyof typeof SLIDER_LABELS,
    index: number,
    level: string,
    model: string | null,
    status: string,
    label: string,
    keys: string[],
    finalIndex: number,
  ];

  it.each<SliderCase>([
    ["4-tier Pro", 3, "pro", "GPT-5.6", "already-selected", "Pro", [], 3],
    ["4-tier Pro", 1, "pro", "GPT-5.6", "switched", "Pro", [RIGHT, RIGHT], 3],
    ["4-tier Pro", 3, "extra-high", "GPT-5.6", "option-disabled", "Extra High", [], 3],
    ["4-tier Pro", 2, "extra-high", "GPT-5.6", "option-disabled", "Extra High", [RIGHT, LEFT], 2],
    [
      "4-tier Extra High",
      1,
      "pro",
      "GPT-5.6",
      "option-disabled",
      "Pro",
      [RIGHT, RIGHT, LEFT, LEFT],
      1,
    ],
    ["6-tier Light", 2, "pro", null, "switched", "Pro", Array(3).fill(RIGHT), 5],
    ["6-tier Light", 0, "pro", null, "switched", "Pro", Array(5).fill(RIGHT), 5],
    ["6-tier Light", 3, "standard", null, "switched", "Medium", [RIGHT], 4],
    ["6-tier Light", 4, "light", null, "switched", "Light", [LEFT], 3],
    ["6-tier Light", 5, "standard", null, "switched", "Medium", [LEFT], 4],
    ["6-tier Light", 4, "extended", null, "option-disabled", "Extended", [], 4],
    ["6-tier Light", 1, "standard", "latest", "switched", "Medium", [RIGHT, RIGHT, RIGHT], 4],
    ["6-tier Light", 2, "pro", "gpt-5.6-sol", "option-disabled", "Pro", [], 2],
    ["6-tier Default", 5, "pro", null, "already-selected", "Pro", [], 5],
    ["6-tier Default", 0, "pro", null, "switched", "Pro", Array(5).fill(RIGHT), 5],
    ["6-tier Default", 1, "pro", null, "switched", "Pro", Array(4).fill(RIGHT), 5],
    ["6-tier Default", 4, "pro", null, "switched", "Pro", [RIGHT], 5],
    ["6-tier Default", 1, "standard", null, "already-selected", "Medium", [], 1],
    ["6-tier Default", 1, "extended", null, "switched", "High", [RIGHT], 2],
    ["6-tier Default", 4, "standard", null, "switched", "Medium", [LEFT], 3],
    ["6-tier Default", 0, "extended", null, "selection-unverified", "", [], 0],
    ["6-tier Default", 0, "standard", null, "selection-unverified", "", [], 0],
    ["6-tier Default", 5, "pro", "latest", "already-selected", "Pro", [], 5],
    ["6-tier Default", 0, "pro", "latest", "switched", "Pro", Array(5).fill(RIGHT), 5],
    ["6-tier Default", 4, "pro", "latest", "switched", "Pro", [RIGHT], 5],
    ["6-tier Default", 0, "extended", "latest", "switched", "High", Array(4).fill(RIGHT), 4],
    ["6-tier Default", 1, "standard", "latest", "switched", "Medium", [RIGHT, RIGHT], 3],
    ["6-tier Default", 0, "extended", "gpt-5.6-sol", "switched", "High", [RIGHT, RIGHT], 2],
    ["6-tier Default", 1, "standard", "gpt-5.6-sol", "already-selected", "Medium", [], 1],
    ["6-tier Default", 0, "pro", "gpt-5.6-sol", "option-disabled", "Pro", [], 0],
  ])(
    "%s slider from %i selects %s for %s: %s %s",
    async (layout, index, level, model, status, label, keys, finalIndex) => {
      const labels = SLIDER_LABELS[layout];
      const dom = useSemanticSlider(buildDirectSlider(index, labels, labels.length - 1));
      if (model === "latest") dom.pill.textContent = "6 " + labels[index];
      const result = await run(dom.documentStub, level, model);
      expect(result).toMatchObject(label ? { status, label } : { status });
      if (status === "option-disabled" && layout === "4-tier Extra High") {
        expect(result).toMatchObject({ notice: expect.stringContaining("four-tier") });
      }
      expect(dom.keys).toEqual(keys);
      expect(dom.thumb.getAttribute("aria-valuenow")).toBe(String(finalIndex));
    },
  );

  it("fails closed across browser retries when a non-Pro probe cannot leave Pro", async () => {
    const dom = buildDirectSlider(2, FOUR_TIER_PRO, 3);
    const move = dom.control.dispatchEvent;
    dom.control.dispatchEvent = (event: unknown) =>
      (event as { key?: string }).key === LEFT ? true : move(event);
    let attempts = 0;
    const runtime = {
      evaluate: async () => {
        attempts += 1;
        return { result: { value: await run(dom.documentStub, "extra-high", "GPT-5.6") } };
      },
    };
    await expect(
      withRetries(
        () => ensureThinkingTime(runtime as never, "extra-high", (() => {}) as never, "GPT-5.6"),
        { retries: 2, delayMs: 0 },
      ),
    ).rejects.toThrow(ThinkingEffortRollbackError);
    expect(attempts).toBe(1);
    expect(dom.thumb.getAttribute("aria-valuenow")).toBe("3");
  });

  it("does not report stuckOnPro when rollback leaves Pro before stalling", async () => {
    const dom = buildDirectSlider(0, FOUR_TIER_PRO, 3);
    const move = dom.control.dispatchEvent;
    let lefts = 0;
    dom.control.dispatchEvent = (event: unknown) => {
      if ((event as { key?: string }).key === LEFT && ++lefts > 1) return true;
      return move(event);
    };
    const runtime = {
      evaluate: async () => ({
        result: { value: await run(dom.documentStub, "extra-high", "GPT-5.6") },
      }),
    };
    await expect(
      ensureThinkingTime(runtime as never, "extra-high", (() => {}) as never, "GPT-5.6"),
    ).resolves.toMatchObject({ status: "unverified", verified: false });
    expect(dom.thumb.getAttribute("aria-valuenow")).toBe("2");
  });

  it.each([
    ["English", {}],
    [
      "ja-JP",
      {
        "aria-label": "ChatGPT モデルを選択",
        "data-composer-navigation-target": "reasoning",
      },
    ],
  ])("finds the %s model trigger inside a plain composer form", async (_locale, attributes) => {
    const dom = useSemanticSlider(buildDirectSlider(1, SIX_TIER_DEFAULT, 5));
    for (const [name, value] of Object.entries(attributes)) dom.pill.setAttribute(name, value);
    dom.pill.setAttribute("class", "");
    dom.pill.textContent = "Default";
    const form = new Node("", {});
    dom.pill.closest = (selector: string) => (selector === "form" ? form : null);
    const querySelectorAll = dom.documentStub.querySelectorAll;
    dom.documentStub.querySelectorAll = (selector: string) => {
      const plainFormTrigger = /^form button\[([\w-]+)="([^"]+)"\]$/.exec(selector);
      if (plainFormTrigger) {
        return dom.pill.getAttribute(plainFormTrigger[1]!) === plainFormTrigger[2]
          ? [dom.pill]
          : [];
      }
      if (selector.startsWith("form") || selector.includes("__composer-pill")) return [];
      return querySelectorAll(selector);
    };
    await expect(run(dom.documentStub, "pro", null)).resolves.toEqual({
      status: "switched",
      label: "Pro",
    });
    expect(dom.keys).toEqual(Array(4).fill(RIGHT));
  });

  it.each([
    ["0", "3", "4", "Pro, 5 of 5"],
    ["0", "3", "2", "Pro, 4 of 4"],
    ["0", "3", "2", "Extra High, 4 of 4"],
    ["0", "5", "3", "Extra High, 4 of 6"],
    ["1", "3", "3", "Extra High, 4 of 4"],
    ["0", "03", "3", "Extra High, 4 of 4"],
  ])(
    "rejects contradictory or unknown slider range %s..%s at %s (%s)",
    async (min, max, now, label) => {
      const dom = buildDirectSlider(3);
      dom.thumb.setAttribute("aria-valuemin", min);
      dom.thumb.setAttribute("aria-valuemax", max);
      dom.thumb.setAttribute("aria-valuenow", now);
      dom.announcement.textContent = label;
      expect((await run(dom.documentStub, "extra-high", "GPT-6")).status).toBe(
        "selection-unverified",
      );
      expect(dom.keys).toEqual([]);
    },
  );

  it("selects Pro from the observed Japanese 極高 tier for Astra GPT-6", async () => {
    const dom = buildDirectSlider(3, ["Instant", "Medium", "High", "極高", "Pro"]);
    dom.announcement.textContent = "極高、5件中4件目。";
    await expect(run(dom.documentStub, "pro", "GPT-6")).resolves.toEqual({
      status: "switched",
      label: "Pro",
    });
    expect(dom.keys).toEqual(["ArrowRight"]);
  });

  it("selects and verifies Pro on the direct slider without an Advanced row", async () => {
    const dom = buildDirectSlider(2);
    await expect(run(dom.documentStub, "pro")).resolves.toEqual({
      status: "switched",
      label: "Pro",
    });
    expect(dom.keys).toEqual(["ArrowRight", "ArrowRight"]);
    expect(dom.modelOpener.clicks).toBe(0);
  });

  it("accepts a directly verified Pro slider without sending any keys", async () => {
    const dom = buildDirectSlider(4);
    await expect(run(dom.documentStub, "pro")).resolves.toEqual({
      status: "already-selected",
      label: "Pro",
    });
    expect(dom.keys).toEqual([]);
  });

  it("recognizes Astra GPT-6's exact 6-prefixed effort owner and selects Pro through the direct slider", async () => {
    const dom = buildDirectSlider(2);
    dom.pill.textContent = "6 High";

    await expect(run(dom.documentStub, "pro", "GPT-6")).resolves.toEqual({
      status: "switched",
      label: "Pro",
    });
    expect(dom.keys).toEqual(["ArrowRight", "ArrowRight"]);
  });

  it("recognizes Astra GPT-6's Japanese 6-prefixed effort owner", async () => {
    const dom = buildDirectSlider(3, ["最速", "中程度", "高い", "非常に高い", "Pro"]);
    dom.pill.textContent = "6\n非常に高い";

    await expect(run(dom.documentStub, "pro", "GPT-6")).resolves.toEqual({
      status: "switched",
      label: "Pro",
    });
    expect(dom.keys).toEqual(["ArrowRight"]);
  });

  it.each(["6未知", "5.6 Pro"])(
    "does not claim %s as Astra GPT-6's effort owner",
    async (pillText) => {
      const dom = buildDirectSlider(2);
      dom.pill.textContent = pillText;

      expect((await run(dom.documentStub, "pro", "GPT-6")).status).toBe("chip-not-found");
      expect(dom.keys).toEqual([]);
    },
  );

  it("waits for the animated keyboard owner to become visible before changing power", async () => {
    const dom = buildDirectSlider(3);
    const originalRect = dom.control.getBoundingClientRect.bind(dom.control);
    let reads = 0;
    dom.control.getBoundingClientRect = () =>
      ++reads < 3 ? { width: 200, height: 0 } : originalRect();
    await expect(run(dom.documentStub, "pro")).resolves.toEqual({
      status: "switched",
      label: "Pro",
    });
    expect(dom.keys).toEqual(["ArrowRight"]);
  });

  it("waits for the keyboard owner to be mounted before changing power", async () => {
    const dom = buildDirectSlider(3);
    const query = dom.simple.querySelector.bind(dom.simple);
    let reads = 0;
    dom.simple.querySelector = (selector: string) =>
      selector === "[data-model-reasoning-effort-slider]" && ++reads < 3 ? null : query(selector);
    await expect(run(dom.documentStub, "pro")).resolves.toEqual({
      status: "switched",
      label: "Pro",
    });
    expect(dom.keys).toEqual(["ArrowRight"]);
  });

  it("fails without input when the keyboard owner never mounts", async () => {
    const dom = buildDirectSlider(3);
    dom.simple.children.length = 0;
    expect((await run(dom.documentStub, "pro")).status).toBe("selection-unverified");
    expect(dom.keys).toEqual([]);
  });

  it("fails without keyboard input when the direct slider remains hidden", async () => {
    const dom = buildDirectSlider(3);
    dom.control.getBoundingClientRect = () => ({ width: 200, height: 0 });
    expect((await run(dom.documentStub, "pro")).status).toBe("selection-unverified");
    expect(dom.keys).toEqual([]);
  });

  it.each([
    ["Portuguese", "Pro, 5 de 5."],
    ["Japanese", "Pro、5件中5件目。"],
    ["Unicode punctuation", "Pro—position 5 of 5"],
    ["fullwidth comma", "Pro，5/5"],
    ["whitespace", "Pro 5/5"],
    ["exact label", "Pro"],
  ])(
    "verifies Pro through a %s direct-slider announcement",
    async (_locale: string, announcement: string) => {
      const dom = buildDirectSlider(4);
      dom.announcement.textContent = announcement;

      await expect(run(dom.documentStub, "pro")).resolves.toEqual({
        status: "already-selected",
        label: "Pro",
      });
      expect(dom.keys).toEqual([]);
    },
  );

  it("verifies a localized non-Pro label without a comma delimiter", async () => {
    const dom = buildDirectSlider(3, ["Sofort", "Mittel", "Hoch", "Sehr hoch", "Pro"]);
    dom.announcement.textContent = "Sehr hoch – 4 von 5";

    await expect(run(dom.documentStub, "extra-high")).resolves.toEqual({
      status: "already-selected",
      label: "Sehr hoch",
    });
    expect(dom.keys).toEqual([]);
  });

  it("selects Pro while Japanese announcements update after each arrow key", async () => {
    const labels = ["最速", "中程度", "高い", "非常に高い", "Pro"];
    const dom = buildDirectSlider(2, labels);
    let index = 2;
    dom.announcement.textContent = "高い、5件中3件目。";
    dom.control.dispatchEvent = (event: unknown) => {
      const key = (event as { key?: string }).key;
      if (key !== "ArrowLeft" && key !== "ArrowRight") return true;
      dom.keys.push(key);
      index += key === "ArrowRight" ? 1 : -1;
      dom.thumb.setAttribute("aria-valuenow", String(index));
      dom.announcement.textContent = `${labels[index]}、5件中${index + 1}件目。`;
      return true;
    };

    await expect(run(dom.documentStub, "pro")).resolves.toEqual({
      status: "switched",
      label: "Pro",
    });
    expect(dom.keys).toEqual(["ArrowRight", "ArrowRight"]);
  });

  it.each([
    "Professional, 5 of 5",
    "Selected Pro, 5 of 5",
    "Pro5/5",
    "5 of 5",
    "Proé, 5 of 5",
    "ProЖ, 5 of 5",
    "Pro𝟙, 5 of 5",
    "Pro\u0338, 5 of 5",
    "Pro🙂, 5 of 5",
    "Pro\u200d, 5 of 5",
  ])("does not infer Pro from the direct-slider announcement %j", async (announcement: string) => {
    const dom = buildDirectSlider(4);
    dom.announcement.textContent = announcement;

    expect((await run(dom.documentStub, "pro")).status).toBe("selection-unverified");
    expect(dom.keys).toEqual([]);
  });

  it.each([
    ["light", "Instant", 4],
    ["standard", "Medium", 3],
    ["extended", "High", 2],
    ["extra-high", "Extra High", 1],
  ])(
    "selects %s on the direct slider without mistaking Pro for a lower tier",
    async (level, label, count) => {
      const dom = buildDirectSlider(4);
      await expect(run(dom.documentStub, String(level))).resolves.toEqual({
        status: "switched",
        label,
      });
      expect(dom.keys).toEqual(Array(count).fill("ArrowLeft"));
    },
  );

  it("does not infer Pro from the maximum numeric position", async () => {
    const dom = buildDirectSlider(4, ["Instant", "Medium", "High", "Extra High", "Extra High"]);
    expect((await run(dom.documentStub, "pro")).status).not.toMatch(
      /^(switched|already-selected)$/,
    );
    expect(dom.keys).toEqual([]);
  });

  it.each([
    ["light", "즉시"],
    ["standard", "중간"],
    ["extended", "높음"],
    ["extra-high", "매우 높음"],
    ["pro", "Pro"],
  ])("selects Korean %s through the direct slider", async (level, label) => {
    const dom = buildDirectSlider(level === "pro" ? 2 : 4, [
      "즉시",
      "중간",
      "높음",
      "매우 높음",
      "Pro",
    ]);
    await expect(run(dom.documentStub, level)).resolves.toEqual({ status: "switched", label });
    expect(dom.keys.length).toBeGreaterThan(0);
    expect(dom.modelOpener.clicks).toBe(0);
  });

  it("fails closed when the slider ignores keyboard input", async () => {
    const dom = buildDirectSlider(3);
    dom.control.dispatchEvent = () => true;
    expect((await run(dom.documentStub, "pro")).status).toBe("selection-unverified");
  });

  it("rejects numeric movement with a stale tier announcement", async () => {
    const dom = buildDirectSlider(3);
    dom.control.dispatchEvent = () => {
      dom.thumb.setAttribute("aria-valuenow", "4");
      return true;
    };
    expect((await run(dom.documentStub, "pro")).status).toBe("selection-unverified");
  });

  it("does not change an unsupported slider range or unknown tier", async () => {
    const dom = buildDirectSlider(3);
    dom.thumb.setAttribute("aria-valuemax", "5");
    expect((await run(dom.documentStub, "pro")).status).toBe("selection-unverified");
    expect(dom.keys).toEqual([]);
  });

  it("ignores an inactive slider view", async () => {
    const dom = buildDirectSlider(3);
    dom.simple.setAttribute("data-active", "false");
    expect((await run(dom.documentStub, "pro")).status).not.toMatch(
      /^(switched|already-selected)$/,
    );
    expect(dom.keys).toEqual([]);
  });

  it("selects Pro through the Effort submenu", async () => {
    const dom = buildDom("High");
    await expect(run(dom.documentStub, "pro")).resolves.toEqual({
      status: "switched",
      label: "Pro",
    });
    expect(dom.getSelectedTier()).toBe("Pro");
  });

  it("selects Pro through Japanese Advanced and Effort labels", async () => {
    const dom = buildDom("High");
    dom.advancedToggle.textContent = "詳細設定";
    dom.advancedToggle.setAttribute("aria-label", "詳細表示にする");
    dom.modelOpener.textContent = "モデルGPT-5.6 Sol";
    dom.effortOpener.textContent = "推論レベルHigh";
    ["最速", "中程度", "高い", "非常に高い", "Pro"].forEach((label, index) => {
      dom.tierRows[index]!.textContent = label;
    });

    const result = await run(dom.documentStub, "pro");
    expect(dom.advancedToggle.clicks).toBeGreaterThan(0);
    expect(dom.modelOpener.clicks).toBe(0);
    expect(dom.effortOpener.clicks).toBeGreaterThan(0);
    expect(result).toEqual({
      status: "switched",
      label: "Pro",
    });
    expect(dom.getSelectedTier()).toBe("Pro");
  });

  it("selects Pro through the renamed Japanese effort label", async () => {
    const dom = buildDom("High");
    dom.advancedToggle.textContent = "詳細設定";
    dom.effortOpener.textContent = "思考量High";
    ["最速", "中程度", "高い", "非常に高い", "Pro"].forEach((label, index) => {
      dom.tierRows[index]!.textContent = label;
    });

    const result = await run(dom.documentStub, "pro");
    expect(dom.effortOpener.clicks).toBeGreaterThan(0);
    expect(result).toEqual({
      status: "switched",
      label: "Pro",
    });
    expect(dom.getSelectedTier()).toBe("Pro");
  });

  it("selects Japanese Extra High without matching High", async () => {
    const dom = buildDom("High");
    dom.advancedToggle.textContent = "詳細設定";
    dom.effortOpener.textContent = "推論レベル高い";
    ["最速", "中程度", "高い", "非常に高い", "Pro"].forEach((label, index) => {
      dom.tierRows[index]!.textContent = label;
    });

    await expect(run(dom.documentStub, "extra-high")).resolves.toEqual({
      status: "switched",
      label: "非常に高い",
    });
    expect(dom.tierRows[2]!.clicks).toBe(0);
    expect(dom.tierRows[3]!.clicks).toBeGreaterThan(0);
  });

  it("expands the collapsed Advanced view before reading the tiers", async () => {
    const dom = buildDom("High");
    await run(dom.documentStub, "pro");
    expect(dom.advancedToggle.clicks).toBeGreaterThan(0);
  });

  it.each([
    ["light", "즉시", 0],
    ["standard", "중간", 1],
    ["extended", "높음", 2],
    ["extra-high", "매우 높음", 3],
    ["pro", "Pro", 4],
  ])(
    "selects Korean %s without confusing neighboring tiers",
    async (level, label, selectedIndex) => {
      const dom = buildDom("높음");
      dom.advancedToggle.textContent = "고급";
      dom.advancedToggle.setAttribute("aria-label", "고급");
      dom.modelOpener.textContent = "모델GPT-5.6 Sol";
      dom.effortOpener.textContent = "추론 수준Pro";
      ["즉시", "중간", "높음", "매우 높음", "Pro"].forEach((text, index) => {
        dom.tierRows[index]!.textContent = text;
      });
      // Extra High preceding High catches a suffix matcher that would pick it first.
      if (level === "extended") {
        dom.tierRows[2]!.textContent = "매우 높음";
        dom.tierRows[3]!.textContent = "높음";
        selectedIndex = 3;
      }
      const result = await run(dom.documentStub, String(level));
      expect(result).toEqual({ status: "switched", label });
      dom.tierRows.forEach((row, index) => expect(row.clicks > 0).toBe(index === selectedIndex));
      expect(dom.modelOpener.clicks).toBe(0);
    },
  );

  it("normalizes decomposed Hangul in a Korean effort opener", async () => {
    const dom = buildDom("High");
    dom.advancedToggle.textContent = "고급".normalize("NFD");
    dom.advancedToggle.setAttribute("aria-label", "고급".normalize("NFD"));
    dom.effortOpener.textContent = "추론 수준Pro".normalize("NFD");
    ["즉시", "중간", "높음", "매우 높음", "Pro"].forEach((text, index) => {
      dom.tierRows[index]!.textContent = text.normalize("NFD");
    });
    await expect(run(dom.documentStub, "pro")).resolves.toEqual({
      status: "switched",
      label: "Pro",
    });
  });

  it("reports Pro as already selected without clicking again", async () => {
    const dom = buildDom("Pro");
    await expect(run(dom.documentStub, "pro")).resolves.toEqual({
      status: "already-selected",
      label: "Pro",
    });
    const proRow = dom.tierRows[4];
    expect(proRow?.clicks).toBe(0);
  });

  it("still reaches non-Pro tiers through the same submenu", async () => {
    const dom = buildDom("High");
    await expect(run(dom.documentStub, "extra-high")).resolves.toEqual({
      status: "switched",
      label: "Extra High",
    });
    expect(dom.getSelectedTier()).toBe("Extra High");
  });

  it("never lands on Pro when a lower tier was requested", async () => {
    const dom = buildDom("Pro");
    await run(dom.documentStub, "extended");
    expect(dom.getSelectedTier()).toBe("High");
  });

  it("descends past a Model opener whose label contains Pro", async () => {
    // The Model row names the active model and can read "ModelGPT-5.6 Pro". It has
    // the same shape as the Effort opener, so a Pro request must not click it.
    const dom = buildDom("High");
    dom.modelOpener.textContent = "ModelGPT-5.6 Pro";
    await expect(run(dom.documentStub, "pro")).resolves.toEqual({
      status: "switched",
      label: "Pro",
    });
    expect(dom.modelOpener.clicks).toBe(0);
    expect(dom.effortOpener.clicks).toBeGreaterThan(0);
    expect(dom.getSelectedTier()).toBe("Pro");
  });

  it("refuses to guess the Effort opener in an unrecognized language", async () => {
    const dom = buildDom("High");
    dom.effortOpener.textContent = "Nivå Hög";
    dom.modelOpener.textContent = "Modell GPT-5.6 Pro";
    const result = await run(dom.documentStub, "pro");
    expect(result.status).not.toBe("switched");
    expect(dom.modelOpener.clicks).toBe(0);
    expect(dom.getSelectedTier()).toBe("High");
  });

  it("does not mistake a localized Advanced toggle for an effort tier", async () => {
    // German "Erweitert" is both the Advanced disclosure label and one of the
    // `extended` tier tokens. Matching it as a tier would satisfy the flat scan,
    // skip the descent, and click the toggle instead of an effort row.
    const dom = buildDom("Instant");
    dom.advancedToggle.textContent = "Erweitert";
    await expect(run(dom.documentStub, "extended")).resolves.toEqual({
      status: "switched",
      label: "High",
    });
    expect(dom.getSelectedTier()).toBe("High");
    expect(dom.effortOpener.clicks).toBeGreaterThan(0);
  });

  it("never settles on Pro for a lower tier when no model is supplied", async () => {
    // With no desiredModel the model kind is inferred from the composer pill. A pill
    // showing the Pro *effort* must not read as a Pro *model*, or the Pro-row
    // exclusion lifts and an `extended` request can match a Pro row carrying an
    // extended token — Chinese "Pro 深度模式" contains 深度, an extended token.
    const dom = buildDom("Pro");
    dom.tierRows[4]!.textContent = "Pro 深度模式";
    const result = await run(dom.documentStub, "extended", null);
    // Declining to act is fine (the tab stays where it was, and the caller warns).
    // Reporting Pro as satisfying `extended` is not.
    expect(dom.tierRows[4]?.clicks).toBe(0);
    if (result.status === "switched" || result.status === "already-selected") {
      expect(result.label ?? "").not.toContain("Pro");
    }
  });

  it("keeps Pro out of effort-owner classification", () => {
    // LEVEL_TOKENS classifies controls and menus as effort owners; TARGET_LEVEL_TOKENS
    // adds Pro for target matching only. Merging them would make a model pill reading
    // "Pro" look like the effort pill, and a model menu listing Instant/Pro look like
    // a tier list.
    const expression = buildThinkingTimeExpressionForTest("pro", "gpt-5.6-sol");
    const classifier = expression.slice(
      expression.indexOf("const LEVEL_TOKENS"),
      expression.indexOf("const TARGET_LEVEL_TOKENS"),
    );
    expect(classifier).not.toContain("pro: ['pro']");
    expect(expression).toContain("const TARGET_LEVEL_TOKENS = { ...LEVEL_TOKENS, pro: ['pro'] }");
    expect(expression).toContain("Object.values(LEVEL_TOKENS).some((tokens) => matchesTokens");
  });

  it("fails closed for every unconfirmed explicit Pro status", async () => {
    // Pro is expensive and rate-limited: an unconfirmed selection must abort rather
    // than silently submit at whatever cheaper tier the tab happened to be on.
    const statuses = [
      "chip-not-found",
      "menu-not-found",
      "option-not-found",
      "selection-unverified",
      "model-kind-not-found",
      "unknown-status",
      undefined,
    ] as const;

    for (const status of statuses) {
      const runtime = {
        evaluate: async () => ({
          result: { value: status === undefined ? undefined : { status } },
        }),
      };
      await expect(
        ensureThinkingTime(runtime as never, "pro", (() => {}) as never, "gpt-5.6-sol"),
      ).rejects.toThrow(/refusing to submit without confirmed Pro\./);
    }
  });

  it("does not claim the previous effort survived an unverified click", async () => {
    const lines: string[] = [];
    const runtime = {
      evaluate: async () => ({ result: { value: { status: "selection-unverified" } } }),
    };
    await ensureThinkingTime(
      runtime as never,
      "extended",
      ((line: string) => lines.push(line)) as never,
      "gpt-5.6-sol",
    );
    const logged = lines.join(" ");
    expect(logged).toContain("unconfirmed");
    expect(logged).not.toContain("keeping the effort already selected");
  });

  it("never touches a tier row while hunting for the opener", async () => {
    // Regression guard: an opener matcher that accepted a tier row would change the
    // effort on hover alone, before any click.
    const dom = buildDom("High");
    const decoy = dom.tierRows[4];
    dom.effortOpener.textContent = "Nivå Hög";
    await run(dom.documentStub, "pro");
    expect(decoy?.clicks).toBe(0);
    expect(dom.getSelectedTier()).toBe("High");
  });
  type DisabledProbeResult = {
    status: string;
    label?: string | null;
    notice?: string | null;
    diagnostic?: {
      menus?: Array<{ items?: Array<Record<string, unknown>> }>;
    };
  };

  function disabledDom() {
    const dom = buildDom("High");
    const option = dom.tierRows[4]!;
    option.setAttribute("aria-disabled", "true");
    option.setAttribute("data-state", "unchecked");
    return { dom, option };
  }

  type PickerDomStub = {
    documentStub: {
      querySelectorAll: (selector: string) => Node[];
      getElementById: (id: string) => Node | null;
      dispatchEvent: (event: unknown) => boolean;
    };
  };

  it("keeps closing until the menu is gone when a tooltip layer eats the first Escape", async () => {
    // Radix tooltip content is its own dismissable layer, and the topmost layer
    // consumes Escape. One blind Escape would leave the effort menu open, which the
    // non-strict caller then submits underneath.
    const { dom } = disabledDom();
    const stub = dom.documentStub as PickerDomStub["documentStub"];
    let escapes = 0;
    let menusOpen = true;
    stub.dispatchEvent = (event: unknown) => {
      if (String((event as { key?: string }).key) === "Escape") {
        escapes += 1;
        // The first Escape only dismisses the tooltip layer.
        if (escapes >= 2) menusOpen = false;
      }
      return true;
    };
    const querySelectorAll = stub.querySelectorAll;
    stub.querySelectorAll = (selector: string) => {
      const menuQuery = selector.includes('role="menu"') || selector.includes("data-radix");
      if (menuQuery && !menusOpen) return [];
      return querySelectorAll(selector);
    };
    await expect(run(dom.documentStub, "pro", "gpt-5.5-pro")).resolves.toMatchObject({
      status: "option-disabled",
    });
    expect(escapes).toBeGreaterThanOrEqual(2);
    expect(menusOpen).toBe(false);
  });

  it("uses an already-associated role=tooltip target when this hover adds nothing", async () => {
    // Pass 3: row-owned but not causal. A tooltip that was already open for this row
    // is the best evidence available when the hover adds no association, and the
    // static-description helper deliberately builds a target WITHOUT role=tooltip, so
    // without this case the third pass is never exercised.
    const { dom, option } = disabledDom();
    const described = new Node("Limit reached. Try again after Aug 16, 2026.");
    described.setAttribute("role", "tooltip");
    option.setAttribute("aria-describedby", "open-tip");
    const getElementById = dom.documentStub.getElementById;
    dom.documentStub.getElementById = (id: string) =>
      id === "open-tip" ? described : getElementById(id);
    await expect(run(dom.documentStub, "pro", "gpt-5.5-pro")).resolves.toMatchObject({
      status: "option-disabled",
      notice: "Limit reached. Try again after Aug 16, 2026.",
    });
  });

  // Radix APPENDS its tooltip id to whatever aria-describedby the app already set,
  // and only while the tooltip is open. This helper reproduces that transition: a
  // pre-existing description stays, and the tooltip id (plus its node) appears only
  // after this row is hovered.
  function appendTooltipOnHover(
    dom: PickerDomStub,
    option: Node,
    id: string,
    text: string,
    opts: { role?: string | null; polls?: number } = {},
  ) {
    const { role = "tooltip", polls = 2 } = opts;
    const described = new Node(text);
    if (role) described.setAttribute("role", role);
    let hovered = false;
    let seen = 0;
    const baseDescribedBy = option.getAttribute("aria-describedby") || "";
    const originalDispatch = option.dispatchEvent.bind(option);
    option.dispatchEvent = (event: unknown) => {
      const type = String((event as { type?: string }).type ?? "");
      if (type.startsWith("pointer") || type.startsWith("mouse")) {
        hovered = true;
        option.setAttribute("aria-describedby", `${baseDescribedBy} ${id}`.trim());
      }
      return originalDispatch(event);
    };
    const getElementById = dom.documentStub.getElementById;
    dom.documentStub.getElementById = (candidate: string) => {
      if (candidate !== id) return getElementById(candidate);
      if (!hovered) return null;
      seen += 1;
      return seen >= polls ? described : null;
    };
    return described;
  }

  // A static description the row already carried: row ownership, but not this
  // hover's reason.
  function describeStatically(dom: PickerDomStub, option: Node, id: string, text: string) {
    const described = new Node(text);
    const existing = option.getAttribute("aria-describedby") || "";
    option.setAttribute("aria-describedby", `${existing} ${id}`.trim());
    const getElementById = dom.documentStub.getElementById;
    dom.documentStub.getElementById = (candidate: string) =>
      candidate === id ? described : getElementById(candidate);
    return described;
  }

  // An unrelated tooltip that mounts DURING this hover, which is what defeats a
  // novelty-based rule.
  function addUnrelatedTooltipOnHover(dom: PickerDomStub, option: Node, text: string) {
    const tooltip = new Node(text);
    tooltip.setAttribute("role", "tooltip");
    let hovered = false;
    const originalDispatch = option.dispatchEvent.bind(option);
    option.dispatchEvent = (event: unknown) => {
      const type = String((event as { type?: string }).type ?? "");
      if (type.startsWith("pointer") || type.startsWith("mouse")) hovered = true;
      return originalDispatch(event);
    };
    const querySelectorAll = dom.documentStub.querySelectorAll;
    dom.documentStub.querySelectorAll = (selector: string) => {
      if (!selector.includes('[role="tooltip"]')) return querySelectorAll(selector);
      return hovered ? [tooltip] : [];
    };
    return tooltip;
  }

  it("returns option-disabled without clicking an aria-disabled row", async () => {
    const { dom, option } = disabledDom();
    await expect(run(dom.documentStub, "pro", "gpt-5.5-pro")).resolves.toMatchObject({
      status: "option-disabled",
      label: "Pro",
      notice: null,
    });
    expect(option.clicks).toBe(0);
  });

  it("splits multiple aria-describedby ids on any whitespace", async () => {
    // Guards the injected /\\s+/: if it ever cooks down to /s+/ the appended id is
    // never separated from the pre-existing ones and the notice vanishes.
    const { dom, option } = disabledDom();
    describeStatically(dom, option, "decoy-a", "Pro is the highest reasoning tier");
    describeStatically(dom, option, "decoy-b", "Keyboard shortcut");
    option.setAttribute("aria-describedby", "decoy-a \t decoy-b");
    appendTooltipOnHover(
      dom,
      option,
      "tier-notice",
      "Limit reached. Try again after Aug 16, 2026.",
    );
    await expect(run(dom.documentStub, "pro", "gpt-5.5-pro")).resolves.toMatchObject({
      status: "option-disabled",
      notice: "Limit reached. Try again after Aug 16, 2026.",
    });
  });

  it("prefers the tooltip this hover appended over a static description", async () => {
    // Radix keeps an app-supplied description and appends its own id, so mere
    // presence of aria-describedby proves the ROW but not the REASON. Returning the
    // static blurb would hand the caller a confident wrong answer.
    const { dom, option } = disabledDom();
    describeStatically(dom, option, "tier-help", "Pro is the highest reasoning tier");
    appendTooltipOnHover(
      dom,
      option,
      "tier-notice",
      "Limit reached. Try again after Aug 16, 2026.",
    );
    await expect(run(dom.documentStub, "pro", "gpt-5.5-pro")).resolves.toMatchObject({
      status: "option-disabled",
      notice: "Limit reached. Try again after Aug 16, 2026.",
    });
  });

  it("ignores an unrelated tooltip that opens during this hover", async () => {
    const { dom, option } = disabledDom();
    // Novelty is not ownership: another control's armed open-delay can fire inside
    // this hover's window, and its date has nothing to do with this tier.
    addUnrelatedTooltipOnHover(dom, option, "Limit reached. Try again after Dec 31, 2099.");
    await expect(run(dom.documentStub, "pro", "gpt-5.5-pro")).resolves.toMatchObject({
      status: "option-disabled",
      notice: null,
    });
  });

  it("lets the appended association win over a static title", async () => {
    // title is consulted only after the association poll expires, so a permanent
    // tooltip attribute cannot preempt the real reason while it is still mounting.
    const { dom, option } = disabledDom();
    option.setAttribute("title", "Highest reasoning tier");
    // polls high enough that the association is still mounting across several poll
    // iterations: with a lower value the tooltip resolves inside the first
    // iteration and the test could not detect a title that preempts it.
    appendTooltipOnHover(
      dom,
      option,
      "tier-notice",
      "Limit reached. Try again after Aug 16, 2026.",
      {
        polls: 6,
      },
    );
    await expect(run(dom.documentStub, "pro", "gpt-5.5-pro")).resolves.toMatchObject({
      status: "option-disabled",
      notice: "Limit reached. Try again after Aug 16, 2026.",
    });
  });

  it("falls back to the row's title attribute when nothing associates", async () => {
    const { dom, option } = disabledDom();
    option.setAttribute("title", "Limit reached. Try again after Aug 16, 2026.");
    await expect(run(dom.documentStub, "pro", "gpt-5.5-pro")).resolves.toMatchObject({
      status: "option-disabled",
      notice: "Limit reached. Try again after Aug 16, 2026.",
    });
  });

  it("redacts the disabled row's label", async () => {
    const { dom, option } = disabledDom();
    option.textContent = "Pro  contact\nsupport@example.com now";
    const result = (await run(dom.documentStub, "pro", "gpt-5.5-pro")) as DisabledProbeResult;
    expect(result.label).toBe("Pro contact [redacted-email] now");
  });

  it('treats data-disabled="false" as enabled and still clicks the row', async () => {
    const dom = buildDom("High");
    const option = dom.tierRows[4]!;
    option.setAttribute("data-disabled", "false");
    const result = (await run(dom.documentStub, "pro", "gpt-5.5-pro")) as DisabledProbeResult;
    expect(result.status).not.toBe("option-disabled");
    expect(option.clicks).toBe(1);
  });

  it("refuses a row that is disabled even while it is the selected effort", async () => {
    // Deliberate ordering: disabled wins over already-selected. Being checked does
    // not prove the tier is still usable, and refusing costs nothing, while
    // submitting may spend a request and come back silently degraded. A future
    // cleanup that hoists the selected check above the disabled check must fail
    // here.
    const dom = buildDom("Pro");
    const option = dom.tierRows[4]!;
    option.setAttribute("aria-disabled", "true");
    const result = (await run(dom.documentStub, "pro", "gpt-5.5-pro")) as DisabledProbeResult;
    expect(result.status).toBe("option-disabled");
    expect(option.clicks).toBe(0);
  });
  it("returns a null notice when no tooltip renders", async () => {
    const { dom } = disabledDom();
    await expect(run(dom.documentStub, "pro", "gpt-5.5-pro")).resolves.toMatchObject({
      status: "option-disabled",
      notice: null,
    });
  });

  it("includes disabled state attributes in picker diagnostics", async () => {
    const { dom } = disabledDom();
    const result = (await run(dom.documentStub, "pro", "gpt-5.5-pro")) as DisabledProbeResult;
    // The effort rows live in the submenu, so scan every captured menu: the
    // assertion is about the disabled attributes reaching the diagnostic, not
    // about which menu index the harness happens to expose them under.
    const items = (result.diagnostic?.menus ?? []).flatMap((menu) => menu.items ?? []);
    const item = items.find((entry) => entry.ariaDisabled === "true");
    expect(item).toMatchObject({ ariaDisabled: "true", dataDisabled: null, disabled: true });
  });

  it("throws ThinkingTierUnavailableError when disabled Pro is requested", async () => {
    const runtime = {
      evaluate: async () => ({
        result: {
          value: {
            status: "option-disabled",
            label: "Pro",
            notice: "Limit reached. Try again after Aug 16, 2026.",
          },
        },
      }),
    };
    const strictSelection = ensureThinkingTime(
      runtime as never,
      "pro",
      (() => {}) as never,
      "gpt-5.5-pro",
    );
    await expect(strictSelection).rejects.toBeInstanceOf(ThinkingTierUnavailableError);
    await expect(strictSelection).rejects.toMatchObject({
      name: "ThinkingTierUnavailableError",
      category: "browser-automation",
      message:
        "Thinking time: Pro is unavailable on this account (Limit reached. Try again after Aug 16, 2026.); refusing to submit without confirmed Pro. Choose an available --model or --browser-thinking-time, or use --browser-model-strategy current to keep the browser selection.",
      requestedLevel: "pro",
      requestedLabel: "Pro",
      optionLabel: "Pro",
      notice: "Limit reached. Try again after Aug 16, 2026.",
      confirmedTarget: "Pro",
      details: {
        stage: "thinking-tier-unavailable",
        requestedLevel: "pro",
        requestedLabel: "Pro",
        optionLabel: "Pro",
        notice: "Limit reached. Try again after Aug 16, 2026.",
        confirmedTarget: "Pro",
      },
    });

    const logs: string[] = [];
    await expect(
      ensureThinkingTime(
        runtime as never,
        "extended",
        ((line: string) => logs.push(line)) as never,
        null,
      ),
    ).resolves.toMatchObject({ status: "unverified", verified: false });
    expect(logs.join(" ")).toContain("Limit reached. Try again after Aug 16, 2026.");
  });

  it("names the requested tier, not a hard-coded one, in the strict error", async () => {
    // Extended on a Pro model is the other strict path, and its confirmation
    // target must follow the request instead of being spelled out for Pro alone.
    const runtime = {
      evaluate: async () => ({
        result: {
          value: {
            status: "option-disabled",
            label: "Pro Extended",
            notice: "Unavailable on this plan.",
          },
        },
      }),
    };
    await expect(
      ensureThinkingTime(runtime as never, "extended", (() => {}) as never, "gpt-5.5-pro"),
    ).rejects.toMatchObject({
      name: "ThinkingTierUnavailableError",
      requestedLevel: "extended",
      confirmedTarget: "Pro Extended",
      message: expect.stringContaining("refusing to submit without confirmed Pro Extended"),
    });
  });

  it("keeps the current effort when IfAvailable sees a disabled row", async () => {
    const runtime = {
      evaluate: async () => ({
        result: {
          value: {
            status: "option-disabled",
            label: "Pro",
            notice: "Limit reached. Try again after Aug 16, 2026.",
          },
        },
      }),
    };
    const logs: string[] = [];
    await expect(
      ensureThinkingTimeIfAvailable(
        runtime as never,
        "pro",
        ((line: string) => logs.push(line)) as never,
        "gpt-5.5-pro",
      ),
    ).resolves.toBe(false);
    const logged = logs.join(" ");
    expect(logged).toContain("keeping the effort already selected in ChatGPT");
    expect(logged).not.toContain("continuing with default");
  });
});

describe("thinking-effort selection evidence", () => {
  it("does not report a disabled requested option as the resolved selection", async () => {
    const runtime = {
      evaluate: async () => ({
        result: { value: { status: "option-disabled", label: "Standard", notice: "Unavailable" } },
      }),
    };
    const evidence = await ensureThinkingTime(runtime as never, "standard", () => {}, null);
    expect(evidence).toMatchObject({
      requestedLevel: "standard",
      verified: false,
      resolvedLabel: null,
    });
  });
  it("records a verified record when the Pro row was already selected", async () => {
    const runtime = {
      evaluate: async () => ({
        result: { value: { status: "already-selected", label: "Pro", modelKind: "pro" } },
      }),
    };
    const evidence = await ensureThinkingTime(
      runtime as never,
      "pro",
      (() => {}) as never,
      "gpt-5.6-sol",
    );
    expect(evidence).toMatchObject({
      requestedLevel: "pro",
      status: "already-selected",
      resolvedLabel: "Pro",
      verified: true,
      strictFailClosed: true,
      observedModelKind: "pro",
      source: "chatgpt-thinking-picker",
    });
    expect(Date.parse(evidence.capturedAt)).not.toBeNaN();
  });

  it("records a verified record when the picker switched to Pro", async () => {
    const runtime = {
      evaluate: async () => ({
        result: { value: { status: "switched", label: "Pro" } },
      }),
    };
    const evidence = await ensureThinkingTime(
      runtime as never,
      "pro",
      (() => {}) as never,
      "gpt-5.6-sol",
    );
    expect(evidence).toMatchObject({ status: "switched", verified: true, strictFailClosed: true });
  });

  it("never returns an unverified record for a strict Pro request", async () => {
    // The whole point of fail-closed: a strict request either produces confirmed
    // evidence or throws before submit. It must never resolve to verified:false,
    // because a persisted unverified record would still read as "the run happened".
    const degraded = [
      "option-disabled",
      "chip-not-found",
      "menu-not-found",
      "option-not-found",
      "selection-unverified",
      "model-kind-not-found",
      "unknown-status",
      undefined,
    ] as const;
    for (const status of degraded) {
      const runtime = {
        evaluate: async () => ({
          result: { value: status === undefined ? undefined : { status } },
        }),
      };
      await expect(
        ensureThinkingTime(runtime as never, "pro", (() => {}) as never, "gpt-5.6-sol"),
      ).rejects.toThrow();
    }
  });

  it("marks a non-strict degraded selection unverified rather than silently succeeding", async () => {
    const runtime = {
      evaluate: async () => ({ result: { value: { status: "selection-unverified" } } }),
    };
    const evidence = await ensureThinkingTime(
      runtime as never,
      "standard",
      (() => {}) as never,
      null,
    );
    expect(evidence).toMatchObject({
      requestedLevel: "standard",
      status: "unverified",
      verified: false,
      strictFailClosed: false,
    });
  });
});

it("requires confirmed evidence for the public Max tier", async () => {
  const Runtime = {
    evaluate: async () => ({ result: { value: { status: "option-not-found" } } }),
  } as never;
  await expect(
    ensureThinkingTime(Runtime, "max", () => {}, "GPT-6.2 Astra", "GPT-6.2 Astra"),
  ).rejects.toThrow("refusing to submit without confirmed Max");
});
