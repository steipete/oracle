import { describe, expect, it, vi } from "vitest";
import {
  assertResolvedModelSelectionForTest,
  buildComposerSignalMatchersForTest,
  buildModelMatchersLiteralForTest,
  buildModelSelectionExpressionForTest,
  ensureModelSelection,
} from "../../src/browser/actions/modelSelection.js";

const expectContains = (arr: string[], value: string) => {
  expect(arr).toContain(value);
};

const evaluateImmediateModelSelectionExpression = (
  targetModel: string,
  buttonLabel: string,
  composerLabel = "",
  proPillLabel = "",
  modernCheckedModel?: string,
  strategy: "select" | "current" = "select",
): unknown => {
  const expression = buildModelSelectionExpressionForTest(targetModel, strategy);
  const modelButton = {
    textContent: modernCheckedModel ? `Thinking effortThinking effort${buttonLabel}` : buttonLabel,
    innerText: buttonLabel,
    id: modernCheckedModel ? "current-model-trigger" : "",
  };
  const currentRadio = modernCheckedModel
    ? {
        textContent: modernCheckedModel,
        getAttribute: (name: string) => (name === "aria-checked" ? "true" : null),
      }
    : null;
  const currentMenu = modernCheckedModel
    ? {
        getAttribute: (name: string) => (name === "aria-labelledby" ? modelButton.id : null),
        querySelector: (selector: string) => {
          if (selector === "[data-model-picker-view]") return {};
          if (selector.includes('[data-model-picker-view] [role="menuitemradio"]')) {
            return currentRadio;
          }
          return null;
        },
      }
    : null;
  const composerSignal = composerLabel ? { textContent: composerLabel } : null;
  const proPill = proPillLabel
    ? {
        textContent: proPillLabel,
        getAttribute: (name: string) => (name === "aria-label" ? proPillLabel : null),
        matches: (selector: string) => selector.includes("__composer-pill"),
      }
    : null;
  const documentStub = {
    querySelector: (selector: string) => {
      if (selector.includes("model-switcher-dropdown-button")) {
        return modelButton;
      }
      if (selector.includes("__composer-pill") || selector.includes("Pro, click to remove")) {
        return null;
      }
      if (selector.includes("composer")) {
        return composerSignal;
      }
      return null;
    },
    querySelectorAll: (selector: string) =>
      currentMenu && selector.includes('[role="menu"]') ? [currentMenu] : proPill ? [proPill] : [],
    title: "",
    body: { innerText: "" },
  };
  const performanceStub = { now: () => 0 };
  const windowStub = { location: { href: "https://chatgpt.com/" } };
  const EventTargetStub = class {};
  const MouseEventStub = class {};
  const evaluate = new Function(
    "document",
    "performance",
    "setTimeout",
    "window",
    "EventTarget",
    "MouseEvent",
    `return ${expression};`,
  ) as (
    document: unknown,
    performance: unknown,
    setTimeout: unknown,
    window: unknown,
    EventTarget: unknown,
    MouseEvent: unknown,
  ) => unknown;

  return evaluate(
    documentStub,
    performanceStub,
    () => 0,
    windowStub,
    EventTargetStub,
    MouseEventStub,
  );
};

const evaluateMenuModelSelectionExpression = async (
  targetModel: string,
  option:
    | { label: string; testId?: string; selectedButtonLabel?: string }
    | Array<{ label: string; testId?: string; selectedButtonLabel?: string }>,
  extraMenus: unknown[] = [],
): Promise<unknown> => {
  class FakeEventTarget {
    dispatchEvent(_event: unknown): boolean {
      return true;
    }
  }

  class FakeElement extends FakeEventTarget {
    constructor(
      public textContent: string,
      private readonly attributes: Record<string, string> = {},
      private readonly children: readonly FakeElement[] = [],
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
      if (selector.startsWith('[role="menuitemradio"]')) {
        return this.children.find((item) => item.getAttribute("role") === "menuitemradio") ?? null;
      }
      if (selector.includes("model-switcher-")) {
        return (
          this.children.find((child) =>
            child.getAttribute("data-testid")?.startsWith("model-switcher-"),
          ) ?? null
        );
      }
      return null;
    }

    querySelectorAll(_selector: string): FakeElement[] {
      if (_selector.includes("aria-haspopup")) return [];
      if (_selector.startsWith('[role="menuitemradio"]'))
        return this.children.filter((item) => item.getAttribute("role") === "menuitemradio");
      return [...this.children];
    }

    closest(selector: string): FakeElement | null {
      return selector.startsWith('[role="menu"]') ? menu : null;
    }

    override dispatchEvent(event: unknown): boolean {
      this.onDispatch?.();
      return super.dispatchEvent(event);
    }
  }

  class FakeMouseEvent {
    readonly type: string;
    readonly init?: unknown;

    constructor(type: string, init?: unknown) {
      this.type = type;
      this.init = init;
    }
  }

  const expression = buildModelSelectionExpressionForTest(targetModel);
  const modelButton = new FakeElement("ChatGPT", {
    "data-testid": "model-switcher-dropdown-button",
    "aria-controls": "model-menu",
  });
  const options = Array.isArray(option) ? option : [option];
  const modelOptions = options.map(
    (item) =>
      new FakeElement(
        item.label,
        item.selectedButtonLabel
          ? { role: "menuitemradio", "aria-checked": "false" }
          : item.testId
            ? { "data-testid": item.testId }
            : {},
        [],
        () => {
          modelButton.textContent = item.selectedButtonLabel ?? item.label;
          if (item.selectedButtonLabel) {
            for (const candidate of modelOptions) {
              candidate.setAttribute(
                "aria-checked",
                candidate.textContent === item.label ? "true" : "false",
              );
            }
          }
        },
      ),
  );
  const menu = new FakeElement(
    options.map((item) => item.label).join(" "),
    { role: "menu" },
    modelOptions,
  );
  Object.assign(menu, { id: "model-menu" });
  const menus = [...extraMenus, menu];
  const documentStub = {
    querySelector: (selector: string) => {
      if (selector.includes("model-switcher-dropdown-button")) {
        return modelButton;
      }
      if (selector.includes("composer-model-picker-slider-advanced-view")) {
        return modelOptions.find((item) => item.getAttribute("aria-checked") === "true") ?? null;
      }
      if (selector.includes('role="menu"') || selector.includes("data-radix")) {
        return menu;
      }
      return null;
    },
    querySelectorAll: (selector: string) => {
      if (selector.includes('role="menu"') || selector.includes("data-radix")) {
        return menus;
      }
      return [];
    },
    title: "",
    body: { innerText: "" },
    dispatchEvent: () => true,
  };
  let fakeNow = 0;
  const performanceStub = { now: () => fakeNow };
  const windowStub = { location: { href: "https://chatgpt.com/" } };
  const immediateSetTimeout = (handler: TimerHandler, delay = 0): number => {
    fakeNow += typeof delay === "number" ? delay : 0;
    if (typeof handler === "function") {
      handler();
    }
    return 0;
  };
  const evaluate = new Function(
    "document",
    "performance",
    "setTimeout",
    "window",
    "EventTarget",
    "MouseEvent",
    "HTMLElement",
    `return ${expression};`,
  ) as (
    document: unknown,
    performance: unknown,
    setTimeout: unknown,
    window: unknown,
    EventTarget: unknown,
    MouseEvent: unknown,
    HTMLElement: unknown,
  ) => unknown;

  return await Promise.resolve(
    evaluate(
      documentStub,
      performanceStub,
      immediateSetTimeout,
      windowStub,
      FakeEventTarget,
      FakeMouseEvent,
      FakeElement,
    ),
  );
};

