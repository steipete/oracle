import { afterEach, expect, test, vi } from "vitest";
import { waitForAttachmentCompletion } from "../../src/browser/actions/attachments.js";
import type { ChromeClient } from "../../src/browser/types.js";
import { FakeDocument, FakeElement, FakeInputElement } from "./domFixture.js";

afterEach(() => vi.useRealTimers());

const filename = "reference.jpg";

function chip(name = filename) {
  return new FakeElement("div", { "data-testid": "attachment-chip" }, [
    new FakeElement("button", { "aria-label": `Remove file: ${name}` }),
  ]);
}

function fixture(
  activeDisabled = false,
  foreignDisabled = false,
  activeAttachment = true,
  foreignFileInput = false,
  activeName = filename,
  activeHidden = false,
  activeSendMounted = true,
) {
  const form = new FakeElement("form", { "data-testid": "composer" }, [
    new FakeElement("textarea", { id: "prompt-textarea" }),
    ...(activeAttachment ? [chip(activeName)] : []),
    ...(activeSendMounted
      ? [
          new FakeElement("button", {
            "data-testid": "send-button",
            ...(activeDisabled ? { disabled: "" } : {}),
            ...(activeHidden ? { "data-fixture-hidden": "true" } : {}),
          }),
        ]
      : []),
  ]);
  const foreign = new FakeElement("form", {}, [
    ...(activeAttachment && activeName === filename
      ? []
      : foreignFileInput
        ? [new FakeInputElement([{ name: filename }])]
        : [chip(), new FakeElement("span", {}, [], filename)]),
    new FakeElement("button", {
      "data-testid": "send-button",
      ...(foreignDisabled ? { disabled: "" } : {}),
    }),
  ]);
  const document = new FakeDocument([foreign, form]);
  const runtime = {
    evaluate: vi.fn(async ({ expression }: { expression: string }) => ({
      result: {
        value: new Function(
          "document",
          "HTMLElement",
          "HTMLInputElement",
          "window",
          `return ${expression};`,
        )(document, FakeElement, FakeInputElement, {
          getComputedStyle: (node: FakeElement) => ({
            pointerEvents: "auto",
            display: node.hasAttribute("data-fixture-hidden") ? "none" : "block",
            visibility: "visible",
          }),
        }),
      },
    })),
  } as unknown as ChromeClient["Runtime"];
  return runtime;
}

const uploadTimeout = "Attachments did not finish uploading before timeout.";

async function completeOrTimeout(runtime: ChromeClient["Runtime"], shouldComplete: boolean) {
  const outcome = waitForAttachmentCompletion(runtime, 5_000, [filename]);
  const assertion = shouldComplete
    ? expect(outcome).resolves.toBeUndefined()
    : expect(outcome).rejects.toThrow(uploadTimeout);
  await vi.advanceTimersByTimeAsync(6_000);
  await assertion;
}

test.each([
  [false, true, true, false, true, true],
  [true, false, true, false, true, false],
  [true, false, true, true, true, false],
  [false, false, true, true, true, false],
  [false, true, true, false, false, true],
  [false, false, false, false, true, false],
] as const)(
  "attachment readiness belongs to active composer (disabled=%s, foreign disabled=%s, active file=%s, hidden=%s, mounted=%s)",
  async (
    activeDisabled,
    foreignDisabled,
    activeAttachment,
    activeHidden,
    mounted,
    shouldComplete,
  ) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    await completeOrTimeout(
      fixture(
        activeDisabled,
        foreignDisabled,
        activeAttachment,
        false,
        filename,
        activeHidden,
        mounted,
      ),
      shouldComplete,
    );
  },
);

test("a matching native file input belonging to another form is not attachment evidence", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  await completeOrTimeout(fixture(false, false, false, true), false);
});

test("attachment text outside the active composer cannot supply a missing filename", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  await completeOrTimeout(fixture(false, false, true, false, "different.jpg"), false);
});
