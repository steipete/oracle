import { runInNewContext } from "node:vm";
import { FakeDocument, FakeElement, FakeInputElement } from "./domFixture.js";
import { describe, expect, test } from "vitest";
import {
  buildMarkProjectSourcesUploadInputExpression,
  buildOpenProjectSourcesTabExpression,
  buildOpenProjectSourcesAddDialogExpression,
  buildProjectSourcesConfirmationButtonExpression,
  buildProjectSourcesListExpression,
  buildProjectSourcesReadyExpression,
  hasUploadedProjectSourceBatchForTest,
} from "../../src/browser/actions/projectSources.js";

describe("Project Sources browser expressions", () => {
  function evaluate(script: string, ...nodes: FakeElement[]) {
    return runInNewContext(script, {
      document: new FakeDocument(nodes),
      HTMLElement: FakeElement,
      HTMLInputElement: FakeInputElement,
      window: { getComputedStyle: () => ({}) },
    });
  }

  test.each([
    ["Sources", "Add sources", "Upload anyway"],
    ["Źródła", "Dodaj źródła", "Prześlij"],
  ])("recognizes the selected %s tab and marks only the dialog input", (label, add, upload) => {
    const tab = new FakeElement("button", { role: "tab", "aria-selected": "true" }, [], label);
    expect(evaluate(buildProjectSourcesReadyExpression(), tab)).toEqual({ ready: true });
    expect(evaluate(buildOpenProjectSourcesTabExpression(), tab)).toMatchObject({
      alreadyOpen: true,
    });
    const outside = new FakeInputElement([]);
    const inside = new FakeInputElement([]);
    const confirm = Object.assign(new FakeElement("button", {}, [], upload), {
      scrollIntoView: () => {},
      getBoundingClientRect: () => ({ left: 12, top: 20, width: 60, height: 40 }),
    });
    const dialog = new FakeElement("div", { role: "dialog" }, [inside, confirm], add);
    expect(evaluate(buildOpenProjectSourcesAddDialogExpression(), dialog)).toMatchObject({
      alreadyOpen: true,
    });
    const marker = "data-oracle-project-sources-input";
    expect(evaluate(buildMarkProjectSourcesUploadInputExpression(marker), outside, dialog)).toEqual(
      { ok: true },
    );
    expect(outside.hasAttribute(marker)).toBe(false);
    expect(inside.getAttribute(marker)).toBe("1");
    expect(evaluate(buildProjectSourcesConfirmationButtonExpression(), dialog)).toEqual({
      ok: true,
      x: 42,
      y: 40,
    });
  });

  test("keeps rows at different positions, skipping controls and duplicate metadata", () => {
    const row = (name: string, top: number) =>
      Object.assign(new FakeElement("button", {}, [], name), {
        getBoundingClientRect: () => ({ left: 10, top, width: 200, height: 40 }),
      });
    const panel = new FakeElement("main", {}, [
      row("paper.md File · 23 KB", 5),
      row("paper.md", 20),
      row("paper.md", 20),
      row("Start voice", 30),
      row("paper.md", 40),
      row("notes Document · 33 KB", 50),
    ]);
    expect(evaluate(buildProjectSourcesListExpression(), panel)).toEqual({
      ok: true,
      sources: ["paper.md", "paper.md", "notes"].map((name, index) => ({
        name,
        index,
        status: "unknown",
      })),
    });
  });

  test("requires all duplicate basenames in an upload batch to appear", () => {
    const before = [{ name: "context.md", index: 0 }];
    expect(
      hasUploadedProjectSourceBatchForTest(
        before,
        [
          { name: "context.md", index: 0 },
          { name: "context.md", index: 1 },
        ],
        ["context.md", "context.md"],
      ),
    ).toBe(false);
    expect(
      hasUploadedProjectSourceBatchForTest(
        before,
        [
          { name: "context.md", index: 0 },
          { name: "context.md", index: 1 },
          { name: "context.md", index: 2 },
        ],
        ["context.md", "context.md"],
      ),
    ).toBe(true);
  });
});