const evaluateIntelligenceModelSelectionExpression = async (
  targetModel: string,
  initialButtonLabel = "Extra High",
  includeInstant = true,
  includeGpt56 = false,
  initialVersion: "5.5" | "5.6" = includeGpt56 ? "5.6" : "5.5",
  preserveButtonLabelOnVersionChange = false,
): Promise<unknown> => {
  class FakeEventTarget {
    dispatchEvent(_event: unknown): boolean {
      return true;
    }
  }

  class FakeMouseEvent {
    readonly type: string;
    readonly init?: unknown;

    constructor(type: string, init?: unknown) {
      this.type = type;
      this.init = init;
    }
  }

  let intelligenceMenuOpen = false;
  let gpt55SubmenuOpen = false;
  let modelButton: FakeElement;
  let proPillActive = initialButtonLabel.toLowerCase().includes("pro");

  class FakeElement extends FakeEventTarget {
    constructor(
      public textContent: string,
      private readonly attributes: Record<string, string> = {},
      private readonly children: readonly FakeElement[] = [],
      private readonly onDispatch?: (event: unknown) => void,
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
      if (selector.includes("model-switcher-")) {
        return (
          this.children.find((child) =>
            child.getAttribute("data-testid")?.startsWith("model-switcher-"),
          ) ?? null
        );
      }
      return null;
    }

    querySelectorAll(_selector: string): FakeElement[] {
      return [...this.children];
    }

    closest(selector: string): FakeElement | null {
      if (selector.includes("role")) return this;
      return null;
    }

    matches(selector: string): boolean {
      if (
        selector.includes("__composer-pill") &&
        this.attributes.class?.includes("__composer-pill")
      ) {
        return true;
      }
      return selector.includes("aria-haspopup") && this.attributes["aria-haspopup"] === "menu";
    }

    getBoundingClientRect(): { width: number; height: number } {
      return { width: 120, height: 36 };
    }

    override dispatchEvent(event: unknown): boolean {
      this.onDispatch?.(event);
      return super.dispatchEvent(event);
    }
  }

  const fiveFive = new FakeElement(
    "5.5",
    {
      role: "menuitemradio",
      "aria-checked": initialVersion === "5.5" ? "true" : "false",
      "data-state": initialVersion === "5.5" ? "checked" : "unchecked",
    },
    [],
    () => {
      modelButton.textContent = "GPT-5.5";
    },
  );
  const fiveSixSol = new FakeElement(
    "GPT-5.6 Sol",
    {
      role: "menuitemradio",
      "aria-checked": initialVersion === "5.6" ? "true" : "false",
      "data-state": initialVersion === "5.6" ? "checked" : "unchecked",
    },
    [],
    () => {
      fiveSixSol.setAttribute("aria-checked", "true");
      fiveSixSol.setAttribute("data-state", "checked");
      fiveFive.setAttribute("aria-checked", "false");
      fiveFive.setAttribute("data-state", "unchecked");
      if (!preserveButtonLabelOnVersionChange) {
        modelButton.textContent = "GPT-5.6 Sol";
      }
    },
  );
  const fiveFour = new FakeElement(
    "5.4",
    {
      role: "menuitemradio",
      "aria-checked": "false",
      "data-state": "unchecked",
    },
    [],
    () => {
      modelButton.textContent = "GPT-5.4";
    },
  );
  const gpt55Submenu = new FakeElement("GPT-5.6 Sol5.55.45.34.5o3", { role: "menu" }, [
    ...(includeGpt56 ? [fiveSixSol] : []),
    fiveFive,
    fiveFour,
  ]);
  const gpt55Trigger = new FakeElement(
    initialVersion === "5.6" ? "GPT-5.6 Sol" : "GPT-5.5",
    {
      role: "menuitem",
      "aria-haspopup": "menu",
      "aria-expanded": "false",
      "data-state": "closed",
    },
    [],
    () => {
      gpt55SubmenuOpen = true;
    },
  );
  const initialIsPro = initialButtonLabel.toLowerCase().includes("pro");
  const instantOption = new FakeElement(
    "Instant",
    { role: "menuitemradio", "aria-checked": "false" },
    [],
    () => {
      proPillActive = false;
      modelButton.textContent = "Instant";
    },
  );
  const intelligenceMenu = new FakeElement(
    "IntelligenceInstantMediumHighExtra HighPro ExtendedGPT-5.5",
    { role: "menu", "data-testid": "composer-intelligence-picker-content" },
    [
      ...(includeInstant ? [instantOption] : []),
      new FakeElement("Medium", { role: "menuitemradio", "aria-checked": "false" }),
      new FakeElement("High", { role: "menuitemradio", "aria-checked": "false" }),
      new FakeElement(
        "Extra High",
        { role: "menuitemradio", "aria-checked": initialIsPro ? "false" : "true" },
        [],
        () => {
          proPillActive = false;
          modelButton.textContent = "Extra High";
        },
      ),
      new FakeElement(
        "Pro Extended",
        {
          role: "menuitemradio",
          "aria-checked": initialIsPro ? "true" : "false",
        },
        [],
        () => {
          proPillActive = true;
          modelButton.textContent = "Pro Extended";
        },
      ),
      gpt55Trigger,
    ],
  );
  modelButton = new FakeElement(
    initialButtonLabel,
    { class: "__composer-pill", "aria-haspopup": "menu", "aria-expanded": "false" },
    [],
    () => {
      intelligenceMenuOpen = true;
    },
  );
  const proPill = new FakeElement("Pro Extended", {
    class: "__composer-pill",
    "aria-label": "Pro Extended",
  });

  const expression = buildModelSelectionExpressionForTest(targetModel);
  const documentStub = {
    querySelector: (selector: string) => {
      if (selector.includes("__composer-pill")) {
        return modelButton;
      }
      if (selector.includes("model-switcher-dropdown-button")) {
        return null;
      }
      return null;
    },
    querySelectorAll: (selector: string) => {
      if (selector.includes("button.__composer-pill")) {
        return proPillActive ? [modelButton, proPill] : [modelButton];
      }
      if (selector.includes('role="menu"') || selector.includes("data-radix")) {
        return [
          ...(intelligenceMenuOpen ? [intelligenceMenu] : []),
          ...(gpt55SubmenuOpen ? [gpt55Submenu] : []),
        ];
      }
      return [];
    },
    title: "",
    body: { innerText: "" },
    dispatchEvent: () => true,
  };
  let now = 0;
  const performanceStub = { now: () => (now += 250) };
  const windowStub = {
    location: { href: "https://chatgpt.com/" },
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
  };
  const immediateSetTimeout = (handler: TimerHandler): number => {
    if (typeof handler === "function") {
      handler();
    }
    return 0;
  };
  const evaluate = new Function(
    "document",
    "performance",
    "setTimeout",
    "window",
    "EventTarget",
    "MouseEvent",
    "HTMLElement",
    `return ${expression};`,
  ) as (
    document: unknown,
    performance: unknown,
    setTimeout: unknown,
    window: unknown,
    EventTarget: unknown,
    MouseEvent: unknown,
    HTMLElement: unknown,
  ) => unknown;

  return await Promise.resolve(
    evaluate(
      documentStub,
      performanceStub,
      immediateSetTimeout,
      windowStub,
      FakeEventTarget,
      FakeMouseEvent,
      FakeElement,
    ),
  );
};

const evaluateAdvancedModelPickerExpression = async ({
  targetModel = "Thinking 5.5",
  initialModel = "GPT-5.6 Sol",
  modelWord = "Model",
  advancedWord = "Advanced",
  effortWord = "Effort",
  openerListsEveryRadio = false,
  listedModels = "GPT-5.5\nGPT-5.6 Sol",
}: {
  targetModel?: string;
  initialModel?: "GPT-5.5" | "GPT-5.6 Sol" | "最新" | "최신";
  modelWord?: string;
  advancedWord?: string;
  effortWord?: string;
  openerListsEveryRadio?: boolean;
  listedModels?: string;
} = {}) => {
  class FakeEventTarget {
    dispatchEvent(_event: unknown): boolean {
      return true;
    }
  }

  class FakeMouseEvent {
    constructor(
      readonly type: string,
      readonly init?: unknown,
    ) {}
  }

  let topMenuOpen = false;
  let advancedVisible = false;
  let modelSubmenuOpen = false;
  let selectedModel = initialModel;
  const clicks = { advanced: 0, model: 0, effort: 0, gpt55: 0 };

  class FakeElement extends FakeEventTarget {
    constructor(
      public textContent: string,
      private readonly attributes: Record<string, string> = {},
      private readonly children: readonly FakeElement[] = [],
      private readonly visible: () => boolean = () => true,
      private readonly onClick?: () => void,
    ) {
      super();
    }

    getAttribute(name: string): string | null {
      return this.attributes[name] ?? null;
    }

    setAttribute(name: string, value: string): void {
      this.attributes[name] = value;
    }

    private descendants(): FakeElement[] {
      return this.children.flatMap((child) => [child, ...child.descendants()]);
    }

    private matchesSelector(selector: string): boolean {
      const role = this.attributes.role ?? "";
      const testId = this.attributes["data-testid"] ?? "";
      // A descendant radio selector also contains the advanced-view test id.
      // Match the checked radio itself, not the view that contains it.
      if (selector.includes('role="menuitemradio"') && selector.includes('aria-checked="true"')) {
        return role === "menuitemradio" && this.attributes["aria-checked"] === "true";
      }
      if (selector.includes("composer-model-picker-slider-advanced-view")) {
        return testId === "composer-model-picker-slider-advanced-view";
      }
      if (selector.includes("composer-intelligence-picker-content")) {
        return testId === "composer-intelligence-picker-content";
      }
      if (selector.includes('role="menuitemradio"') && role === "menuitemradio") return true;
      if (selector.includes('role="menuitem"') && role === "menuitem") return true;
      if (selector.includes('role="menu"') && role === "menu") return true;
      if (selector.includes('role="option"') && role === "option") return true;
      if (selector.includes("button") && this.attributes.tag === "button") return true;
      if (selector.includes("model-switcher-") && testId.startsWith("model-switcher-")) {
        return true;
      }
      return false;
    }

    querySelector(selector: string): FakeElement | null {
      return this.descendants().find((node) => node.matchesSelector(selector)) ?? null;
    }

    querySelectorAll(selector: string): FakeElement[] {
      return this.descendants().filter((node) => node.matchesSelector(selector));
    }

    closest(_selector: string): FakeElement | null {
      return null;
    }

    matches(selector: string): boolean {
      return (
        (selector.includes("__composer-pill") &&
          this.attributes.class?.includes("__composer-pill")) ||
        this.matchesSelector(selector)
      );
    }

    contains(node: unknown): boolean {
      return this.descendants().includes(node as FakeElement);
    }

    getBoundingClientRect(): {
      x: number;
      y: number;
      width: number;
      height: number;
    } {
      return this.visible()
        ? { x: 10, y: 10, width: 120, height: 36 }
        : { x: 0, y: 0, width: 0, height: 0 };
    }

    focus(): void {}

    override dispatchEvent(event: unknown): boolean {
      if ((event as { type?: string }).type === "click") {
        this.onClick?.();
      }
      return super.dispatchEvent(event);
    }
  }

  let modelOpener: FakeElement;
  const gpt55Row = new FakeElement(
    "GPT-5.5",
    {
      role: "menuitemradio",
      "aria-checked": initialModel === "GPT-5.5" ? "true" : "false",
      "data-state": initialModel === "GPT-5.5" ? "checked" : "unchecked",
    },
    [],
    () => modelSubmenuOpen,
    () => {
      clicks.gpt55 += 1;
      selectedModel = "GPT-5.5";
      gpt55Row.setAttribute("aria-checked", "true");
      gpt55Row.setAttribute("data-state", "checked");
      gpt56Row.setAttribute("aria-checked", "false");
      gpt56Row.setAttribute("data-state", "unchecked");
      if (!openerListsEveryRadio) {
        modelOpener.textContent = `${modelWord}GPT-5.5`;
      }
    },
  );
  const gpt56Row = new FakeElement(
    initialModel === "GPT-5.5" ? "GPT-5.6 Sol" : initialModel,
    {
      role: "menuitemradio",
      "aria-checked": initialModel !== "GPT-5.5" ? "true" : "false",
      "data-state": initialModel !== "GPT-5.5" ? "checked" : "unchecked",
    },
    [],
    () => modelSubmenuOpen,
  );
  const modelSubmenu = new FakeElement(
    "GPT-5.5GPT-5.6 Sol",
    { role: "menu", id: "advanced-model-submenu" },
    [gpt55Row, gpt56Row],
    () => modelSubmenuOpen,
  );
  const openerText = openerListsEveryRadio
    ? `${modelWord}\n${listedModels}`
    : `${modelWord}${initialModel}`;
  modelOpener = new FakeElement(
    openerText,
    {
      role: "menuitem",
      "aria-haspopup": "menu",
      "aria-controls": "advanced-model-submenu",
      "aria-expanded": "false",
      "data-state": "closed",
    },
    [],
    () => advancedVisible,
    () => {
      clicks.model += 1;
      modelSubmenuOpen = true;
      modelOpener.setAttribute("aria-expanded", "true");
      modelOpener.setAttribute("data-state", "open");
    },
  );
  const effortOpener = new FakeElement(
    `${effortWord}High`,
    { role: "menuitem", "aria-haspopup": "menu", "data-state": "closed" },
    [],
    () => advancedVisible,
    () => {
      clicks.effort += 1;
    },
  );
  const advancedView = new FakeElement(
    `${modelWord}${initialModel}EffortHigh`,
    { "data-testid": "composer-model-picker-slider-advanced-view" },
    openerListsEveryRadio
      ? [modelOpener, effortOpener, gpt55Row, gpt56Row]
      : [modelOpener, effortOpener],
    () => advancedVisible,
  );
  const advancedToggle = new FakeElement(
    advancedWord,
    { role: "menuitem", "aria-label": advancedWord, "aria-expanded": "false" },
    [],
    () => topMenuOpen,
    () => {
      clicks.advanced += 1;
      advancedVisible = true;
      advancedToggle.setAttribute("aria-expanded", "true");
    },
  );
  const pickerContent = new FakeElement(
    "High, 3 of 5.Advanced",
    { "data-testid": "composer-intelligence-picker-content", role: "group" },
    [advancedToggle, advancedView],
    () => topMenuOpen,
  );
  const topMenu = new FakeElement(
    "High, 3 of 5.Advanced",
    { role: "menu" },
    [pickerContent],
    () => topMenuOpen,
  );
  const modelButton = new FakeElement(
    "High",
    {
      tag: "button",
      class: "__composer-pill",
      "data-testid": "model-switcher-dropdown-button",
      "aria-haspopup": "menu",
      "aria-expanded": "false",
    },
    [],
    () => true,
    () => {
      topMenuOpen = !topMenuOpen;
      modelButton.setAttribute("aria-expanded", topMenuOpen ? "true" : "false");
      if (!topMenuOpen) {
        modelSubmenuOpen = false;
      }
    },
  );

  const documentStub = {
    title: "",
    body: { innerText: "" },
    getElementById: (id: string) => (id === "advanced-model-submenu" ? modelSubmenu : null),
    querySelector: (selector: string) => {
      if (
        selector.includes("model-switcher-dropdown-button") ||
        selector.includes("button.__composer-pill")
      ) {
        return modelButton;
      }
      return null;
    },
    querySelectorAll: (selector: string) => {
      if (selector.includes("button.__composer-pill") || selector.includes("button[aria-label]")) {
        return [modelButton];
      }
      if (selector.includes('role="menu"') || selector.includes("data-radix")) {
        return [...(topMenuOpen ? [topMenu] : []), ...(modelSubmenuOpen ? [modelSubmenu] : [])];
      }
      return [];
    },
    dispatchEvent: () => true,
  };
  const windowStub = {
    location: { href: "https://chatgpt.com/" },
    getComputedStyle: (node: FakeElement) => ({
      display: node.getBoundingClientRect().width > 0 ? "block" : "none",
      visibility: "visible",
    }),
  };
  let now = 0;
  const performanceStub = { now: () => (now += 50) };
  const immediateSetTimeout = (handler: TimerHandler): number => {
    if (typeof handler === "function") handler();
    return 0;
  };
  const expression = buildModelSelectionExpressionForTest(targetModel);
  const evaluate = new Function(
    "document",
    "performance",
    "setTimeout",
    "window",
    "EventTarget",
    "MouseEvent",
    "HTMLElement",
    `return ${expression};`,
  ) as (...args: unknown[]) => Promise<unknown>;

  const result = await evaluate(
    documentStub,
    performanceStub,
    immediateSetTimeout,
    windowStub,
    FakeEventTarget,
    FakeMouseEvent,
    FakeElement,
  );
  return { result, selectedModel, clicks };
};

