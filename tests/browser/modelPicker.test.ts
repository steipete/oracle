import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { buildModelSelectionExpressionForTest } from "../../src/browser/actions/modelSelection.js";
import {
  buildThinkingTimeExpressionForTest,
  ensureThinkingTime,
} from "../../src/browser/actions/thinkingTime.js";
import { FakeDocument, FakeElement } from "./domFixture.js";
import { withRetries } from "../../src/browser/utils.js";

class Control extends FakeElement {
  onClick?: () => void;
  get id() {
    return this.getAttribute("id") ?? "";
  }
  dispatchEvent(event: Event) {
    if (event.type === "click") this.onClick?.();
    return true;
  }
}

function evaluate(document: FakeDocument, expression: string, advance?: (ms: number) => void) {
  let now = 0;
  return vm.runInNewContext(expression, {
    document: Object.assign(document, {
      getElementById: (id: string) => document.querySelector("#" + id),
      dispatchEvent: () => true,
    }),
    window: { location: { href: "https://chatgpt.com/" }, getComputedStyle: () => ({}) },
    HTMLElement: FakeElement,
    EventTarget: Control,
    MouseEvent: Event,
    KeyboardEvent: Event,
    performance: { now: () => now },
    setTimeout: (callback: () => void, delay: number) => {
      now += delay;
      advance?.(delay);
      callback();
    },
  });
}

// Picker structures reported in #647 and #659. The submenu is a sibling portal.
async function select({
  target = "GPT-6",
  top = ["Default", "GPT-6.2 Sol", "GPT-6 Luna"],
  older = ["GPT-6", "GPT-5.6"],
  checked = "Default",
  switchWorks = true,
  staleTop = false,
  unrelated = false,
  latestIdentity = "gpt-6-2",
  flat = false,
  startingPill = "",
  afterClickPill = "",
  collapsedPill = "",
  simpleRadio = false,
  keepSimple = false,
  openWithConflict = false,
  openSubmenu = false,
  observe = false,
  strictFollowup = false,
  mountDelay = 0,
  controlsOnly = false,
  openerLabel = "Older models",
  badge = checked === "GPT-6" || checked === "Latest" ? "6 Pro" : "6.2 Sol Instant",
}: {
  target?: string;
  top?: string[];
  older?: string[] | null;
  checked?: string;
  switchWorks?: boolean;
  staleTop?: boolean;
  unrelated?: boolean;
  latestIdentity?: string;
  flat?: boolean;
  startingPill?: string;
  afterClickPill?: string;
  collapsedPill?: string;
  simpleRadio?: boolean | "sibling";
  keepSimple?: boolean;
  openWithConflict?: boolean;
  openSubmenu?: boolean;
  observe?: boolean;
  strictFollowup?: boolean;
  mountDelay?: number;
  controlsOnly?: boolean;
  openerLabel?: string;
  badge?: string;
} = {}) {
  const clicks: string[] = [];
  const button = new Control("button", {
    id: "picker",
    "aria-label": "Select ChatGPT model",
    "aria-expanded": "false",
  });
  if (startingPill) button.append(new FakeElement("span", {}, [], startingPill));
  const document = new FakeDocument([button]);
  let mounting = false;
  if (controlsOnly) button.setAttribute("aria-controls", "picker-menu");
  const root = new Control(
    "div",
    controlsOnly
      ? { role: "menu", id: "picker-menu" }
      : { role: "menu", "aria-labelledby": button.id },
  );
  const view = new Control(
    "div",
    flat ? {} : { "data-model-picker-view": older ? "models" : "advanced" },
  );
  const submenu = new Control("div", {
    role: "menu",
    id: "older-list",
    "aria-labelledby": "older",
  });
  const radio = (label: string) => {
    const row = new Control(
      "button",
      { role: "menuitemradio", "aria-checked": String(label === checked) },
      [],
      label,
    );
    if (label === "Latest" && latestIdentity)
      row.setAttribute("data-model-selection-label", latestIdentity);
    row.onClick = () => {
      clicks.push(label);
      if (!switchWorks) return;
      if (flat || afterClickPill) {
        button.children[0]?.remove();
        button.append(new FakeElement("span", {}, [], afterClickPill || label));
      }
      for (const option of document.querySelectorAll('[role="menuitemradio"]')) {
        if (staleTop && view.contains(option)) continue;
        option.setAttribute("aria-checked", String(option === row));
      }
    };
    return row;
  };
  for (const label of top) view.append(radio(label));
  if (older) {
    const toggle = new Control(
      "button",
      { role: "menuitem", "data-model-picker-view-toggle": "" },
      [],
      badge,
    );
    const simple = new Control("div", { "data-model-picker-view": "simple" }, [toggle]);
    const summary = simpleRadio ? radio(checked) : null;
    if (summary) (simpleRadio === "sibling" ? root : simple).append(summary);
    root.append(simple);
    toggle.onClick = () => {
      clicks.push("model");
      summary?.remove();
      if (!keepSimple) simple.remove();
      if (mountDelay) mounting = true;
      else if (!view.isConnected) root.append(view);
    };
    const opener = new Control(
      "button",
      {
        id: "older",
        role: "menuitem",
        "aria-haspopup": "menu",
        "aria-controls": "older-list",
      },
      [],
      openerLabel,
    );
    view.append(opener);
    for (const label of older) submenu.append(radio(label));
    opener.onClick = () => {
      clicks.push("older");
      opener.setAttribute("aria-expanded", "true");
      document.body.append(submenu);
    };
    if (openSubmenu) {
      button.setAttribute("aria-expanded", "true");
      document.body.append(root);
      toggle.onClick();
      opener.onClick();
      submenu.children[0]!.setAttribute("aria-checked", "true");
      clicks.length = 0;
    }
  } else {
    root.append(view);
  }
  button.onClick = () => {
    const open = !root.isConnected;
    button.setAttribute("aria-expanded", String(open));
    button.children[0]?.remove();
    if (open) {
      button.append(new FakeElement("span", {}, [], "Select effort"));
      document.body.append(root);
      if (unrelated) document.body.append(new Control("div", { role: "menu" }, [radio("GPT-6")]));
    } else {
      root.remove();
      submenu.remove();
      if (collapsedPill) button.append(new FakeElement("span", {}, [], collapsedPill));
    }
  };
  if (observe) button.onClick();
  if (openWithConflict) {
    button.onClick();
    view.children[1]!.setAttribute("aria-checked", "true");
  }
  const result = await evaluate(
    document,
    buildModelSelectionExpressionForTest(
      target,
      observe || strictFollowup ? "current" : "select",
      strictFollowup,
    ),
    (ms) => {
      if (!mounting) return;
      mountDelay -= ms;
      if (mountDelay <= 0) {
        mounting = false;
        root.append(view);
      }
    },
  );
  return { result, clicks };
}

