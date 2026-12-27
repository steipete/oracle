import { afterEach, describe, expect, test, vi } from "vitest";
import { clearComposerAttachments } from "../../src/browser/actions/attachments.js";
import { FakeDocument, FakeElement, FakeInputElement } from "./domFixture.js";

type ClickableElement = FakeElement & { click?: () => void };

function fixture() {
  const form = new FakeElement("form", { "data-chatgpt-composer": "" }, [
    new FakeElement("textarea", { id: "prompt-textarea" }),
    new FakeInputElement([]),
    new FakeElement("button", { "data-testid": "send-button" }),
  ]);
  const document = new FakeDocument([form]);
  const renderer = {};
  const evaluate = (expression: string) =>
    new Function(
      "document",
      "HTMLElement",
      "HTMLInputElement",
      "HTMLButtonElement",
      "window",
      "globalThis",
      "location",
      `return ${expression};`,
    )(
      document,
      FakeElement,
      FakeInputElement,
      FakeElement,
      { getComputedStyle: () => ({ pointerEvents: "auto" }) },
      renderer,
      new URL("https://chatgpt.com/"),
    );
  const runtime = {
    evaluate: vi.fn(async ({ expression }: { expression: string }) => ({
      result: { value: evaluate(expression) },
    })),
  };
  // Current ChatGPT Japanese card: no test ID, hover-only removal button inside
  // [data-composer-attachments] > ... > [class~="group/composer-attachment"].
  const addJapaneseCard = (name: string, parent = form, removeOnClick = true) => {
    const control: ClickableElement = new FakeElement("button", {
      type: "button",
      "aria-label": `${name} を削除`,
      class: "opacity-0 pointer-events-none group-hover/composer-attachment:opacity-100",
    });
    const wrapper = new FakeElement(
      "div",
      { "data-composer-attachments": "", "data-visible-attachments": "" },
      [
        new FakeElement("div", {}, [
          new FakeElement("span", { class: "group/composer-attachment" }, [
            new FakeElement("span", {}, [
              new FakeElement("span", { class: "truncate" }, [], name),
              new FakeElement("button", { type: "button", "aria-label": name }),
            ]),
            control,
          ]),
        ]),
      ],
    );
    control.click = vi.fn(() => {
      if (removeOnClick) wrapper.remove();
    });
    parent.append(wrapper);
    return { control, wrapper };
  };
  const addEnglishChip = (parent = form) => {
    const control: ClickableElement = new FakeElement("button", { "aria-label": "Remove file" });
    const chip = new FakeElement("div", { "data-testid": "attachment-chip" }, [control]);
    control.click = vi.fn(() => chip.remove());
    parent.append(chip);
    return { control, chip };
  };
  const addUnscopedJapaneseButton = (label: string, parent: FakeElement) => {
    const control: ClickableElement = new FakeElement("button", {
      type: "button",
      "aria-label": label,
    });
    control.click = vi.fn();
    parent.append(control);
    return control;
  };
  return { form, document, runtime, addJapaneseCard, addEnglishChip, addUnscopedJapaneseButton };
}