const evaluateConfiguredModelSelectionExpression = async (
  targetModel: string,
  initialVariant = "Thinking",
): Promise<unknown> => {
  class FakeEventTarget {
    dispatchEvent(_event: unknown): boolean {
      return true;
    }
  }

  class FakeMouseEvent {
    constructor(
      readonly type: string,
      readonly init?: unknown,
    ) {}
  }

  let topMenuOpen = false;
  let configurationOpen = false;
  let versionListOpen = false;
  let selectedVersion = "5.5";
  let selectedVariant = initialVariant;

  type AttributeValue = string | (() => string);
  class FakeElement extends FakeEventTarget {
    constructor(
      public textContent: string,
      private readonly attributes: Readonly<Record<string, AttributeValue>> = {},
      private readonly children: readonly FakeElement[] = [],
      private readonly onDispatch?: () => void,
    ) {
      super();
    }

    getAttribute(name: string): string | null {
      const value = this.attributes[name];
      return typeof value === "function" ? value() : (value ?? null);
    }

    querySelector(selector: string): FakeElement | null {
      if (selector.includes("model-switcher-")) {
        return (
          this.children.find((child) =>
            child.getAttribute("data-testid")?.startsWith("model-switcher-"),
          ) ?? null
        );
      }
      if (selector.includes("model-selection-label")) {
        return (
          this.children.find(
            (child) => child.getAttribute("aria-labelledby") === "model-selection-label",
          ) ?? null
        );
      }
      if (selector.includes("Model options") && selector.includes('aria-checked="true"')) {
        return (
          this.children.find(
            (child) =>
              child.getAttribute("role") === "radio" &&
              child.getAttribute("aria-checked") === "true",
          ) ?? null
        );
      }
      if (selector.includes("close-button")) {
        return (
          this.children.find((child) => child.getAttribute("data-testid") === "close-button") ??
          null
        );
      }
      return null;
    }

    querySelectorAll(_selector: string): FakeElement[] {
      return [...this.children];
    }

    closest(_selector: string): FakeElement | null {
      return null;
    }

    override dispatchEvent(event: unknown): boolean {
      this.onDispatch?.();
      return super.dispatchEvent(event);
    }
  }

  const modelButton = new FakeElement(
    "ChatGPT",
    { "data-testid": "model-switcher-dropdown-button" },
    [],
    () => {
      topMenuOpen = true;
    },
  );
  const currentThinking = new FakeElement("ThinkingFor complex questions", {
    role: "menuitemradio",
    "data-testid": "model-switcher-gpt-5-5-thinking",
    "aria-checked": "true",
  });
  const configure = new FakeElement(
    "Configure...",
    { role: "menuitem", "data-testid": "model-configure-modal" },
    [],
    () => {
      topMenuOpen = false;
      configurationOpen = true;
    },
  );
  const topMenu = new FakeElement("Latest 5.5 Thinking Configure", { role: "menu" }, [
    currentThinking,
    configure,
  ]);
  const closeButton = new FakeElement("", { "data-testid": "close-button" }, [], () => {
    configurationOpen = false;
    versionListOpen = false;
  });
  const versionCombobox = new FakeElement(
    selectedVersion,
    {
      role: "combobox",
      "aria-labelledby": "model-selection-label",
      "aria-expanded": () => String(versionListOpen),
    },
    [],
    () => {
      versionListOpen = true;
    },
  );
  const variantRadio = (variant: string, description: string) =>
    new FakeElement(
      `${variant}${description}`,
      {
        role: "radio",
        "aria-checked": () => String(selectedVariant === variant),
      },
      [],
      () => {
        selectedVariant = variant;
      },
    );
  const instantRadio = variantRadio("Instant", "For everyday chats");
  const thinkingRadio = variantRadio("Thinking", "For complex questions");
  const proRadio = variantRadio("Pro", "Research-grade intelligence");
  const configurationDialog = new FakeElement("Intelligence Model Thinking", { role: "dialog" }, [
    closeButton,
    versionCombobox,
    instantRadio,
    thinkingRadio,
    proRadio,
  ]);
  const versionOption = (version: string) =>
    new FakeElement(
      version,
      {
        role: "option",
        "aria-selected": () => String(selectedVersion === version),
        "data-state": () => (selectedVersion === version ? "checked" : "unchecked"),
      },
      [],
      () => {
        selectedVersion = version;
        versionCombobox.textContent = version;
        versionListOpen = false;
      },
    );
  const versionList = new FakeElement("5.6 Sol 5.5 5.4 5.3 5.2", { role: "listbox" }, [
    versionOption("5.6 Sol"),
    versionOption("5.5"),
    versionOption("5.4"),
    versionOption("5.3"),
    versionOption("5.2"),
  ]);

  const expression = buildModelSelectionExpressionForTest(targetModel);
  const documentStub = {
    querySelector: (selector: string) => {
      if (selector.includes("close-button")) {
        return configurationOpen ? closeButton : null;
      }
      if (selector === '[role="dialog"]') {
        return configurationOpen ? configurationDialog : null;
      }
      if (selector.includes("model-switcher-dropdown-button")) {
        return modelButton;
      }
      return null;
    },
    querySelectorAll: (selector: string) => {
      if (selector.includes("button.__composer-pill")) {
        return [];
      }
      if (selector.includes('role="menu"') || selector.includes("data-radix")) {
        return [
          ...(topMenuOpen ? [topMenu] : []),
          ...(configurationOpen ? [configurationDialog] : []),
          ...(versionListOpen ? [versionList] : []),
        ];
      }
      return [];
    },
    title: "",
    body: { innerText: "" },
    dispatchEvent: () => true,
  };
  let now = 0;
  const performanceStub = { now: () => (now += 100) };
  const immediateSetTimeout = (handler: TimerHandler): number => {
    if (typeof handler === "function") handler();
    return 0;
  };
  const evaluate = new Function(
    "document",
    "performance",
    "setTimeout",
    "window",
    "EventTarget",
    "MouseEvent",
    "HTMLElement",
    `return ${expression};`,
  ) as (
    document: unknown,
    performance: unknown,
    setTimeout: unknown,
    window: unknown,
    EventTarget: unknown,
    MouseEvent: unknown,
    HTMLElement: unknown,
  ) => unknown;

  return await Promise.resolve(
    evaluate(
      documentStub,
      performanceStub,
      immediateSetTimeout,
      { location: { href: "https://chatgpt.com/" } },
      FakeEventTarget,
      FakeMouseEvent,
      FakeElement,
    ),
  );
};

const createNonPickerMenuForTest = (labels: string[]): unknown => {
  class FakeEventTarget {
    dispatchEvent(_event: unknown): boolean {
      return true;
    }
  }

  class FakeElement extends FakeEventTarget {
    constructor(
      public textContent: string,
      private readonly attributes: Readonly<Record<string, string>> = {},
      private readonly children: readonly FakeElement[] = [],
    ) {
      super();
    }

    getAttribute(name: string): string | null {
      return this.attributes[name] ?? null;
    }

    querySelector(selector: string): FakeElement | null {
      if (selector.includes("model-switcher-")) {
        return (
          this.children.find((child) =>
            child.getAttribute("data-testid")?.startsWith("model-switcher-"),
          ) ?? null
        );
      }
      return null;
    }

    querySelectorAll(_selector: string): FakeElement[] {
      return [...this.children];
    }

    closest(_selector: string): FakeElement | null {
      return null;
    }
  }

  return new FakeElement(
    labels.join(" "),
    { "data-radix-collection-root": "" },
    labels.map((label) => new FakeElement(label)),
  );
};

const createDetachedProEffortMenuForTest = (): unknown => {
  class FakeEventTarget {
    dispatchEvent(_event: unknown): boolean {
      return true;
    }
  }

  class FakeElement extends FakeEventTarget {
    constructor(
      public textContent: string,
      private readonly attributes: Readonly<Record<string, string>> = {},
      private readonly children: readonly FakeElement[] = [],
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
      return [...this.children];
    }

    closest(_selector: string): FakeElement | null {
      return null;
    }
  }

  return new FakeElement("Pro Standard Pro Extended", { role: "menu" }, [
    new FakeElement("Pro Standard", { role: "menuitemradio", "aria-checked": "false" }),
    new FakeElement("Pro Extended", { role: "menuitemradio", "aria-checked": "true" }),
  ]);
};

