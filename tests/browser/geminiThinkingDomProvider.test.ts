import { describe, expect, it, test, vi, afterEach } from "vitest";
import { geminiThinkingDomProvider } from "../../src/browser/providers/geminiThinkingDomProvider.js";

describe("geminiThinkingDomProvider timeouts", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses inputTimeoutMs for UI readiness", async () => {
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    await expect(
      geminiThinkingDomProvider.waitForUi({
        prompt: "hello",
        evaluate: async <T>() => ({ ready: false, requiresLogin: false }) as T,
        delay: async (ms) => {
          now += ms;
        },
        state: { inputTimeoutMs: 2_000 },
      }),
    ).rejects.toThrow("Timed out waiting for Gemini UI prompt input to become ready.");
  });

  it("uses timeoutMs for response polling", async () => {
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    await expect(
      geminiThinkingDomProvider.waitForResponse({
        prompt: "hello",
        evaluate: async <T>() => JSON.stringify({ status: "generating" }) as T,
        delay: async (ms) => {
          now += ms;
        },
        state: { timeoutMs: 4_000 },
      }),
    ).rejects.toThrow("Deep Think timed out waiting for response (4 seconds).");
  });
});

// Synthetic DOM objects execute the production page expressions, including their selectors.
class ElementFixture {
  clicked = 0;
  textContent: string;
  constructor(
    text: string,
    readonly attributes: Record<string, string> = {},
    readonly visible = true,
  ) {
    this.textContent = text;
  }
  getAttribute(name: string) {
    return this.attributes[name] ?? null;
  }
  hasAttribute(name: string) {
    return name in this.attributes;
  }
  getClientRects() {
    return this.visible ? [{}] : [];
  }
  querySelectorAll() {
    return [];
  }
  click() {
    this.clicked++;
  }
}

async function selectFixture(
  mode: "deep-think" | "extended-thinking",
  items: ElementFixture[],
  active: ElementFixture[],
) {
  const tools = new ElementFixture("Tools");
  await geminiThinkingDomProvider.selectMode!({
    prompt: "synthetic prompt",
    delay: async () => {},
    state: { thinkingMode: mode },
    evaluate: async <T>(expression: string) =>
      new Function("document", "HTMLElement", `return ${expression}`)(
        {
          querySelector: () => tools,
          querySelectorAll: (selector: string) =>
            selector.includes("menuitemcheckbox") ? items : active,
        },
        ElementFixture,
      ) as T,
  });
}

describe("thinking mode selection", () => {
  it.each([
    ["extended-thinking", "Extended Thinking"],
    ["extended-thinking", "Complex Problem Solving"],
    ["deep-think", "Deep Thinking"],
    ["deep-think", "Max Parallel Reasoning"],
  ] as const)("selects %s by title or subtitle %s", async (mode, label) => {
    const item = new ElementFixture(label);
    await selectFixture(mode, [item], [new ElementFixture(label)]);
    expect(item.clicked).toBe(1);
  });
  it("recognizes accessible labels and normalized data-test-id values", async () => {
    const item = new ElementFixture("", { "aria-label": "Complex Problem Solving" });
    await selectFixture(
      "extended-thinking",
      [item],
      [new ElementFixture("", { "data-test-id": "deselect-extended-thinking" })],
    );
    expect(item.clicked).toBe(1);
  });
  it("does not toggle an already checked item off", async () => {
    const item = new ElementFixture("Extended Thinking", { "aria-checked": "true" });
    await selectFixture("extended-thinking", [item], [new ElementFixture("Extended Thinking")]);
    expect(item.clicked).toBe(0);
  });
  it("rejects the wrong active mode before prompt submission", async () => {
    await expect(
      selectFixture(
        "extended-thinking",
        [new ElementFixture("Extended Thinking")],
        [new ElementFixture("Deep Think")],
      ),
    ).rejects.toThrow("did not appear selected");
  });
  it.each(["missing", "ambiguous", "hidden", "disabled"])("rejects %s choices", async (kind) => {
    const items =
      kind === "missing"
        ? []
        : kind === "ambiguous"
          ? [new ElementFixture("Extended Thinking"), new ElementFixture("Extended Thinking")]
          : [
              new ElementFixture(
                "Extended Thinking",
                kind === "disabled" ? { "aria-disabled": "true" } : {},
                kind !== "hidden",
              ),
            ];
    await expect(selectFixture("extended-thinking", items, [])).rejects.toThrow("unambiguously");
    expect(items.every((item) => item.clicked === 0)).toBe(true);
  });
});

test("conflicting active modes fail before submission", async () => {
  await expect(
    selectFixture(
      "extended-thinking",
      [new ElementFixture("Extended Thinking")],
      [new ElementFixture("Extended Thinking"), new ElementFixture("Deep Think")],
    ),
  ).rejects.toThrow("did not appear selected");
});

describe("geminiThinkingDomProvider typePrompt", () => {
  it("types through trusted insertText when the flow provides it", async () => {
    const inserted: string[] = [];
    const results = ["focused", "typed"];
    await geminiThinkingDomProvider.typePrompt({
      prompt: "hello",
      evaluate: async <T>() => results.shift() as T,
      delay: async () => {},
      insertText: async (text) => {
        inserted.push(text);
      },
    });
    expect(inserted).toEqual(["hello"]);
  });

  it("fails when the editor is missing or stays empty after insertion", async () => {
    const base = { prompt: "hello", delay: async () => {}, insertText: async () => {} };
    await expect(
      geminiThinkingDomProvider.typePrompt({ ...base, evaluate: async <T>() => "no-editor" as T }),
    ).rejects.toThrow(
      "Gemini prompt was not sent: the prompt box was not found (status=no-editor). Open Gemini in Chrome, make sure the prompt box is ready, and retry.",
    );
    const results = ["focused", "empty"];
    await expect(
      geminiThinkingDomProvider.typePrompt({
        ...base,
        evaluate: async <T>() => results.shift() as T,
      }),
    ).rejects.toThrow(
      "Gemini prompt was not sent: the prompt box stayed empty after text insertion (status=empty). Open Gemini in Chrome, make sure the prompt box is ready, and retry.",
    );
  });
});