describe("ChatGPT model views", () => {
  it("uses the checked family when a badge includes only the version and effort", async () => {
    expect(
      await select({
        target: "GPT-6.2 Astra",
        top: ["GPT-6.2 Astra"],
        checked: "GPT-6.2 Astra",
        badge: "6.2 High",
      }),
    ).toMatchObject({
      result: { status: "already-selected", label: "GPT-6.2 Astra" },
    });
  });
  it("recognizes the localized tier on a named model badge", async () => {
    expect(
      await select({
        target: "GPT-6.2 Astra",
        top: ["GPT-6.2 Astra"],
        checked: "GPT-6.2 Astra",
        badge: "6.2 Astra Hoch",
      }),
    ).toMatchObject({
      result: { status: "already-selected", label: "GPT-6.2 Astra" },
    });
  });
  it("does not accept a checked named row when the badge identifies a different family", async () => {
    expect(
      await select({
        target: "GPT-6.2 Astra",
        top: ["GPT-6.2 Astra"],
        checked: "GPT-6.2 Astra",
        badge: "6.2 Sol Instant",
      }),
    ).toMatchObject({
      result: { status: "option-not-found" },
    });
  });
  it("includes a conflicting checked row in an already opened portal", async () => {
    expect(
      await select({ top: ["GPT-6"], older: ["GPT-5.6"], checked: "GPT-6", openSubmenu: true }),
    ).toMatchObject({
      clicks: [],
      result: { status: "option-not-found" },
    });
  });
  it("reads an open simple view without clicking it during resume", async () => {
    expect(await select({ observe: true, badge: "6 Pro" })).toEqual({
      clicks: [],
      result: { status: "already-selected", label: "GPT-6" },
    });
  });
  it("never trusts the first checked row when the open picker has two", async () => {
    expect(
      await select({
        openWithConflict: true,
        top: ["GPT-6", "Default"],
        checked: "GPT-6",
        older: null,
      }),
    ).toMatchObject({
      clicks: [],
      result: { status: "option-not-found" },
    });
  });
  it("checks the live version even after clicking a legacy alias", async () => {
    expect(
      await select({
        top: ["Default", "Latest"],
        older: null,
        latestIdentity: "",
        afterClickPill: "6.2 Pro",
      }),
    ).toMatchObject({
      clicks: ["Latest"],
      result: { status: "option-not-found" },
    });
  });
  it("preserves named model identity across picker labels and CLI spellings", async () => {
    expect(await select({ target: "gpt-6.2-astra", older: ["GPT-6.2 Astra"] })).toEqual({
      clicks: ["model", "older", "GPT-6.2 Astra"],
      result: { status: "switched", label: "GPT-6.2 Astra" },
    });
  });
  it("selects the exact Older models radio and verifies it while the pill reads Select effort", async () => {
    expect(await select()).toEqual({
      clicks: ["model", "older", "GPT-6"],
      result: { status: "switched", label: "GPT-6" },
    });
  });
  it("does not report a simple badge contradicted by its checked radio on resume", async () => {
    expect(
      await select({ simpleRadio: true, checked: "Latest", badge: "6 Pro", observe: true }),
    ).toEqual({ clicks: [], result: { status: "already-selected", label: null } });
  });
  it.each([
    ["6.2 Sol Instant", "option-not-found"],
    ["6.2 High", "already-selected"],
  ])("checks the family on the collapsed %s pill", async (collapsedPill, status) => {
    expect(
      await select({
        target: "GPT-6.2 Astra",
        top: ["GPT-6.2 Astra"],
        checked: "GPT-6.2 Astra",
        badge: "6.2 High",
        collapsedPill,
      }),
    ).toMatchObject({ result: { status } });
  });
  it("selects a visible model without reopening the list when the toggle stays mounted", async () => {
    expect(
      await select({ keepSimple: true, badge: "Select model", top: ["Default", "GPT-6"] }),
    ).toEqual({
      clicks: ["model", "GPT-6"],
      result: { status: "switched", label: "GPT-6" },
    });
  });
  it.each([true, "sibling"] as const)(
    "opens the model list with a current radio (%s)",
    async (simpleRadio) => {
      expect(await select({ simpleRadio })).toEqual({
        clicks: ["model", "older", "GPT-6"],
        result: { status: "switched", label: "GPT-6" },
      });
    },
  );
  it("recognizes an already checked Older models radio", async () => {
    expect(await select({ checked: "GPT-6" })).toEqual({
      clicks: ["model", "older"],
      result: { status: "already-selected", label: "GPT-6" },
    });
  });
  it("opens the simple view through the trigger's aria-controls alone", async () => {
    expect(await select({ controlsOnly: true })).toEqual({
      clicks: ["model", "older", "GPT-6"],
      result: { status: "switched", label: "GPT-6" },
    });
  });
  it("handles an owned flat list with an Older models submenu", async () => {
    expect(
      await select({ flat: true, top: ["Latest"], latestIdentity: "", checked: "Latest" }),
    ).toEqual({
      clicks: ["model", "older", "GPT-6"],
      result: { status: "switched", label: "GPT-6" },
    });
  });
  it.each(["6 Hoch", "6 높음", "6高い"])(
    "accepts a verified row after a localized %s badge",
    async (badge) => {
      expect(await select({ checked: "GPT-6", badge })).toMatchObject({
        result: { status: "already-selected", label: "GPT-6" },
      });
    },
  );
  it.each(["GPT-6", "GPT-6.1 Terra", "GPT-6.2 Sol", "GPT-6.2 Astra", "GPT-6 Luna"])(
    "does not trust a matching %s badge over Default in either selection mode",
    async (target) => {
      const badge = target.slice(4) + " Pro";
      for (const strictFollowup of [false, true]) {
        const { result, clicks } = await select({
          target,
          strictFollowup,
          startingPill: badge,
          badge,
          top: ["Default", target],
        });
        expect(clicks).toEqual(strictFollowup ? ["model"] : ["model", target]);
        expect(result.status).toBe(strictFollowup ? "option-not-found" : "switched");
      }
    },
  );
  it.each([true, false])(
    "checks a flat list on strict resume without switching (selected=%s)",
    async (selected) => {
      const target = "GPT-6.3 Astra";
      const { result, clicks } = await select({
        target,
        top: ["Default", target],
        older: null,
        flat: true,
        controlsOnly: true,
        startingPill: "6.3 Astra Pro",
        checked: selected ? target : "Default",
        strictFollowup: true,
      });
      expect(clicks).toEqual([]);
      expect(result.status).toBe(selected ? "already-selected" : "option-not-found");
    },
  );
  it("verifies a named model in the portalled submenu on strict resume", async () => {
    const target = "GPT-6.3 Astra";
    const { result, clicks } = await select({
      target,
      top: ["Default"],
      older: [target],
      badge: "6.3 Pro",
      checked: target,
      strictFollowup: true,
    });
    expect(clicks).toEqual(["model", "older"]);
    expect(result).toEqual({ status: "already-selected", label: target });
  });
  it.each([true, false])(
    "checks the explicit Astra radio behind a matching Default pill (switch=%s)",
    async (switchWorks) => {
      const { result, clicks } = await select({
        target: "GPT-6.3 Astra",
        startingPill: "6.3 Astra Pro",
        badge: "6.3 Astra Pro",
        top: ["Default", "GPT-6.3 Astra"],
        checked: "Default",
        switchWorks,
      });
      expect(clicks).toContain("GPT-6.3 Astra");
      expect(result).toMatchObject({ status: switchWorks ? "switched" : "option-not-found" });
    },
  );
  it.each([
    ["Default", 0, false],
    ["GPT-6.3 Astra", 0, true],
    ["missing", 0, false],
    ["Default", 600, false],
    ["GPT-6.3 Astra", 600, true],
    ["GPT-6.3 Astra", 30000, false],
  ] as const)(
    "only observes the explicit Astra row on strict follow-up (checked=%s, delay=%i)",
    async (checked, mountDelay, accepted) => {
      const target = "GPT-6.3 Astra";
      const { result, clicks } = await select({
        target,
        strictFollowup: true,
        mountDelay,
        startingPill: "6.3 Astra Pro",
        badge: "6.3 Astra Pro",
        top: ["Default", target],
        checked,
      });
      expect(clicks).toEqual(["model"]);
      expect(result).toMatchObject(
        accepted ? { status: "already-selected", label: target } : { status: "option-not-found" },
      );
    },
  );
  it.each([
    [true, "Advanced", false],
    [false, "Advanced", false],
    [true, "詳細設定", false],
    [false, "詳細表示", false],
    [true, "Advanced", true],
    [false, "Advanced", true],
    [false, "Advanced", "ambiguous-latest"],
    [false, "詳細設定", "ambiguous-latest"],
  ] as const)(
    "observes Advanced → Model without touching effort (selected=%s, label=%s, nested=%s)",
    async (selected, advancedLabel, nested) => {
      const alias = nested === "ambiguous-latest";
      const target = alias ? "GPT-6" : "GPT-6.3 Astra";
      const clicks: string[] = [];
      const button = new Control(
        "button",
        { id: "picker", "aria-label": "Select ChatGPT model", "aria-expanded": "false" },
        [],
        alias ? "6 Pro" : "6.3 Astra Pro",
      );
      const document = new FakeDocument([button]);
      const toggle = new Control("button", { role: "menuitem" }, [], advancedLabel);
      const root = new Control(
        "div",
        { role: "menu", "data-testid": "composer-intelligence-picker-content" },
        [toggle],
      );
      const opener = new Control(
        "button",
        { role: "menuitem", "aria-haspopup": "menu", "aria-controls": "model-options" },
        [],
        advancedLabel === "Advanced" ? "Model" : "モデル",
      );
      const effort = new Control(
        "button",
        { role: "menuitem", "aria-haspopup": "menu" },
        [],
        advancedLabel === "Advanced" ? "Effort" : "モデルの思考量",
      );
      const advanced = new Control(
        "div",
        { "data-testid": "composer-model-picker-slider-advanced-view" },
        [effort, opener],
      );
      const submenu = new Control("div", { role: "menu", id: "model-options" });
      const olderMenu = new Control("div", { role: "menu", id: "older-models" });
      if (nested) {
        const older = new Control(
          "button",
          { role: "menuitem", "aria-haspopup": "menu", "aria-controls": "older-models" },
          [],
          advancedLabel === "Advanced" ? "Older models" : "以前のモデル",
        );
        older.onClick = () => {
          clicks.push("older");
          older.setAttribute("aria-expanded", "true");
          document.body.append(olderMenu);
        };
        submenu.append(older);
      }
      for (const name of alias ? ["Latest", "GPT-5.6"] : ["Default", target]) {
        const option = new Control(
          "button",
          {
            role: "menuitemradio",
            "aria-checked": String(alias ? name === "Latest" : selected === (name === target)),
          },
          [],
          name,
        );
        option.onClick = () => clicks.push(name);
        (nested && name === (alias ? "GPT-5.6" : target) ? olderMenu : submenu).append(option);
      }
      button.onClick = () => {
        if (root.isConnected) {
          root.remove();
          submenu.remove();
          olderMenu.remove();
          button.setAttribute("aria-expanded", "false");
        } else {
          document.body.append(root);
          button.setAttribute("aria-expanded", "true");
        }
      };
      let delay = 0;
      toggle.onClick = () => {
        clicks.push("advanced");
        toggle.setAttribute("aria-expanded", "true");
        delay = 600;
      };
      effort.onClick = () => clicks.push("effort");
      opener.onClick = () => {
        clicks.push("model");
        opener.setAttribute("aria-expanded", "true");
        document.body.append(submenu);
      };
      const result = await evaluate(
        document,
        buildModelSelectionExpressionForTest(target, "current", true),
        (ms) => {
          if (delay > 0 && (delay -= ms) <= 0) {
            toggle.remove();
            root.append(advanced);
          }
        },
      );
      expect(clicks).toEqual(nested ? ["advanced", "model", "older"] : ["advanced", "model"]);
      expect(result.status).toBe(selected ? "already-selected" : "option-not-found");
      expect(root.isConnected).toBe(false);
    },
  );
  it.each([
    ["listbox", "option", "aria-selected"],
    ["listbox", "option", "aria-checked"],
    ["dialog", "radio", "aria-checked"],
  ])("checks exact selection in an owned %s", async (role, item, attr) => {
    const target = "GPT-6.3 Astra";
    for (const owned of [true, false]) {
      for (const works of [true, false]) {
        const button = new Control(
          "button",
          {
            "aria-label": "Select ChatGPT model",
            "aria-controls": "models",
            "aria-expanded": "false",
          },
          [],
          "6.3 Astra Pro",
        );
        const row = new Control("button", { role: item, [attr]: "false" }, [], target);
        const other = new Control("button", { role: item, [attr]: "true" }, [], "Default");
        const list = new Control("div", { role, id: owned ? "models" : "foreign" }, [row, other]);
        const document = new FakeDocument([button]);
        let clicks = 0;
        button.onClick = () => {
          if (list.isConnected) list.remove();
          else document.body.append(list);
          button.setAttribute("aria-expanded", String(list.isConnected));
        };
        row.onClick = () => {
          clicks++;
          if (works) {
            row.setAttribute(attr, "true");
            other.setAttribute(attr, "false");
          }
        };
        const result = await evaluate(document, buildModelSelectionExpressionForTest(target));
        expect(result.status).toBe(owned && works ? "switched" : "option-not-found");
        expect(clicks).toBe(owned ? 1 : 0);
      }
    }
  });
  it.each(["new", "preexisting", "ambiguous", "already-open", "portal", "conflict"])(
    "binds only the single flat menu opened by the legacy trigger (%s)",
    async (mode) => {
      const target = "GPT-6.3 Astra";
      const button = new Control(
        "button",
        { "data-testid": "model-switcher-dropdown-button", "aria-expanded": "false" },
        [],
        "6.3 Astra Pro",
      );
      const document = new FakeDocument([button]);
      const makeMenu = () =>
        new Control("div", { role: "menu" }, [
          new Control("button", { role: "menuitemradio", "aria-checked": "true" }, [], target),
        ]);
      const menu = makeMenu();
      if (mode === "conflict") menu.children[0].setAttribute("aria-selected", "false");
      if (mode === "portal") {
        menu.children[0].remove();
        const other = new Control(
          "button",
          { role: "menuitemradio", "aria-checked": "false" },
          [],
          "Default",
        );
        const older = new Control(
          "button",
          { role: "menuitem", "aria-haspopup": "menu", "aria-controls": "legacy-older" },
          [],
          "Older models",
        );
        older.onClick = () => {
          const child = makeMenu();
          child.setAttribute("id", "legacy-older");
          document.body.append(child);
          older.setAttribute("aria-expanded", "true");
        };
        menu.append(other);
        menu.append(older);
      }
      if (mode === "preexisting" || mode === "already-open") document.body.append(menu);
      if (mode === "already-open") button.setAttribute("aria-expanded", "true");
      let triggerClicks = 0;
      button.onClick = () => {
        triggerClicks++;
        const open = button.getAttribute("aria-expanded") !== "true";
        button.setAttribute("aria-expanded", String(open));
        if (mode === "preexisting") return;
        if (open) {
          document.body.append(menu);
          if (mode === "ambiguous") document.body.append(makeMenu());
        } else menu.remove();
      };
      const result = await evaluate(
        document,
        buildModelSelectionExpressionForTest(target, "current", true),
      );
      if (mode === "portal") expect(triggerClicks).toBe(2);
      expect(result.status).toBe(
        mode === "new" || mode === "already-open" || mode === "portal"
          ? "already-selected"
          : "option-not-found",
      );
    },
  );
  it("reopens a dismissed legacy menu to read the checked row after a switch", async () => {
    const target = "GPT-6.3 Astra";
    const button = new Control("button", {
      "data-testid": "model-switcher-dropdown-button",
      "aria-expanded": "false",
    });
    const document = new FakeDocument([button]);
    let checked = false,
      opens = 0;
    let menu: Control | undefined;
    const close = () => {
      menu?.remove();
      button.setAttribute("aria-expanded", "false");
    };
    button.onClick = () => {
      if (menu?.isConnected) return close();
      opens++;
      const row = new Control(
        "button",
        { role: "menuitemradio", "aria-checked": String(checked) },
        [],
        target,
      );
      menu = new Control("div", { role: "menu" }, [row]);
      row.onClick = () => {
        checked = true;
        close();
      };
      document.body.append(menu);
      button.setAttribute("aria-expanded", "true");
    };
    expect(await evaluate(document, buildModelSelectionExpressionForTest(target))).toEqual({
      status: "switched",
      label: target,
    });
    expect(opens).toBe(2);
  });
  it("uses the explicit top-level row before opening Older models", async () => {
    expect(await select({ top: ["Default", "GPT-6"] })).toEqual({
      clicks: ["model", "GPT-6"],
      result: { status: "switched", label: "GPT-6" },
    });
  });
  it("inspects the model list submenu with a localized opener before accepting Latest", async () => {
    expect(
      await select({
        top: ["Latest"],
        checked: "Latest",
        latestIdentity: "",
        openerLabel: "Ältere Modelle",
      }),
    ).toEqual({
      clicks: ["model", "older", "GPT-6"],
      result: { status: "switched", label: "GPT-6" },
    });
  });
  it("still opens the Model submenu in the older Advanced view", async () => {
    const button = new Control(
      "button",
      { id: "picker", "aria-expanded": "true", "aria-label": "Select ChatGPT model" },
      [],
      "Select effort",
    );
    const toggle = new Control(
      "button",
      { "data-model-picker-view-toggle": "true" },
      [],
      "Advanced",
    );
    const opener = new Control(
      "button",
      { role: "menuitem", "aria-haspopup": "menu" },
      [],
      "Model",
    );
    const view = new Control("div", { "data-model-picker-view": "advanced" }, [toggle, opener]);
    const menu = new Control("div", { role: "menu", "aria-labelledby": button.id }, [view]);
    const document = new FakeDocument([button, menu]);
    const clicks: string[] = [];
    toggle.onClick = () => {
      clicks.push("toggle");
    };
    opener.onClick = () => {
      clicks.push("model");
      view.append(
        new Control("button", { role: "menuitemradio", "aria-checked": "true" }, [], "GPT-6"),
      );
    };
    expect(await evaluate(document, buildModelSelectionExpressionForTest("GPT-6"))).toEqual({
      status: "already-selected",
      label: "GPT-6",
    });
    expect(clicks).toEqual(["model"]);
  });
  it("prefers the explicit row over a checked Latest mapped to another version", async () => {
    expect(
      await select({ top: ["Latest", "GPT-6.2", "GPT-6"], checked: "Latest", older: null }),
    ).toEqual({
      clicks: ["GPT-6"],
      result: { status: "switched", label: "GPT-6" },
    });
  });
  it("refuses Latest mapped to another version without an explicit row", async () => {
    expect(
      await select({ top: ["Latest", "GPT-6.2"], checked: "Latest", older: null }),
    ).toMatchObject({ clicks: [], result: { status: "option-not-found" } });
  });
  it("does not give a strict resume a contradicted alias as proof", async () => {
    expect(
      await select({ top: ["Latest", "GPT-6"], checked: "Latest", older: null, observe: true }),
    ).toEqual({
      clicks: [],
      result: { status: "already-selected", label: null },
    });
  });
  it("inspects an open flat menu before returning a checked alias on resume", async () => {
    expect(
      await select({
        top: ["Latest", "GPT-6"],
        checked: "Latest",
        older: null,
        flat: true,
        observe: true,
      }),
    ).toEqual({
      clicks: [],
      result: { status: "already-selected", label: null },
    });
  });
  it("reports a different checked version without switching when observing", async () => {
    expect(
      await select({ top: ["GPT-6", "GPT-6.2"], checked: "GPT-6.2", older: null, observe: true }),
    ).toEqual({
      clicks: [],
      result: { status: "already-selected", label: "GPT-6.2" },
    });
  });
  it("does not trust a checked alias contradicted by the starting version", async () => {
    expect(
      await select({
        top: ["Latest"],
        checked: "Latest",
        older: null,
        latestIdentity: "",
        startingPill: "5.6 Pro",
      }),
    ).toMatchObject({
      clicks: [],
      result: { status: "option-not-found" },
    });
  });
  it.each([
    ["6.2 Pro", "option-not-found"],
    ["6 Pro", "switched"],
  ])("checks the collapsed pill %s after choosing legacy Latest", async (collapsedPill, status) => {
    expect(
      await select({
        top: ["Latest", "GPT-6.2"],
        checked: "GPT-6.2",
        older: null,
        latestIdentity: "",
        collapsedPill,
      }),
    ).toMatchObject({ clicks: ["Latest"], result: { status } });
  });
  it("supports an explicitly identified alias inside Older models", async () => {
    expect(await select({ older: ["Latest"], checked: "Latest", latestIdentity: "gpt-6" })).toEqual(
      {
        clicks: ["model", "older"],
        result: { status: "already-selected", label: "Latest" },
      },
    );
  });
  it("keeps the visible version as evidence when the model list replaces the badge", async () => {
    expect(
      await select({
        top: ["Latest"],
        checked: "Latest",
        older: ["GPT-5.6"],
        latestIdentity: "gpt-6",
        badge: "6.2 Sol Instant",
      }),
    ).toMatchObject({
      clicks: ["model", "older"],
      result: { status: "option-not-found" },
    });
  });
  it("can leave a newer version through an unchecked alias explicitly mapped to GPT-6", async () => {
    expect(
      await select({
        top: ["Latest", "GPT-6.2"],
        checked: "GPT-6.2",
        older: null,
        latestIdentity: "gpt-6",
        startingPill: "GPT-6.2",
      }),
    ).toEqual({
      clicks: ["Latest"],
      result: { status: "switched", label: "Latest" },
    });
  });
  it("does not guess what Latest means on a new picker missing GPT-6", async () => {
    expect(
      await select({ top: ["Latest"], checked: "Latest", older: ["GPT-5.6"], latestIdentity: "" }),
    ).toMatchObject({
      clicks: ["model", "older"],
      result: { status: "option-not-found" },
    });
  });
  it("checks the explicit row before a selected alias in a flat menu", async () => {
    expect(
      await select({
        top: ["Latest", "GPT-6"],
        checked: "Latest",
        older: null,
        flat: true,
        latestIdentity: "",
      }),
    ).toEqual({
      clicks: ["GPT-6"],
      result: { status: "switched", label: "GPT-6" },
    });
  });
  it("retains a verified legacy alias after checking Older models for an explicit row", async () => {
    expect(
      await select({
        top: ["Latest"],
        checked: "Latest",
        older: ["GPT-5.6"],
        latestIdentity: "gpt-6",
      }),
    ).toEqual({
      clicks: ["model", "older"],
      result: { status: "already-selected", label: "Latest" },
    });
  });
  it.each([["GPT-6 Luna"], ["GPT-6", "GPT-6"]].map((older) => ({ older })))(
    "refuses missing or ambiguous radios in $older",
    async ({ older }) => {
      expect(await select({ older, unrelated: true })).toMatchObject({
        clicks: ["model", "older"],
        result: { status: "option-not-found" },
      });
    },
  );
  it.each([{ switchWorks: false }, { staleTop: true }])(
    "requires a checked radio without a conflicting top selection %j",
    async (options) => {
      expect(await select(options)).toMatchObject({
        clicks: ["model", "older", "GPT-6"],
        result: { status: "option-not-found" },
      });
    },
  );
});