const evaluateComposerPillFallbackExpression = (
  targetModel: string,
  pillLabel: string,
  strategy: "select" | "current" = "select",
): unknown => {
  class FakeElement {
    constructor(public textContent: string) {}

    getAttribute(_name: string): string | null {
      return null;
    }

    matches(selector: string): boolean {
      return selector === "button.__composer-pill" || selector.includes("__composer-pill");
    }

    getBoundingClientRect(): { width: number; height: number } {
      return { width: 64, height: 32 };
    }
  }

  const pill = new FakeElement(pillLabel);
  const expression = buildModelSelectionExpressionForTest(targetModel, strategy);
  const documentStub = {
    querySelector: (selector: string) => {
      if (selector.includes("model-switcher-dropdown-button")) {
        return null;
      }
      return null;
    },
    querySelectorAll: (selector: string) => {
      if (selector.includes("button.__composer-pill")) {
        return [pill];
      }
      return [];
    },
    title: "",
    body: { innerText: "" },
  };
  const performanceStub = { now: () => 0 };
  const windowStub = {
    location: { href: "https://chatgpt.com/" },
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
  };
  const EventTargetStub = class {};
  const MouseEventStub = class {};
  const evaluate = new Function(
    "document",
    "performance",
    "setTimeout",
    "window",
    "EventTarget",
    "MouseEvent",
    "HTMLElement",
    `return ${expression};`,
  ) as (
    document: unknown,
    performance: unknown,
    setTimeout: unknown,
    window: unknown,
    EventTarget: unknown,
    MouseEvent: unknown,
    HTMLElement: unknown,
  ) => unknown;

  return evaluate(
    documentStub,
    performanceStub,
    () => 0,
    windowStub,
    EventTargetStub,
    MouseEventStub,
    FakeElement,
  );
};

const evaluateNoModelButtonExpression = (
  targetModel: string,
  strategy: "select" | "current" = "select",
  composerLabel = "",
): unknown => {
  const expression = buildModelSelectionExpressionForTest(targetModel, strategy);
  const documentStub = {
    querySelector: (selector: string) =>
      selector.includes("composer-footer-actions") && composerLabel
        ? { textContent: composerLabel }
        : null,
    querySelectorAll: () => [],
    title: "",
    body: { innerText: "Ready when you are." },
    dispatchEvent: () => true,
  };
  const performanceStub = { now: () => 0 };
  const windowStub = { location: { href: "https://chatgpt.com/" } };
  const EventTargetStub = class {};
  const MouseEventStub = class {};
  const evaluate = new Function(
    "document",
    "performance",
    "setTimeout",
    "window",
    "EventTarget",
    "MouseEvent",
    "HTMLElement",
    `return ${expression};`,
  ) as (
    document: unknown,
    performance: unknown,
    setTimeout: unknown,
    window: unknown,
    EventTarget: unknown,
    MouseEvent: unknown,
    HTMLElement: unknown,
  ) => unknown;

  return evaluate(
    documentStub,
    performanceStub,
    () => 0,
    windowStub,
    EventTargetStub,
    MouseEventStub,
    class {},
  );
};