describe("clearComposerAttachments", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("removes a stale Japanese attachment card left in a reused composer", async () => {
    const f = fixture();
    const { control, wrapper } = f.addJapaneseCard("stale.md");
    await expect(clearComposerAttachments(f.runtime as never, 1_000)).resolves.toBeUndefined();
    expect(control.click).toHaveBeenCalledTimes(1);
    expect(wrapper.isConnected).toBe(false);
    expect(f.document.querySelector("[data-composer-attachments]")).toBeNull();
  });

  test("still removes a legacy English 'Remove file' chip", async () => {
    const f = fixture();
    const { control, chip } = f.addEnglishChip();
    await expect(clearComposerAttachments(f.runtime as never, 1_000)).resolves.toBeUndefined();
    expect(control.click).toHaveBeenCalledTimes(1);
    expect(chip.isConnected).toBe(false);
  });

  test.each(["Japanese", "English"])(
    "clears a legacy %s card beside the single composer form",
    async (locale) => {
      const f = fixture();
      f.form.remove();
      const wrapper = new FakeElement("div", {}, [f.form]);
      f.document.body.append(wrapper);
      const card =
        locale === "Japanese" ? f.addJapaneseCard("stale.md", wrapper) : f.addEnglishChip(wrapper);
      await expect(clearComposerAttachments(f.runtime as never, 1_000)).resolves.toBeUndefined();
      expect(card.control.click).toHaveBeenCalledTimes(1);
      expect(card.control.isConnected).toBe(false);
    },
  );

  test.each(["Japanese", "English"])(
    "does not clear a sibling composer's %s file",
    async (locale) => {
      const f = fixture();
      const sibling = new FakeElement("form", { "data-testid": "composer" }, [
        new FakeElement("textarea"),
        new FakeElement("button", { "data-testid": "send-button" }),
      ]);
      f.form.remove();
      f.document.body.append(new FakeElement("div", {}, [f.form, sibling]));
      const active = f.addJapaneseCard("active.md");
      const other =
        locale === "Japanese" ? f.addJapaneseCard("other.md", sibling) : f.addEnglishChip(sibling);
      await expect(clearComposerAttachments(f.runtime as never, 1_000)).resolves.toBeUndefined();
      expect(active.control.click).toHaveBeenCalledTimes(1);
      expect(other.control.click).not.toHaveBeenCalled();
      expect(other.control.isConnected).toBe(true);
    },
  );

  test("ignores Japanese 削除 buttons outside the attachment card markers", async () => {
    const f = fixture();
    const sidebar = f.addUnscopedJapaneseButton("履歴 を削除", f.document.body);
    const inForm = f.addUnscopedJapaneseButton("下書き を削除", f.form);
    const bareWrapper = new FakeElement("div", { "data-composer-attachments": "" });
    f.form.append(bareWrapper);
    const noGroup = f.addUnscopedJapaneseButton("file.md を削除", bareWrapper);
    await expect(clearComposerAttachments(f.runtime as never, 1_000)).resolves.toBeUndefined();
    expect(sidebar.click).not.toHaveBeenCalled();
    expect(inForm.click).not.toHaveBeenCalled();
    expect(noGroup.click).not.toHaveBeenCalled();
  });

  test("fails closed when a Japanese card survives its removal click", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const logger = vi.fn();
    const { control, wrapper } = f.addJapaneseCard("sticky.md", f.form, false);
    const promise = clearComposerAttachments(f.runtime as never, 1_000, logger);
    const settled = expect(promise).rejects.toThrow(/Existing attachments still present/);
    await vi.advanceTimersByTimeAsync(2_000);
    await settled;
    expect(control.click).toHaveBeenCalled();
    expect(wrapper.isConnected).toBe(true);
    expect(logger).toHaveBeenCalledWith(expect.stringContaining("Attachment cleanup timed out"));
  });
});

test("cleanup leaves a foreign form's selected file untouched beside a composer toolbar", async () => {
  const f = fixture();
  const foreign = new FakeElement("form", { id: "foreign" });
  const input = Object.assign(new FakeInputElement([{ name: "foreign.txt" }]), {
    form: foreign,
    value: "selected",
  });
  input.setAttribute("form", "foreign");
  f.form.remove();
  f.document.body.append(foreign);
  f.document.body.append(
    new FakeElement("div", {}, [
      f.form,
      new FakeElement("div", { "data-testid": "composer-toolbar" }),
      input,
    ]),
  );
  await expect(clearComposerAttachments(f.runtime as never, 500)).resolves.toBeUndefined();
  expect(input.value).toBe("selected");
});
test("cleanup still clears the known form when Send ownership is ambiguous", async () => {
  const f = fixture();
  f.form.querySelector('[data-testid="send-button"]')!.remove();
  const { control } = f.addEnglishChip();
  f.form.remove();
  const toolbar = new FakeElement("div", { "data-testid": "composer-toolbar" }, [
    new FakeElement("button", { "data-testid": "send-button" }),
  ]);
  const foreign = new FakeElement("form");
  const other = f.addEnglishChip(foreign);
  f.document.body.append(new FakeElement("div", {}, [f.form, foreign, toolbar]));
  await clearComposerAttachments(f.runtime as never, 1000);
  expect(control.click).toHaveBeenCalledOnce();
  expect(other.control.click).not.toHaveBeenCalled();
});
test.each(["main", "div"])(
  "a project file outside a marked composer in %s cannot be cleared",
  async (parent) => {
    const f = fixture();
    f.form.remove();
    const composer = new FakeElement("div", { "data-testid": "unified-composer" }, [f.form]);
    const panel = new FakeElement("div", { "data-testid": "project-files" });
    const other = f.addEnglishChip(panel);
    f.document.body.append(new FakeElement(parent, {}, [composer, panel]));
    await clearComposerAttachments(f.runtime as never, 1000);
    expect(other.control.click).not.toHaveBeenCalled();
  },
);