describe("simple Power view after model selection", () => {
  it("does not reuse pre-move model evidence across effort retries", async () => {
    const button = new Control(
      "button",
      { id: "picker", "aria-label": "Select ChatGPT model", "aria-expanded": "true" },
      [],
      "Select effort",
    );
    const badge = new Control(
      "button",
      { "data-model-picker-view-toggle": "true" },
      [],
      "6.2 High",
    );
    const thumb = new Control("div", {
      role: "slider",
      "aria-valuemin": "0",
      "aria-valuemax": "5",
      "aria-valuenow": "4",
    });
    const power = new Control(
      "div",
      { role: "menuitem", "data-reasoning-slider": "true", "aria-describedby": "announcement" },
      [thumb],
    );
    const wrapper = new Control("div", { "data-model-picker-power-slider": "" }, [power]);
    const simple = new Control("div", { "data-model-picker-view": "simple" }, [badge, wrapper]);
    const menu = new Control("div", { role: "menu", "aria-labelledby": button.id }, [simple]);
    const announcement = new Control("span", { id: "announcement" }, [], "High, 5 of 6.");
    const document = new FakeDocument([new Control("form", {}, [button]), menu, announcement]);
    power.dispatchEvent = (event) => {
      if (event.type === "keydown") {
        thumb.setAttribute("aria-valuenow", "5");
        badge.remove();
        simple.append(
          new Control("button", { "data-model-picker-view-toggle": "true" }, [], "6.2 Pro"),
        );
        announcement.remove();
        document.body.append(new Control("span", { id: "announcement" }, [], "Pro, 6 of 6."));
      }
      return true;
    };
    let attempts = 0;
    const runtime = {
      evaluate: async ({ expression }: { expression: string }) => ({
        result: { value: await evaluate(document, expression) },
      }),
    };
    const selectEffort = () => {
      attempts++;
      return ensureThinkingTime(
        runtime as never,
        "pro",
        () => {},
        "GPT-6.2 Astra",
        "GPT-6.2 Astra",
      );
    };
    await expect(withRetries(selectEffort, { retries: 2, delayMs: 0 })).rejects.toThrow(
      /requested model/,
    );
    expect(thumb.getAttribute("aria-valuenow")).toBe("5");
    expect(attempts).toBe(1);
  });
  it("refuses a checked alias when the open simple view displays a conflicting version", async () => {
    const button = new Control(
      "button",
      { id: "picker", "aria-expanded": "true", "aria-label": "Select ChatGPT model" },
      [],
      "Select effort",
    );
    const toggle = new Control("button", { "data-model-picker-view-toggle": "" }, [], "6.2 Pro");
    const latest = new Control(
      "button",
      { role: "menuitemradio", "aria-checked": "true" },
      [],
      "Latest",
    );
    const simple = new Control("div", { "data-model-picker-view": "simple" }, [toggle, latest]);
    const menu = new Control("div", { role: "menu", "aria-labelledby": button.id }, [simple]);
    const document = new FakeDocument([button, menu]);
    expect(await evaluate(document, buildModelSelectionExpressionForTest("GPT-6"))).toMatchObject({
      status: "option-not-found",
    });
  });
  it.each(["already-selected", "switched"])(
    "rechecks the model after Pro is %s without clicking another row",
    async (status) => {
      const events: string[] = [];
      const runtime = {
        evaluate: async ({ expression }: { expression: string }) => {
          if (expression.includes("const MODEL_STRATEGY")) {
            events.push("observe");
            expect(expression).toContain('const MODEL_STRATEGY = "current"');
            expect(expression).toContain("const observeModelRow = true");
            return { result: { value: { status: "already-selected", label: "Default" } } };
          }
          events.push("effort");
          return { result: { value: { status, label: "Pro" } } };
        },
      };
      const target = "GPT-6.3 Astra";
      await expect(
        withRetries(() => ensureThinkingTime(runtime as never, "pro", () => {}, target, target), {
          retries: 2,
          delayMs: 0,
        }),
      ).rejects.toThrow(/requested model/);
      expect(events).toEqual(["effort", "observe"]);
    },
  );
  it("refuses a different model after an unverified non-Pro effort click", async () => {
    const target = "GPT-6.2 Sol";
    const runtime = {
      evaluate: async ({ expression }: { expression: string }) => ({
        result: {
          value: expression.includes("const MODEL_STRATEGY")
            ? { status: "already-selected", label: "Default" }
            : { status: "selection-unverified" },
        },
      }),
    };
    await expect(
      ensureThinkingTime(runtime as never, "standard", () => {}, target, target),
    ).rejects.toThrow(/requested model/);
  });
  it("blocks a non-Pro submission when the model cannot be confirmed", async () => {
    const runtime = {
      evaluate: async () => ({
        result: { value: { status: "selection-unverified", modelUnverified: true } },
      }),
    };
    await expect(
      ensureThinkingTime(runtime as never, "standard", () => {}, "GPT-6"),
    ).rejects.toThrow(/requested model/);
  });
  it.each([
    ["6 Pro", null, "already-selected"],
    ["6Pro", null, "already-selected"],
    ["6 Extra-high", null, "already-selected"],
    ["6.2 Pro", null, "selection-unverified"],
    ["6 Sol Pro", null, "selection-unverified"],
    ["6 Pro", "Default", "selection-unverified"],
    ["6 Pro", "Latest", "selection-unverified"],
    ["Select model", "Latest", "selection-unverified"],
    ["Select effort", "Latest", "selection-unverified"],
    ["Advanced", "Latest", "already-selected"],
    ["고급", "최신", "already-selected"],
    ["6.2 Pro", "GPT-6", "selection-unverified"],
  ])("checks the %s badge and %s radio", async (badge, checked, status) => {
    const button = new Control(
      "button",
      { id: "picker", "aria-label": "Select ChatGPT model", "aria-expanded": "true" },
      [],
      "Select effort",
    );
    const toggle = new Control(
      "button",
      { role: "menuitem", "data-model-picker-view-toggle": "true" },
      [],
      badge,
    );
    const thumb = new Control("div", {
      role: "slider",
      "aria-valuemin": "0",
      "aria-valuemax": "4",
      "aria-valuenow": "4",
    });
    const power = new Control(
      "div",
      { role: "menuitem", "data-reasoning-slider": "true", "aria-describedby": "announcement" },
      [thumb],
    );
    const wrapper = new Control("div", { "data-model-picker-power-slider": "" }, [power]);
    const simple = new Control("div", { "data-model-picker-view": "simple" }, [toggle, wrapper]);
    if (badge === "6Pro") button.setAttribute("aria-controls", "power-menu");
    const menu = new Control(
      "div",
      badge === "6Pro"
        ? { role: "menu", id: "power-menu" }
        : { role: "menu", "aria-labelledby": button.id },
      [simple],
    );
    if (checked)
      menu.append(
        new Control(
          "div",
          {
            role: "menuitemradio",
            "aria-checked": "true",
            "data-model-selection-label":
              badge.startsWith("Select ") || badge === "Advanced" || badge === "고급"
                ? ""
                : checked === "Latest"
                  ? "gpt-6-2"
                  : "gpt-6",
          },
          [],
          checked,
        ),
      );
    if (badge === "Select model")
      simple.append(
        new Control("div", { role: "menuitemradio", "aria-checked": "false" }, [], "GPT-6"),
      );
    const announcement = new Control("span", { id: "announcement" }, [], "Pro, 5 of 5.");
    const document = new FakeDocument([new Control("form", {}, [button]), menu, announcement]);
    if (badge === "6.2 Pro" && !checked) {
      thumb.setAttribute("aria-valuemax", "5");
      thumb.setAttribute("aria-valuenow", "5");
      announcement.remove();
      document.body.append(new Control("span", { id: "announcement" }, [], "Pro, 6 of 6."));
      for (const [verified, expected] of [
        ["GPT-6.2 Astra", "already-selected"],
        ["GPT-6.2 Sol", "selection-unverified"],
        [null, "selection-unverified"],
      ] as const) {
        expect(
          await evaluate(
            document,
            buildThinkingTimeExpressionForTest("pro", "GPT-6.2 Astra", verified),
          ),
        ).toMatchObject({ status: expected });
      }
    }
    expect(
      await evaluate(document, buildThinkingTimeExpressionForTest("pro", "GPT-6")),
    ).toMatchObject(
      status === "selection-unverified" ? { status, modelUnverified: true } : { status },
    );
  });
});