describe("browser model selection matchers", () => {
  it("includes explicit GPT-5.6 Sol tokens", () => {
    const { labelTokens, testIdTokens } = buildModelMatchersLiteralForTest("GPT-5.6 Sol");
    expect(labelTokens).toContain("gpt-5.6 sol");
    expect(labelTokens).toContain("gpt-5.6");
    expect(testIdTokens).toContain("model-switcher-gpt-5-6");
    expect(testIdTokens).toContain("gpt56");
  });

  it("requires an explicit GPT-5.6 composer signal", () => {
    expect(buildComposerSignalMatchersForTest("GPT-5.6 Sol")).toEqual({
      includesAny: ["5 6 sol"],
      excludesAny: ["pro"],
      allowBlank: false,
    });
  });

  it("recognizes GPT-5.6 Sol when the composer pill includes an effort label", () => {
    const result = evaluateImmediateModelSelectionExpression("GPT-5.6 Sol", "5.6 Sol Extra High");
    expect(result).toEqual({ status: "already-selected", label: "5.6 Sol Extra High" });
  });

  it("selects the GPT-5.6 Sol model row", async () => {
    await expect(
      evaluateMenuModelSelectionExpression("GPT-5.6 Sol", { label: "GPT-5.6 Sol" }),
    ).resolves.toEqual({ status: "switched", label: "GPT-5.6 Sol" });
  });

  it("opens the current GPT-5.x version submenu before selecting GPT-5.6 Sol", async () => {
    await expect(
      evaluateIntelligenceModelSelectionExpression("GPT-5.6 Sol", "Extra High", true, true),
    ).resolves.toEqual({ status: "already-selected", label: "GPT-5.6 Sol" });
  });

  it("reports GPT-5.6 Sol instead of a localized Intelligence effort pill", async () => {
    await expect(
      evaluateIntelligenceModelSelectionExpression("GPT-5.6 Sol", "极速", true, true),
    ).resolves.toEqual({ status: "already-selected", label: "GPT-5.6 Sol" });
  });

  it("verifies a GPT-5.6 Sol switch when the localized effort pill stays unchanged", async () => {
    await expect(
      evaluateIntelligenceModelSelectionExpression("GPT-5.6 Sol", "极速", true, true, "5.5", true),
    ).resolves.toEqual({ status: "switched", label: "GPT-5.6 Sol" });
  });

  it("keeps an explicit Sol request distinct from future GPT-5.6 variants", () => {
    const result = evaluateImmediateModelSelectionExpression("GPT-5.6 Sol", "GPT-5.6 Luna");
    expect(result).toBeInstanceOf(Promise);
  });

  it("keeps an inline Sol Pro model label distinct", () => {
    const inlinePro = evaluateImmediateModelSelectionExpression("GPT-5.6 Sol", "GPT-5.6 Sol Pro");
    expect(inlinePro).toBeInstanceOf(Promise);
  });

  it("accepts GPT-5.6 Sol with an independent Pro effort pill", () => {
    expect(
      evaluateImmediateModelSelectionExpression("GPT-5.6 Sol", "GPT-5.6 Sol", "5.6 Sol", "Pro"),
    ).toEqual({ status: "already-selected", label: "GPT-5.6 Sol" });
  });

  it("accepts an aggregated Sol label only with an independent Pro effort pill", () => {
    expect(
      evaluateImmediateModelSelectionExpression(
        "GPT-5.6 Sol",
        "GPT-5.6 Sol Pro",
        "GPT-5.6 Sol Pro",
        "Pro",
      ),
    ).toEqual({ status: "already-selected", label: "GPT-5.6 Sol" });
  });

  it.each(["6 Sol", "GPT 6 Preview", "GPT-6 Sol", "6 Mini", "6.1 Pro", "60 Pro"])(
    "does not accept the %s pill as GPT-6 evidence",
    (pill) => {
      expect(evaluateImmediateModelSelectionExpression("GPT-6", pill)).toBeInstanceOf(Promise);
    },
  );

  it.each(["GPT-6", "Latest"])(
    "observes a GPT-6 composer pill for current strategy with target %s",
    (target) => {
      expect(
        evaluateImmediateModelSelectionExpression(target, "6 Pro", "", "", undefined, "current"),
      ).toEqual({
        status: "already-selected",
        label: "GPT-6",
      });
    },
  );

  it("verifies the current hidden-measurement picker from its checked Latest radio", () => {
    expect(
      evaluateImmediateModelSelectionExpression("GPT-6", "Pro", "", "", "Latest", "current"),
    ).toEqual({
      status: "already-selected",
      label: "Latest",
    });
  });

  it.each(["GPT-6", "Latest"])(
    "verifies the GPT-6 radio for target %s with an effort-only pill",
    (target) => {
      expect(
        evaluateImmediateModelSelectionExpression(target, "Pro", "", "", "GPT-6", "current"),
      ).toEqual({
        status: "already-selected",
        label: "GPT-6",
      });
    },
  );

  it("switches to the renamed GPT-6 radio and preserves the observed label", async () => {
    await expect(
      evaluateMenuModelSelectionExpression("GPT-6", [
        { label: "GPT-5.6 Sol" },
        { label: "GPT-6", selectedButtonLabel: "6 Pro" },
      ]),
    ).resolves.toMatchObject({ status: "switched", label: "GPT-6" });
    expect(() => assertResolvedModelSelectionForTest("GPT-6", "GPT-6")).not.toThrow();
  });

  it.each(["Latest", "最新", "최신"])(
    "prefers GPT-6 when the legacy %s radio is also present",
    async (label) => {
      await expect(
        evaluateMenuModelSelectionExpression("GPT-6", [
          { label, selectedButtonLabel: "6 Pro" },
          { label: "GPT-6", selectedButtonLabel: "6 Pro" },
        ]),
      ).resolves.toMatchObject({ status: "switched", label: "GPT-6" });
    },
  );

  it.each(["GPT-5.6 Sol", "GPT-6 Sol", "GPT-6.1", "GPT-60", "GPT-6 Preview"])(
    "rejects %s as evidence for GPT-6",
    async (label) => {
      await expect(evaluateMenuModelSelectionExpression("GPT-6", { label })).resolves.toMatchObject(
        {
          status: "option-not-found",
        },
      );
      expect(() => assertResolvedModelSelectionForTest("GPT-6", label)).toThrow(
        /requires GPT-6 Astra/,
      );
    },
  );

  it("does not report GPT-6 as selected while GPT-5.6 Sol is the active model", () => {
    expect(evaluateImmediateModelSelectionExpression("GPT-6", "5.6 Pro")).toBeInstanceOf(Promise);
    expect(evaluateImmediateModelSelectionExpression("GPT-6", "GPT-5.6 Sol")).toBeInstanceOf(
      Promise,
    );
  });

  it.each(["Latest", "最新", "최신"])(
    "accepts the legacy %s radio when GPT-6 is absent",
    async (label) => {
      const { labelTokens } = buildModelMatchersLiteralForTest("GPT-6");
      expect(labelTokens).toContain(label.toLowerCase());
      await expect(
        evaluateMenuModelSelectionExpression("GPT-6", {
          label,
          selectedButtonLabel: "6 Pro",
        }),
      ).resolves.toMatchObject({ status: "switched", label });
      await expect(
        evaluateMenuModelSelectionExpression("GPT-6", { label: "GPT-5.6 Sol" }),
      ).resolves.toMatchObject({ status: "option-not-found" });
    },
  );

  it("accepts only exact legacy labels after GPT-6 selection", () => {
    expect(() => assertResolvedModelSelectionForTest("GPT-6", "最新")).not.toThrow();
    expect(() => assertResolvedModelSelectionForTest("GPT-6", "최신")).not.toThrow();
    expect(() => assertResolvedModelSelectionForTest("GPT-6", "최신 아님")).toThrow(
      /requires GPT-6 Astra/,
    );
    expect(() => assertResolvedModelSelectionForTest("GPT-6", "Latest")).not.toThrow();
    expect(() => assertResolvedModelSelectionForTest("GPT-6", "GPT-5.6 Sol")).toThrow(
      /requires GPT-6 Astra/,
    );
  });

  it("includes real pointer coordinates when opening version submenus", () => {
    const expression = buildModelSelectionExpressionForTest("GPT-5.6 Sol");
    expect(expression).toContain("rect.x + rect.width / 2");
    expect(expression).toContain("clientX, clientY");
  });

  it("includes pro + 5.5 tokens for gpt-5.5-pro", () => {
    const { labelTokens, testIdTokens } = buildModelMatchersLiteralForTest("gpt-5.5-pro");
    expect(labelTokens).toContain("pro extended");
    expect(labelTokens.some((t) => t.includes("5.5") || t.includes("5-5"))).toBe(true);
    expect(testIdTokens.some((t) => t.includes("gpt-5.5-pro") || t.includes("gpt-5-5-pro"))).toBe(
      true,
    );
  });

  it("includes pro + 5.4 tokens for gpt-5.4-pro", () => {
    const { labelTokens, testIdTokens } = buildModelMatchersLiteralForTest("gpt-5.4-pro");
    expect(labelTokens.some((t) => t.includes("pro"))).toBe(true);
    expect(labelTokens.some((t) => t.includes("5.4") || t.includes("5-4"))).toBe(true);
    expect(testIdTokens.some((t) => t.includes("gpt-5.4-pro") || t.includes("gpt-5-4-pro"))).toBe(
      true,
    );
  });

  it("includes explicit 5.3 tokens for browser model overrides", () => {
    const { labelTokens, testIdTokens } = buildModelMatchersLiteralForTest("Thinking 5.3");
    expect(labelTokens).toContain("5.3");
    expect(testIdTokens).toContain("model-switcher-gpt-5-3-thinking");
  });

  it("includes rich tokens for gpt-5.1", () => {
    const { labelTokens, testIdTokens } = buildModelMatchersLiteralForTest("gpt-5.1");
    expectContains(labelTokens, "gpt-5.1");
    expectContains(labelTokens, "gpt-5-1");
    expectContains(labelTokens, "gpt51");
    expectContains(labelTokens, "chatgpt 5.1");
    expectContains(testIdTokens, "gpt-5-1");
    expect(
      testIdTokens.some(
        (t) => t.includes("gpt-5.1") || t.includes("gpt-5-1") || t.includes("gpt51"),
      ),
    ).toBe(true);
  });

  it("includes pro/research tokens for gpt-5.2-pro", () => {
    const { labelTokens, testIdTokens } = buildModelMatchersLiteralForTest("gpt-5.2-pro");
    expect(labelTokens.some((t) => t.includes("pro") || t.includes("research"))).toBe(true);
    expectContains(testIdTokens, "gpt-5.2-pro");
    expect(testIdTokens.some((t) => t.includes("model-switcher-gpt-5.2-pro"))).toBe(true);
  });

  it("includes pro + 5.2 tokens for gpt-5.2-pro", () => {
    const { labelTokens, testIdTokens } = buildModelMatchersLiteralForTest("gpt-5.2-pro");
    expect(labelTokens.some((t) => t.includes("pro"))).toBe(true);
    expect(labelTokens.some((t) => t.includes("5.2") || t.includes("5-2"))).toBe(true);
    expect(testIdTokens.some((t) => t.includes("gpt-5.2-pro") || t.includes("gpt-5-2-pro"))).toBe(
      true,
    );
  });

  it("includes thinking tokens for gpt-5.2-thinking", () => {
    const { labelTokens, testIdTokens } = buildModelMatchersLiteralForTest("gpt-5.2-thinking");
    expect(labelTokens.some((t) => t.includes("thinking"))).toBe(true);
    expect(labelTokens.some((t) => t.includes("5.2") || t.includes("5-2"))).toBe(true);
    expect(testIdTokens).toContain("model-switcher-gpt-5-2-thinking");
    expect(testIdTokens).toContain("gpt-5.2-thinking");
  });

  it("includes instant tokens for gpt-5.2-instant", () => {
    const { labelTokens, testIdTokens } = buildModelMatchersLiteralForTest("gpt-5.2-instant");
    expect(labelTokens.some((t) => t.includes("instant"))).toBe(true);
    expect(labelTokens.some((t) => t.includes("5.2") || t.includes("5-2"))).toBe(true);
    expect(testIdTokens).toContain("model-switcher-gpt-5-2-instant");
    expect(testIdTokens).toContain("gpt-5.2-instant");
  });

  it("includes instant tokens for gpt-5.5-instant", () => {
    const { labelTokens, testIdTokens } = buildModelMatchersLiteralForTest("gpt-5.5-instant");
    expect(labelTokens.some((t) => t.includes("instant"))).toBe(true);
    expect(labelTokens.some((t) => t.includes("5.5") || t.includes("5-5"))).toBe(true);
    expect(testIdTokens).toContain("model-switcher-gpt-5-5-instant");
    expect(testIdTokens).toContain("gpt-5.5-instant");
    // Bare 5.5 picker testid must NOT leak in — that would cause the Instant
    // request to match the default "Thinking 5.5" row.
    expect(testIdTokens).not.toContain("model-switcher-gpt-5-5");
    expect(testIdTokens).toContain("gpt-5-5");
    expect(testIdTokens).toContain("gpt55");
  });

  it("hard-rejects non-Instant candidates when targeting Instant", () => {
    const expression = buildModelSelectionExpressionForTest("GPT-5.5 Instant");
    expect(expression).toContain("const candidateHasInstant =");
    expect(expression).toContain("const candidateOpensInstantSubmenu =");
    expect(expression).toContain("const candidateSelectsConfiguredVersion =");
    expect(expression).toContain("!candidateOpensInstantSubmenu &&");
    expect(expression).toContain("!candidateSelectsConfiguredVersion");
  });

  it("selects the observed bare GPT-5.5 row when its label is Instant", async () => {
    await expect(
      evaluateMenuModelSelectionExpression("GPT-5.5 Instant", {
        label: "Instant",
        testId: "model-switcher-gpt-5-5",
      }),
    ).resolves.toEqual({ status: "switched", label: "Instant" });
  });

  it("closes the menu after a successful selection path", () => {
    const expression = buildModelSelectionExpressionForTest("gpt-5.4");
    expect(expression).toContain("const closeMenu = () =>");
    expect(expression).toContain("key: 'Escape'");
    expect(expression).toContain("closeMenu();");
  });

  it("recognizes current GPT-5.5 visible aliases in the picker expression", () => {
    const expression = buildModelSelectionExpressionForTest("gpt-5.5-pro");
    expect(expression).toContain("isTargetGpt55VisibleAlias");
    // ChatGPT as of 2026-05 shows bare "Pro" (not "Pro Extended") in the picker.
    // Composer pill may also display "Extended Pro" (reversed ordering).
    expect(expression).toContain(
      "label === 'pro' || label === 'pro extended' || label === 'extended pro'",
    );
    expect(expression).toContain("desiredVersion === '5-5'");
  });

  it("recognizes bare Pro as already selected when Pro is the browser target", () => {
    const result = evaluateImmediateModelSelectionExpression("Pro", "Pro");
    expect(result).toEqual({ status: "already-selected", label: "Pro" });
  });

  it("does not accept stale versioned Pro labels for the current Pro target", () => {
    const result = evaluateImmediateModelSelectionExpression("Pro", "GPT-5.4 Pro");
    expect(result).toBeInstanceOf(Promise);
  });

  it("does not accept stale versioned Pro composer signals under a generic header", () => {
    const result = evaluateImmediateModelSelectionExpression("Pro", "ChatGPT", "GPT-5.4 Pro");
    expect(result).toBeInstanceOf(Promise);
  });

  it("selects the current bare Pro row even when its test id still looks legacy", async () => {
    await expect(
      evaluateMenuModelSelectionExpression("Pro", {
        label: "Pro",
        testId: "model-switcher-gpt-5-pro",
      }),
    ).resolves.toEqual({ status: "switched", label: "Pro" });
  });

  it("recognizes ChatGPT plus the Pro composer pill as the current Pro model", () => {
    const expression = buildModelSelectionExpressionForTest("gpt-5.5-pro");
    expect(expression).toContain("const hasProComposerPill = () =>");
    expect(expression).toContain("const withProPillSignal = (label) =>");
    expect(expression).toContain("return resolved + ' + Pro'");
    expect(expression).toContain("if (normalized.includes('thinking')) return 'Pro'");
    expect(expression).toContain("normalizedLabel === 'extended'");
    expect(expression).toContain("hasToken(label, 'pro') && !hasToken(label, 'thinking')");
    expect(expression).not.toContain('button[aria-label*="Pro"]');
    expect(expression).toContain("hasProComposerPill()");
  });

  it("does not let a standalone thinking chip pollute Pro model verification", () => {
    const result = evaluateImmediateModelSelectionExpression(
      "gpt-5.5-pro",
      "ChatGPT",
      "Thinking Extended",
      "Pro, click to remove",
    );
    expect(result).toEqual({ status: "already-selected", label: "Pro" });
  });

  it("uses the observed Pro pill instead of its effort label as the current model", () => {
    const result = evaluateImmediateModelSelectionExpression(
      "gpt-5.5-pro",
      "Extended",
      "",
      "Pro, click to remove",
    );
    expect(result).toEqual({ status: "already-selected", label: "Pro" });
  });

  it("hard-rejects Thinking candidates when targeting Pro", () => {
    const expression = buildModelSelectionExpressionForTest("gpt-5.5-pro");
    expect(expression).toContain("const candidateHasThinking =");
    expect(expression).toContain("if (wantsPro && candidateHasThinking) return 0;");
    expect(expression).toContain(
      "if (wantsPro && !candidateHasPro && !candidateSelectsDesiredVersion) return 0;",
    );
  });

  it("hard-rejects non-Thinking candidates when targeting Thinking", () => {
    const expression = buildModelSelectionExpressionForTest("Thinking 5.5");
    expect(expression).toContain(
      "if (wantsThinking && !candidateHasThinking && !candidateSelectsDesiredVersion) return 0;",
    );
    expect(expression).not.toContain("candidateGpt55VisibleAlias ||\n        labelHasProWord");
  });

  it("selects Thinking instead of the generic Instant row for GPT-5.5", async () => {
    await expect(
      evaluateMenuModelSelectionExpression("Thinking 5.5", [
        { label: "Instant", testId: "model-switcher-gpt-5-5" },
        { label: "Thinking Heavy", testId: "model-switcher-gpt-5-5-thinking" },
      ]),
    ).resolves.toEqual({ status: "switched", label: "Thinking Heavy" });
  });

  it("recognizes effort-only labels as selected Thinking when no Pro pill is present", () => {
    const result = evaluateImmediateModelSelectionExpression("Thinking 5.5", "Heavy", "Thinking");
    expect(result).toEqual({ status: "already-selected", label: "Thinking" });
  });

  it("requires a current GPT-5.5 model signal before accepting effort-only labels", () => {
    const expression = buildModelSelectionExpressionForTest("gpt-5.2-thinking");
    expect(expression).toContain("desiredVersion === '5-5' &&");
    expect(expression).toContain("isTargetGpt55VisibleAlias(readComposerModelSignal())");
  });

  it("accepts exact version row ids for Thinking models without Thinking in the label", async () => {
    await expect(
      evaluateMenuModelSelectionExpression("Thinking 5.4", {
        label: "GPT-5.4",
        testId: "model-switcher-gpt-5-4",
      }),
    ).resolves.toEqual({ status: "switched", label: "GPT-5.4" });
  });

  it("finds the current model pill when ChatGPT omits aria-haspopup", () => {
    const result = evaluateComposerPillFallbackExpression("Thinking 5.5", "Thinking Heavy");
    expect(result).toEqual({ status: "already-selected", label: "Thinking Heavy" });
  });

  it("does not treat an effort-only composer pill as a model label when aria-haspopup is absent", () => {
    const result = evaluateComposerPillFallbackExpression("Thinking 5.5", "Extra High", "current");
    expect(result).toEqual({ status: "already-selected", label: null });
  });

  it("allows the explicit current strategy when ChatGPT hides the model picker", () => {
    const result = evaluateNoModelButtonExpression("Pro", "current");
    expect(result).toEqual({ status: "already-selected", label: null });
  });

  it("records a visible composer model label without requiring the picker", () => {
    const result = evaluateNoModelButtonExpression("Pro", "current", "Thinking");
    expect(result).toEqual({ status: "already-selected", label: "Thinking" });
  });

  it("reports the composer pill for a Latest target under the current strategy", () => {
    // No checked advanced radio and no picker button: must resolve on the pill without throwing.
    expect(evaluateNoModelButtonExpression("Latest", "current", "6Pro")).toEqual({
      status: "already-selected",
      label: "6Pro",
    });
    expect(evaluateNoModelButtonExpression("Latest", "current")).toEqual({
      status: "already-selected",
      label: null,
    });
  });

  it("keeps strict selection failed when ChatGPT hides the model picker", () => {
    const result = evaluateNoModelButtonExpression("Pro", "select");
    expect(result).toEqual({ status: "button-missing" });
  });

  it("does not treat per-row thinking effort controls as model options", () => {
    const expression = buildModelSelectionExpressionForTest("gpt-5.5-pro");
    expect(expression).toContain("const isNestedEffortControl = (node, menu) =>");
    expect(expression).toContain("data-model-picker-thinking-effort-action");
    expect(expression).toContain("data-composer-intelligence-pro-effort-action");
    expect(expression).toContain("if (isNestedEffortControl(option, menu))");
  });

  it("ignores detached Pro effort submenus when selecting the Pro model row", async () => {
    await expect(
      evaluateMenuModelSelectionExpression("Pro", { label: "Pro" }, [
        createDetachedProEffortMenuForTest(),
      ]),
    ).resolves.toEqual({ status: "switched", label: "Pro" });
  });

  it("scopes model option scans to actual model picker menus", () => {
    const expression = buildModelSelectionExpressionForTest("Thinking 5.5");
    expect(expression).toContain("const queryPickerMenus = () =>");
    expect(expression).toContain("'[data-testid^=\"model-switcher-\"]'");
    expect(expression).toContain("const textFallbackMenus = menus.filter(");
    expect(expression).toContain("return pickerMenus.concat(textFallbackMenus);");
    expect(expression).toContain("const menus = queryPickerMenus();");
  });

  it("ignores sidebar Radix collections when selecting model rows", async () => {
    const sidebarMenu = createNonPickerMenuForTest([
      "Search chats",
      "Recents",
      "Projects",
      "New project",
    ]);

    await expect(
      evaluateMenuModelSelectionExpression(
        "Thinking 5.5",
        { label: "Thinking Heavy", testId: "model-switcher-gpt-5-5-thinking" },
        [sidebarMenu],
      ),
    ).resolves.toEqual({ status: "switched", label: "Thinking Heavy" });
  });

  it("falls back to text-only model picker rows when testids are absent", async () => {
    await expect(
      evaluateMenuModelSelectionExpression("Thinking 5.5", { label: "Thinking Heavy" }),
    ).resolves.toEqual({ status: "switched", label: "Thinking Heavy" });
  });

  it("keeps model-looking text fallback roots when a marked picker root is present", async () => {
    const markedPickerMenu = {
      textContent: "Instant",
      querySelector: (selector: string) =>
        selector.includes("model-switcher-") ? { textContent: "Instant" } : null,
      querySelectorAll: () => [],
    };

    await expect(
      evaluateMenuModelSelectionExpression("Thinking 5.5", { label: "Thinking Heavy" }, [
        markedPickerMenu,
      ]),
    ).resolves.toEqual({ status: "switched", label: "Thinking Heavy" });
  });

  it("does not accept a changed but wrong model selection as success", () => {
    const expression = buildModelSelectionExpressionForTest("gpt-5.5-pro");
    expect(expression).toContain("resolve('target')");
    expect(expression).toContain("resolve('changed')");
    expect(expression).toContain("if (selectionSettled === 'target')");
    expect(expression).toContain(
      "canTrustSelectedOption(match.node, match.normalizedText, match.testid)",
    );
    expect(expression).not.toContain("switched-best-effort");
  });

  it("fails loudly if post-selection state resolves to Thinking instead of Pro", () => {
    expect(() => assertResolvedModelSelectionForTest("gpt-5.5-pro", "Thinking 5.5 Heavy")).toThrow(
      /requires GPT-5.5 Pro/,
    );
    expect(() => assertResolvedModelSelectionForTest("gpt-5.5-pro", "GPT-5.5")).toThrow(
      /requires GPT-5.5 Pro/,
    );
    expect(() => assertResolvedModelSelectionForTest("gpt-5.5-pro", "Extended")).toThrow(
      /requires GPT-5.5 Pro/,
    );
    expect(() => assertResolvedModelSelectionForTest("gpt-5.5-pro", "Thinking Extended")).toThrow(
      /requires GPT-5.5 Pro/,
    );
    expect(() => assertResolvedModelSelectionForTest("gpt-5.5-pro", "Thinking Pro")).toThrow(
      /requires GPT-5.5 Pro/,
    );
    expect(() => assertResolvedModelSelectionForTest("gpt-5.5-pro", "ChatGPT")).toThrow(
      /requires GPT-5.5 Pro/,
    );
    // Both the new bare "Pro" label and the legacy "GPT-5.5 Pro" should pass.
    expect(() => assertResolvedModelSelectionForTest("gpt-5.5-pro", "Pro")).not.toThrow();
    expect(() => assertResolvedModelSelectionForTest("gpt-5.5-pro", "GPT-5.5 Pro")).not.toThrow();
    expect(() => assertResolvedModelSelectionForTest("gpt-5.5-pro", "Extended Pro")).not.toThrow();
    expect(() => assertResolvedModelSelectionForTest("Pro", "Thinking 5.5 Heavy")).toThrow(
      /requires GPT-5.5 Pro/,
    );
    expect(() => assertResolvedModelSelectionForTest("Pro", "GPT-5.4 Pro")).toThrow(
      /requires GPT-5.5 Pro/,
    );
    expect(() => assertResolvedModelSelectionForTest("Pro", "Pro")).not.toThrow();
  });

  it("fails loudly if GPT-5.6 Sol resolves to a localized effort label", () => {
    expect(() => assertResolvedModelSelectionForTest("GPT-5.6 Sol", "")).toThrow(
      /requires GPT-5\.6 Sol/,
    );
    expect(() => assertResolvedModelSelectionForTest("GPT-5.6 Sol", "极速")).toThrow(
      /requires GPT-5\.6 Sol/,
    );
    expect(() => assertResolvedModelSelectionForTest("gpt-5.6-sol", "GPT-5.6 Luna")).toThrow(
      /requires GPT-5\.6 Sol/,
    );
    expect(() => assertResolvedModelSelectionForTest("gpt-5.6-sol", "GPT-5.6 Sol Pro")).toThrow(
      /requires GPT-5\.6 Sol/,
    );
    expect(() => assertResolvedModelSelectionForTest("gpt-5.6-sol", "GPT-5.6 Sol")).not.toThrow();
  });

  it("does not validate the active picker label when strategy keeps current selection", async () => {
    const runtime = {
      evaluate: vi.fn().mockResolvedValue({
        result: { value: { status: "already-selected", label: "Thinking 5.5 Heavy" } },
      }),
    };
    const logger = vi.fn();

    await expect(
      ensureModelSelection(runtime as never, "gpt-5.5-pro", logger as never, "current"),
    ).resolves.toMatchObject({
      requestedModel: "gpt-5.5-pro",
      resolvedLabel: "Thinking 5.5 Heavy",
      status: "already-selected",
      strategy: "current",
      verified: false,
    });
    expect(logger).toHaveBeenCalledWith("Model picker: Thinking 5.5 Heavy");
  });

  it("does not substitute the requested model when the current label is unavailable", async () => {
    const runtime = {
      evaluate: vi.fn().mockResolvedValue({
        result: { value: { status: "already-selected", label: null } },
      }),
    };
    const logger = vi.fn();

    await expect(
      ensureModelSelection(runtime as never, "gpt-5.5-pro", logger as never, "current"),
    ).resolves.toMatchObject({
      requestedModel: "gpt-5.5-pro",
      resolvedLabel: null,
      status: "already-selected",
      strategy: "current",
      verified: false,
    });
    expect(logger).toHaveBeenCalledWith("Model picker: current model (label unavailable)");
  });

  it("does not promote the requested picker target to verified evidence without a label", async () => {
    const runtime = {
      evaluate: vi.fn().mockResolvedValue({
        result: { value: { status: "already-selected", label: null } },
      }),
    };
    const logger = vi.fn();

    await expect(
      ensureModelSelection(runtime as never, "gpt-5.5-pro", logger as never, "select"),
    ).resolves.toMatchObject({
      requestedModel: "gpt-5.5-pro",
      resolvedLabel: null,
      status: "already-selected",
      strategy: "select",
      verified: false,
    });
    expect(logger).toHaveBeenCalledWith("Model picker: current model (label unavailable)");
  });

  it.each(["already-selected", "switched"])(
    "refuses an unlabeled %s result in strict mode",
    async (status) => {
      const runtime = { evaluate: vi.fn().mockResolvedValue({ result: { value: { status } } }) };
      await expect(
        ensureModelSelection(runtime as never, "GPT-6", (_message: string) => {}, "strict"),
      ).rejects.toThrow(/label is unavailable; refusing to submit/);
    },
  );

  it("verifies a strict selection and records its policy", async () => {
    const runtime = {
      evaluate: vi.fn().mockResolvedValue({
        result: { value: { status: "switched", label: "GPT-6" } },
      }),
    };
    await expect(
      ensureModelSelection(runtime as never, "GPT-6", (_message: string) => {}, "strict"),
    ).resolves.toMatchObject({ strategy: "strict", verified: true, resolvedLabel: "GPT-6" });
  });
  it("verifies Instant as a tier on a named model during strict resume", async () => {
    const runtime = {
      evaluate: vi.fn().mockResolvedValue({
        result: { value: { status: "already-selected", label: "6.2 Sol Instant" } },
      }),
    };
    await expect(
      ensureModelSelection(runtime as never, "GPT-6.2 Sol", () => {}, "strict", {
        observeOnly: true,
      }),
    ).resolves.toMatchObject({ verified: true });
    expect(() => assertResolvedModelSelectionForTest("GPT-6.2 Astra", "6.2 Sol Instant")).toThrow();
    expect(() =>
      assertResolvedModelSelectionForTest("GPT-6.2 Astra", "6.2 Astra\nHoch"),
    ).not.toThrow();
  });

  it("only observes the current model when resuming with strict mode", async () => {
    const runtime = {
      evaluate: vi.fn().mockResolvedValue({
        result: { value: { status: "already-selected", label: "GPT-5.6 Sol" } },
      }),
    };
    await expect(
      ensureModelSelection(runtime as never, "GPT-6", (_message: string) => {}, "strict", {
        observeOnly: true,
      }),
    ).rejects.toThrow(/requires GPT-6/);
    expect(runtime.evaluate.mock.calls[0]?.[0]?.expression).toContain(
      'const MODEL_STRATEGY = "current"',
    );
  });

  it("does not probe or switch an implicit default on a strict resume", async () => {
    const runtime = {
      evaluate: vi.fn().mockResolvedValue({
        result: { value: { status: "already-selected", label: "GPT-6" } },
      }),
    };
    await expect(
      ensureModelSelection(runtime as never, "GPT-6", (_message: string) => {}, "strict", {
        observeOnly: true,
        implicitDefault: true,
      }),
    ).resolves.toMatchObject({ verified: true });
    expect(runtime.evaluate).toHaveBeenCalledOnce();
    expect(runtime.evaluate.mock.calls[0]?.[0]?.expression).toContain(
      'const MODEL_STRATEGY = "current"',
    );
  });

  it("rejects a different model family when strictly resuming a Thinking conversation", async () => {
    const runtime = {
      evaluate: vi.fn().mockResolvedValue({
        result: { value: { status: "already-selected", label: "6 High" } },
      }),
    };
    await expect(
      ensureModelSelection(runtime as never, "Thinking 5.5", (_message: string) => {}, "strict", {
        observeOnly: true,
      }),
    ).rejects.toThrow(/does not match/);
  });

  it("accepts reordered model and variant labels on a strict resume", async () => {
    const runtime = {
      evaluate: vi.fn().mockResolvedValue({
        result: { value: { status: "already-selected", label: "GPT-5.5 Thinking" } },
      }),
    };
    await expect(
      ensureModelSelection(runtime as never, "Thinking 5.5", (_message: string) => {}, "strict", {
        observeOnly: true,
      }),
    ).resolves.toMatchObject({ verified: true });
  });

  it.each(["Light", "Standard", "Medium", "Extended", "High", "Extra-high", "Heavy"])(
    "keeps the model identity separate from %s effort on a strict resume",
    async (effort) => {
      const runtime = {
        evaluate: vi.fn().mockResolvedValue({
          result: { value: { status: "already-selected", label: `Thinking 5.5 ${effort}` } },
        }),
      };
      await expect(
        ensureModelSelection(runtime as never, "Thinking 5.5", (_message: string) => {}, "strict", {
          observeOnly: true,
        }),
      ).resolves.toMatchObject({ verified: true });
    },
  );

  it.each(["Thinking 5.4 Heavy", "Instant 5.5 Heavy", "Pro 5.5 Extended"])(
    "still rejects a different model with an effort suffix: %s",
    async (label) => {
      const runtime = {
        evaluate: vi.fn().mockResolvedValue({
          result: { value: { status: "already-selected", label } },
        }),
      };
      await expect(
        ensureModelSelection(runtime as never, "Thinking 5.5", (_message: string) => {}, "strict", {
          observeOnly: true,
        }),
      ).rejects.toThrow(/does not match/);
    },
  );

  it("does not reject GPT-5.6 Sol when the picker reports success without a label", async () => {
    const runtime = {
      evaluate: vi.fn().mockResolvedValue({
        result: { value: { status: "already-selected", label: null } },
      }),
    };
    const logger = vi.fn();

    await expect(
      ensureModelSelection(runtime as never, "gpt-5.6-sol", logger as never, "select"),
    ).resolves.toMatchObject({
      requestedModel: "gpt-5.6-sol",
      resolvedLabel: null,
      status: "already-selected",
      strategy: "select",
      verified: false,
    });
    expect(logger).toHaveBeenCalledWith("Model picker: current model (label unavailable)");
  });

  it("builds composer footer matchers for generic ChatGPT header states", () => {
    expect(buildComposerSignalMatchersForTest("GPT-5.5 Pro")).toEqual({
      includesAny: ["pro"],
      excludesAny: ["thinking"],
      allowBlank: false,
    });
    expect(buildComposerSignalMatchersForTest("Thinking 5.5")).toEqual({
      includesAny: ["thinking"],
      excludesAny: ["pro"],
      allowBlank: false,
    });
    expect(buildComposerSignalMatchersForTest("GPT-5.2 Instant")).toEqual({
      includesAny: ["instant"],
      excludesAny: ["thinking", "pro"],
      allowBlank: false,
    });
  });

  it("does not use the picker target as a DOM resolved-label fallback", () => {
    const expression = buildModelSelectionExpressionForTest("GPT-5.6 Sol");
    expect(expression).toContain("getResolvedLabel()");
    expect(expression).not.toContain("getResolvedLabel(PRIMARY_LABEL)");
  });

  it("waits for composer footer state when the header button stays generic", () => {
    const expression = buildModelSelectionExpressionForTest("GPT-5.5 Pro");
    expect(expression).toContain("const readComposerModelSignal = () =>");
    expect(expression).toContain("const activeSelectionMatchesTarget = () =>");
    expect(expression).toContain(
      "const waitForTargetSelection = (previousButtonLabel, previousComposerSignal) =>",
    );
  });

  it("accepts a post-click state change even when the footer text is localized", () => {
    const expression = buildModelSelectionExpressionForTest("Thinking 5.5");
    expect(expression).toContain(
      "const selectionStateChanged = (previousButtonLabel, previousComposerSignal) =>",
    );
    expect(expression).toContain("const previousComposerSignal = readComposerModelSignal();");
    expect(expression).toContain("const previousButtonLabel = normalizeText(getButtonLabel());");
    expect(expression).toContain("ariaChecked === 'true'");
    expect(expression).not.toContain(".trailing svg");
  });

  it("finds the rewritten ChatGPT composer pill model button", () => {
    const expression = buildModelSelectionExpressionForTest("gpt-5.5-pro");
    expect(expression).toContain('data-testid="model-switcher-dropdown-button"');
    expect(expression).toContain("button.__composer-pill[aria-haspopup=");
    expect(expression).toContain('button[data-codex-intelligence-trigger="true"]');
    expect(expression).toContain(
      'form[data-chatgpt-composer] button[data-composer-navigation-target="reasoning"]',
    );
    expect(expression).toContain("const findModelButton = () =>");
    expect(expression).toContain("button.__composer-pill')).find(looksLikeModelPill)");
  });

  it("selects GPT-5.5 through the collapsed Advanced -> Model submenu", async () => {
    const harness = await evaluateAdvancedModelPickerExpression();
    expect(harness.result).toEqual({ status: "switched", label: "GPT-5.5" });
    expect(harness.selectedModel).toBe("GPT-5.5");
    expect(harness.clicks.advanced).toBeGreaterThan(0);
    expect(harness.clicks.model).toBeGreaterThan(0);
    expect(harness.clicks.gpt55).toBeGreaterThan(0);
    expect(harness.clicks.effort).toBe(0);
  });

  it("verifies an already-selected GPT-5.5 from the Advanced Model opener", async () => {
    const harness = await evaluateAdvancedModelPickerExpression({ initialModel: "GPT-5.5" });
    expect(harness.result).toEqual({ status: "already-selected", label: "GPT-5.5" });
    expect(harness.clicks.advanced).toBeGreaterThan(0);
    expect(harness.clicks.model).toBe(0);
    expect(harness.clicks.gpt55).toBe(0);
    expect(harness.clicks.effort).toBe(0);
  });

  it("selects GPT-5.5 when the Model opener lists every radio but another model is checked", async () => {
    const harness = await evaluateAdvancedModelPickerExpression({
      openerListsEveryRadio: true,
    });
    expect(harness.result).toEqual({ status: "switched", label: "GPT-5.5" });
    expect(harness.selectedModel).toBe("GPT-5.5");
    expect(harness.clicks.model).toBeGreaterThan(0);
    expect(harness.clicks.gpt55).toBeGreaterThan(0);
    expect(harness.clicks.effort).toBe(0);
  });

  it.each(["最新", "최신"] as const)(
    "switches away from a checked %s when the opener lists the target",
    async (initialModel) => {
      const harness = await evaluateAdvancedModelPickerExpression({
        initialModel,
        openerListsEveryRadio: true,
        listedModels: "GPT-5.5\n" + initialModel,
      });
      expect(harness.result).toEqual({ status: "switched", label: "GPT-5.5" });
      expect(harness.selectedModel).toBe("GPT-5.5");
    },
  );

  it("reports the checked radio when the Model opener also lists the other models", async () => {
    const harness = await evaluateAdvancedModelPickerExpression({
      initialModel: "GPT-5.5",
      openerListsEveryRadio: true,
    });
    expect(harness.result).toEqual({ status: "already-selected", label: "GPT-5.5" });
    expect(harness.selectedModel).toBe("GPT-5.5");
    expect(harness.clicks.model).toBe(0);
    expect(harness.clicks.gpt55).toBe(0);
    expect(harness.clicks.effort).toBe(0);
  });

  it("does not treat Pro or Instant text from another listed radio as the checked model", async () => {
    const instant = await evaluateAdvancedModelPickerExpression({
      targetModel: "GPT-5.5 Instant",
      openerListsEveryRadio: true,
      listedModels: "GPT-5.5 Instant\nGPT-5.6 Sol",
    });
    expect(instant.result).toMatchObject({ status: "option-not-found" });
    expect(instant.clicks.gpt55).toBe(0);
    expect(instant.selectedModel).toBe("GPT-5.6 Sol");

    const pro = await evaluateAdvancedModelPickerExpression({
      targetModel: "GPT-5.5 Pro",
      openerListsEveryRadio: true,
      listedModels: "GPT-5.5 Pro\nGPT-5.6 Sol",
    });
    // A plain GPT-5.5 radio still matches the requested version. This only guards the
    // false already-selected return from the other row's Pro word.
    expect(pro.result).not.toMatchObject({ status: "already-selected" });
    expect(pro.clicks.model).toBeGreaterThan(0);
  });

  it.each(["NFC", "NFD"] as const)(
    "selects models through Korean picker labels in %s",
    async (form) => {
      const harness = await evaluateAdvancedModelPickerExpression({
        advancedWord: "고급".normalize(form),
        modelWord: "모델".normalize(form),
        effortWord: "추론 수준".normalize(form),
      });
      expect(harness.result).toEqual({ status: "switched", label: "GPT-5.5" });
      expect(harness.clicks.advanced).toBeGreaterThan(0);
      expect(harness.clicks.model).toBeGreaterThan(0);
      expect(harness.clicks.effort).toBe(0);
    },
  );

  it("fails closed instead of guessing an unrecognized Model opener", async () => {
    const harness = await evaluateAdvancedModelPickerExpression({ modelWord: "Versjon" });
    expect(harness.result).toMatchObject({ status: "option-not-found" });
    expect(harness.selectedModel).toBe("GPT-5.6 Sol");
    expect(harness.clicks.model).toBe(0);
    expect(harness.clicks.effort).toBe(0);
  });

  it("positively distinguishes the Model opener from its Effort sibling", () => {
    const expression = buildModelSelectionExpressionForTest("Thinking 5.5");
    expect(expression).toContain("const findModelSubmenuOpener = (menu) =>");
    expect(expression).toContain("!containsPickerWord(label, EFFORT_WORDS)");
    expect(expression).toContain("const descendIntoAdvancedModelPicker = () =>");
  });

  it("does not claim a model label when the new Intelligence picker exposes only effort", async () => {
    await expect(evaluateIntelligenceModelSelectionExpression("Thinking 5.5")).resolves.toEqual({
      status: "already-selected",
      label: "",
    });
  });

  it("prefers the concrete Instant row over the GPT-5.5 submenu wrapper", async () => {
    await expect(evaluateIntelligenceModelSelectionExpression("GPT-5.5 Instant")).resolves.toEqual({
      status: "switched",
      label: "Instant",
    });
  });

  it("bounds GPT-5.5 submenu retries when Instant is unavailable", async () => {
    await expect(
      evaluateIntelligenceModelSelectionExpression("GPT-5.5 Instant", "Extra High", false),
    ).resolves.toMatchObject({
      status: "option-not-found",
      hint: { availableOptions: expect.arrayContaining(["GPT-5.5"]) },
    });
  });

  it("does not treat a non-Pro Intelligence effort row as a model label after switching", async () => {
    await expect(
      evaluateIntelligenceModelSelectionExpression("Thinking 5.5", "Pro Extended"),
    ).resolves.toEqual({
      status: "switched",
      label: "",
    });
  });

  it("opens the GPT-5.5 submenu to select hidden Thinking 5.4", async () => {
    await expect(
      evaluateIntelligenceModelSelectionExpression("Thinking 5.4", "Extra High"),
    ).resolves.toEqual({
      status: "switched",
      label: "GPT-5.4",
    });
  });

  it("uses Configure to select Thinking 5.4 in the current picker", async () => {
    await expect(evaluateConfiguredModelSelectionExpression("Thinking 5.4")).resolves.toEqual({
      status: "switched",
      label: "Thinking GPT-5.4",
    });
  });

  it("uses Configure to select and verify the pinned GPT-5.6 Sol variant", async () => {
    await expect(evaluateConfiguredModelSelectionExpression("GPT-5.6 Sol")).resolves.toEqual({
      status: "switched",
      label: "Thinking 5.6 Sol",
    });
  });

  it("accepts configured GPT-5.6 Sol with independent Pro effort", async () => {
    await expect(evaluateConfiguredModelSelectionExpression("GPT-5.6 Sol", "Pro")).resolves.toEqual(
      {
        status: "switched",
        label: "5.6 Sol",
      },
    );
  });

  it("selects the requested variant after changing Configure versions", async () => {
    await expect(evaluateConfiguredModelSelectionExpression("GPT-5.2 Instant")).resolves.toEqual({
      status: "switched",
      label: "Instant GPT-5.2",
    });
    await expect(evaluateConfiguredModelSelectionExpression("Pro 5.4")).resolves.toEqual({
      status: "switched",
      label: "Pro GPT-5.4",
    });
    await expect(evaluateConfiguredModelSelectionExpression("Thinking 5.3")).resolves.toEqual({
      status: "switched",
      label: "Thinking GPT-5.3",
    });
  });

  it("does not accept a generic Thinking label for an explicit 5.4 request", () => {
    const result = evaluateImmediateModelSelectionExpression("Thinking 5.4", "Thinking");
    expect(result).toBeInstanceOf(Promise);
  });

  it("clears Pro thinking before selecting hidden Thinking 5.4", async () => {
    await expect(
      evaluateIntelligenceModelSelectionExpression("Thinking 5.4", "Pro Extended"),
    ).resolves.toEqual({
      status: "switched",
      label: "GPT-5.4",
    });
  });

  it("does not treat a checked GPT-5.5 submenu row as a match for Thinking 5.4", () => {
    const expression = buildModelSelectionExpressionForTest("Thinking 5.4");
    expect(expression).toContain("normalizedText === 'gpt 5 5'");
    expect(expression).toContain("candidateTextVersion !== desiredVersion");
    expect(expression).toContain("canTrustSelectedOption(option, normalizedText, testid)");
  });
});

