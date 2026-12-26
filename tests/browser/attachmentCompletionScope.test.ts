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
) {
  const form = new FakeElement("form", { "data-testid": "composer" }, [
    new FakeElement("textarea", { id: "prompt-textarea" }),
    ...(activeAttachment ? [chip(activeName)] : []),
    new FakeElement("button", {
      "data-testid": "send-button",
      ...(activeDisabled ? { disabled: "" } : {}),
    }),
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
          getComputedStyle: () => ({
            pointerEvents: "auto",
            display: "block",
            visibility: "visible",
          }),
        }),
      },
    })),
  } as unknown as ChromeClient["Runtime"];
  return runtime;
}

test.each([
  [false, true, true, "resolved"],
  [true, false, true, "timed-out"],
  [false, false, false, "timed-out"],
] as const)(
  "attachment readiness belongs to the active composer (active disabled=%s, foreign disabled=%s, active file=%s)",
  async (activeDisabled, foreignDisabled, activeAttachment, expected) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const runtime = fixture(activeDisabled, foreignDisabled, activeAttachment);
    const outcome = waitForAttachmentCompletion(runtime, 5_000, [filename]).then(
      () => "resolved",
      () => "timed-out",
    );
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await outcome).toBe(expected);
  },
);

test("a matching native file input belonging to another form is not attachment evidence", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const outcome = waitForAttachmentCompletion(fixture(false, false, false, true), 5_000, [
    filename,
  ]).then(
    () => "resolved",
    () => "timed-out",
  );
  await vi.advanceTimersByTimeAsync(6_000);
  expect(await outcome).toBe("timed-out");
});

test("attachment text outside the active composer cannot supply a missing filename", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const outcome = waitForAttachmentCompletion(
    fixture(false, false, true, false, "different.jpg"),
    5_000,
    [filename],
  ).then(
    () => "resolved",
    () => "timed-out",
  );
  await vi.advanceTimersByTimeAsync(6_000);
  expect(await outcome).toBe("timed-out");
});