test("a form-less prompt in main cannot clear another upload panel", async () => {
  const f = fixture();
  f.form.remove();
  const panel = new FakeElement("div", { "data-testid": "file-panel" });
  const other = f.addEnglishChip(panel);
  f.document.body.append(
    new FakeElement("main", {}, [new FakeElement("textarea", { id: "prompt-textarea" }), panel]),
  );
  await clearComposerAttachments(f.runtime as never, 1000);
  expect(other.control.click).not.toHaveBeenCalled();
});

test.each(["card", "input"])(
  "a stale wrapped sibling %s blocks a fresh upload without being cleared",
  async (kind) => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      f.form.remove();
      const holder = new FakeElement("div");
      const input = Object.assign(new FakeInputElement([{ name: "report.pdf" }]), {
        value: "selected",
      });
      const card = kind === "card" ? f.addEnglishChip(holder) : undefined;
      if (card) card.control.setAttribute("aria-label", "Remove file: report.pdf");
      else holder.append(input);
      f.document.body.append(new FakeElement("div", {}, [f.form, holder]));
      const blocked = expect(clearComposerAttachments(f.runtime as never, 1000)).rejects.toThrow(
        /Existing attachments/,
      );
      await Promise.all([blocked, vi.advanceTimersByTimeAsync(1500)]);
      if (card) expect(card.control.click).not.toHaveBeenCalled();
      expect(input.value).toBe("selected");
    } finally {
      vi.useRealTimers();
    }
  },
);

test.each(["upload-chip", "attachment-preview", "file-tile"])(
  "a stale %s with no Remove button cannot satisfy the next Send",
  async (testId) => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      f.form.remove();
      const tile = new FakeElement("div", { "data-testid": testId }, [], "reference.jpg");
      const holder = new FakeElement("div", {}, [tile]);
      f.document.body.append(new FakeElement("div", {}, [f.form, holder]));
      const blocked = expect(
        clearComposerAttachments(f.runtime as never, 1000, undefined, [
          { name: "other.md" },
          { name: "reference.jpg" },
        ]),
      ).rejects.toThrow(/Existing attachments/);
      await Promise.all([blocked, vi.advanceTimersByTimeAsync(1500)]);
      expect(tile.isConnected).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  },
);

test("a sibling toolbar Remove action unrelated to the requested file does not block uploads", async () => {
  const f = fixture();
  f.form.remove();
  const toolbar = new FakeElement("div", { "data-testid": "composer-toolbar" }, [
    new FakeElement("button", { "aria-label": "Remove search" }),
  ]);
  f.document.body.append(new FakeElement("div", {}, [f.form, toolbar]));
  await expect(
    clearComposerAttachments(f.runtime as never, 500, undefined, ["reference.jpg"]),
  ).resolves.toBeUndefined();
});

test.each(["composer-input", "composer-editor"])(
  "clears the standalone %s before Send mounts",
  async (testId) => {
    const f = fixture();
    f.form.remove();
    const editor = new FakeElement("div", { "data-testid": testId }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
    ]);
    const stale = f.addEnglishChip(editor);
    f.document.body.append(editor);
    await expect(clearComposerAttachments(f.runtime as never, 750)).resolves.toBeUndefined();
    expect(stale.control.click).toHaveBeenCalledOnce();
  },
);