describe("ensureModelSelection composer-pill wait", () => {
  const noopLogger = (() => {}) as unknown as Parameters<typeof ensureModelSelection>[2];

  const makeRuntime = (statuses: Array<Record<string, unknown>>) => {
    let call = 0;
    const evaluate = vi.fn(async () => {
      const value = statuses[Math.min(call, statuses.length - 1)];
      call += 1;
      return { result: { value } };
    });
    return { evaluate } as unknown as Parameters<typeof ensureModelSelection>[0];
  };

  it("waits for a late-mounting model pill instead of failing on the first miss", async () => {
    const Runtime = makeRuntime([
      { status: "button-missing" },
      { status: "button-missing" },
      { status: "switched", label: "Pro Extended" },
    ]);

    const evidence = await ensureModelSelection(Runtime, "Pro", noopLogger, "select", {
      buttonWaitMs: 1000,
      buttonPollMs: 1,
    });

    expect(evidence.status).toBe("switched");
    expect(evidence.resolvedLabel).toBe("Pro Extended");
    expect(evidence.verified).toBe(true);
    expect((Runtime.evaluate as ReturnType<typeof vi.fn>).mock.calls.length).toBe(3);
  });

  it("gives up once the button-wait deadline passes", async () => {
    const Runtime = makeRuntime([{ status: "button-missing" }]);

    await expect(
      ensureModelSelection(Runtime, "Pro", noopLogger, "select", {
        buttonWaitMs: 5,
        buttonPollMs: 1,
      }),
    ).rejects.toThrow(/Unable to locate the ChatGPT model selector button/);
  });
});

describe("current public Work model fixtures", () => {
  it("refuses an unverified flat option even if the click changes the badge", async () => {
    await expect(
      evaluateMenuModelSelectionExpression("GPT-6.3 Astra", { label: "GPT-6.3 Astra" }),
    ).resolves.toMatchObject({ status: "option-not-found" });
  });
  it("keeps explicit earlier Pro versions separate from the current Pro alias", () => {
    expect(evaluateImmediateModelSelectionExpression("GPT-5.3 Pro", "GPT-5.3 Pro")).toMatchObject({
      status: "already-selected",
    });
  });
  it("does not confuse a named Pro effort with a legacy Pro model", () => {
    expect(() => assertResolvedModelSelectionForTest("GPT-5.5 Pro", "6.3 Astra Pro")).toThrow();
    expect(evaluateImmediateModelSelectionExpression("pro", "6 Pro")).toBeInstanceOf(Promise);
  });
  it.each(["Max", "Pro"])("verifies named models with a %s effort suffix", async (effort) => {
    const label = `6.2 Astra ${effort}`;
    const result = evaluateImmediateModelSelectionExpression(
      "GPT-6.2 Astra",
      label,
      "",
      "",
      undefined,
      "current",
    );
    expect(result).toMatchObject({ status: "already-selected", label });
    for (const strategy of ["select", "strict"] as const) {
      const runtime = {
        evaluate: vi.fn(async () => ({ result: { value: result } })),
      } as unknown as Parameters<typeof ensureModelSelection>[0];
      await expect(
        ensureModelSelection(runtime, "GPT-6.2 Astra", () => {}, strategy),
      ).resolves.toMatchObject({ verified: true, resolvedLabel: label });
    }
    expect(() => assertResolvedModelSelectionForTest("GPT-6.2 Sol", label)).toThrow();
    expect(() => assertResolvedModelSelectionForTest("GPT-6.1 Astra", label)).toThrow();
  });

  it("keeps Pro as a distinct legacy model when verifying a read-only resume", async () => {
    const runtime = {
      evaluate: vi.fn(async () => ({
        result: { value: { status: "already-selected", label: "GPT-5.5 Pro" } },
      })),
    } as unknown as Parameters<typeof ensureModelSelection>[0];
    await expect(
      ensureModelSelection(runtime, "GPT-5.5", () => {}, "strict", { observeOnly: true }),
    ).rejects.toThrow("does not match");
  });

  it.each([
    "GPT-6.3 Astra",
    "GPT-6.2 Astra",
    "GPT-6.2 Sol",
    "GPT-6.1 Sol",
    "GPT-6.1 Terra",
    "GPT-6 Luna",
  ])("selects and verifies %s without substituting another family", async (target) => {
    const result = await evaluateMenuModelSelectionExpression(target, [
      { label: "GPT-6.3 Astra", selectedButtonLabel: "6.3 Astra High" },
      { label: "GPT-6.2 Astra", selectedButtonLabel: "6.2 Astra High" },
      { label: "GPT-6.2 Sol", selectedButtonLabel: "6.2 Sol High" },
      { label: "GPT-6.1 Sol", selectedButtonLabel: "6.1 Sol High" },
      { label: "GPT-6.1 Terra", selectedButtonLabel: "6.1 Terra High" },
      { label: "GPT-6 Luna", selectedButtonLabel: "6 Luna High" },
    ]);
    expect(result).toMatchObject({ status: "switched", label: target });
    expect(() => assertResolvedModelSelectionForTest(target, target)).not.toThrow();
    expect(() => assertResolvedModelSelectionForTest(target, "GPT-6.2 Wrong")).toThrow(
      "exact model and version",
    );
  });
  it("does not treat a generic effort label or other checked model as the requested model", () => {
    expect(
      evaluateImmediateModelSelectionExpression("GPT-6.2 Astra", "High", "", "", "GPT-6.2 Sol"),
    ).not.toMatchObject({ status: "already-selected" });
    expect(() => assertResolvedModelSelectionForTest("GPT-6.3 Astra", "6.2 Astra High")).toThrow();
    expect(() => assertResolvedModelSelectionForTest("GPT-6.2 Astra", "GPT-6 Astra")).toThrow();
    expect(() => assertResolvedModelSelectionForTest("GPT-6.2 Sol", "GPT-6.2 Astra")).toThrow();
  });
});
